"""Regression tests for the /api/proxy and /api/tmdb security guards.

Stdlib only, no network: run with `python -m unittest discover -s tests`.
"""
import importlib.util
import pathlib
import socket
import unittest
from email.message import Message

ROOT = pathlib.Path(__file__).resolve().parent.parent


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


proxy = _load("storycard_proxy", "api/proxy.py")
tmdb = _load("storycard_tmdb", "api/tmdb.py")


def headers(**pairs):
    """Case-insensitive header mapping like BaseHTTPRequestHandler.headers."""
    msg = Message()
    for key, value in pairs.items():
        msg[key.replace("_", "-")] = value
    return msg


class ClientIpTests(unittest.TestCase):
    modules = (proxy, tmdb)

    def test_trusted_vercel_header_wins_over_spoofed_xff(self):
        for mod in self.modules:
            h = headers(
                x_forwarded_for="1.2.3.4, 9.9.9.9",
                x_real_ip="5.6.7.8",
                x_vercel_forwarded_for="5.6.7.8",
            )
            self.assertEqual(mod._client_ip(h, "10.0.0.1"), "5.6.7.8")

    def test_x_real_ip_used_when_vercel_header_absent(self):
        for mod in self.modules:
            h = headers(x_forwarded_for="1.2.3.4", x_real_ip="5.6.7.8")
            self.assertEqual(mod._client_ip(h, "10.0.0.1"), "5.6.7.8")

    def test_xff_falls_back_to_rightmost_entry(self):
        # A client rotating the first XFF value must not change the rate-limit key.
        for mod in self.modules:
            spoof_a = headers(x_forwarded_for="1.1.1.1, 203.0.113.9")
            spoof_b = headers(x_forwarded_for="2.2.2.2, 203.0.113.9")
            self.assertEqual(mod._client_ip(spoof_a, "x"), "203.0.113.9")
            self.assertEqual(mod._client_ip(spoof_b, "x"), "203.0.113.9")

    def test_fallback_used_when_no_headers(self):
        for mod in self.modules:
            self.assertEqual(mod._client_ip(headers(), "198.51.100.7"), "198.51.100.7")


class CrossSiteTests(unittest.TestCase):
    modules = (proxy, tmdb)

    def test_same_origin_and_direct_navigation_allowed(self):
        for mod in self.modules:
            self.assertFalse(mod._cross_site_request(headers(host="storycards.vercel.app")))
            self.assertFalse(mod._cross_site_request(headers(
                host="storycards.vercel.app", sec_fetch_site="same-origin")))
            self.assertFalse(mod._cross_site_request(headers(
                host="storycards.vercel.app", origin="https://storycards.vercel.app")))
            # local dev server includes the port in both Host and Origin
            self.assertFalse(mod._cross_site_request(headers(
                host="127.0.0.1:4444", origin="http://127.0.0.1:4444",
                sec_fetch_site="same-origin")))

    def test_cross_site_requests_rejected(self):
        for mod in self.modules:
            self.assertTrue(mod._cross_site_request(headers(sec_fetch_site="cross-site")))
            self.assertTrue(mod._cross_site_request(headers(
                host="storycards.vercel.app", origin="https://evil.example")))
            self.assertTrue(mod._cross_site_request(headers(
                host="storycards.vercel.app", origin="null")))
            self.assertTrue(mod._cross_site_request(headers(origin="https://evil.example")))


class ProxyTargetTests(unittest.TestCase):
    def assertBlocked(self, url):
        with self.assertRaises(ValueError):
            proxy.validate_target(url)

    def test_rejects_non_allowlisted_and_malformed_urls(self):
        self.assertBlocked("")
        self.assertBlocked("file:///etc/passwd")
        self.assertBlocked("gopher://letterboxd.com/")
        self.assertBlocked("https://evil.example/")
        self.assertBlocked("https://letterboxd.com.evil.example/")
        self.assertBlocked("https://user:pass@letterboxd.com/")
        self.assertBlocked("https://letterboxd.com:8080/")
        self.assertBlocked("https://letterboxd.com/\n")
        self.assertBlocked("https://letterboxd.com/" + "a" * 3000)

    def test_rejects_hosts_resolving_to_private_addresses(self):
        real = socket.getaddrinfo
        fake = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))]
        socket.getaddrinfo = lambda *a, **k: fake
        try:
            self.assertBlocked("https://letterboxd.com/film/test/")
        finally:
            socket.getaddrinfo = real


class InputLimitTests(unittest.TestCase):
    def test_tmdb_rejects_oversized_title_without_network(self):
        status, _headers, _body = tmdb.respond("title=" + "a" * 500)
        self.assertEqual(status, 400)

    def test_proxy_rejects_missing_url(self):
        status, _headers, _body = proxy.respond("")
        self.assertEqual(status, 400)


if __name__ == "__main__":
    unittest.main()
