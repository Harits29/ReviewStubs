"""Regression tests for the /api/proxy and /api/tmdb security guards.

Stdlib only, no network: run with `python -m unittest discover -s tests`.
"""
import importlib.util
import pathlib
import socket
import unittest
from email.message import Message
from unittest import mock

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


RSS_FEED = b"""<?xml version='1.0' encoding='utf-8'?>
<rss version="2.0" xmlns:letterboxd="https://letterboxd.com">
<channel><title>Letterboxd - kenny</title><link>https://letterboxd.com/kenny/</link>
<item>
<title>Uptown Girls, 2003 - \xe2\x98\x85\xe2\x98\x85\xe2\x98\x85\xe2\x98\x85\xe2\x98\x85</title>
<link>https://letterboxd.com/kenny/film/uptown-girls/1/</link>
<letterboxd:filmTitle>Uptown Girls</letterboxd:filmTitle>
<letterboxd:filmYear>2003</letterboxd:filmYear>
<letterboxd:memberRating>5.0</letterboxd:memberRating>
<description><![CDATA[ <p><img src="https://a.ltrbxd.com/resized/poster.jpg"/></p>
<p>rest in peace Maysilee Donner you'd have loved Ray from uptown girls</p>
<p>second paragraph &amp; more</p> ]]></description>
</item>
</channel></rss>"""


class ReviewPermalinkTests(unittest.TestCase):
    def test_numbered_review_user_parsing(self):
        self.assertEqual(
            proxy._numbered_review_user("https://letterboxd.com/kenny/film/uptown-girls/1/"),
            "kenny",
        )
        self.assertEqual(
            proxy._numbered_review_user("https://www.letterboxd.com/user/film/slug/12"),
            "user",
        )
        self.assertIsNone(proxy._numbered_review_user("https://letterboxd.com/user/film/slug/"))
        self.assertIsNone(proxy._numbered_review_user("https://letterboxd.com/film/slug/1/"))
        self.assertIsNone(proxy._numbered_review_user("https://boxd.it/i6awTv"))

    def test_challenged_numbered_review_is_recovered_exactly_from_rss(self):
        challenge = b"<!DOCTYPE html><title>Just a moment...</title>"
        calls = []

        def fake_fetch(target, timeout=proxy.TIMEOUT):
            calls.append(target)
            if target == "https://boxd.it/i6awTv":
                return 403, "https://letterboxd.com/kenny/film/uptown-girls/1/", "text/html", challenge
            if target == "https://letterboxd.com/kenny/rss/":
                return 200, target, "application/rss+xml", RSS_FEED
            return 500, target, "text/html", b""

        with mock.patch.object(proxy, "fetch_target", side_effect=fake_fetch), \
             mock.patch.object(proxy.time, "sleep", lambda *_: None):
            status, final_url, _ctype, body = proxy._fetch_with_retry("https://boxd.it/i6awTv")

        self.assertEqual(status, 200)
        self.assertEqual(final_url, "https://letterboxd.com/kenny/film/uptown-girls/1/")
        page = body.decode("utf-8")
        # exact numbered review text, not the older base review
        self.assertIn("rest in peace Maysilee Donner", page)
        self.assertIn("second paragraph &amp; more", page)
        self.assertIn('"ratingValue": 5.0', page)
        self.assertIn('"name": "Uptown Girls"', page)
        self.assertIn('"name": "kenny"', page)
        self.assertIn('content="https://a.ltrbxd.com/resized/poster.jpg"', page)
        self.assertIn('content="letterboxd:review"', page)
        self.assertEqual(calls, [
            "https://boxd.it/i6awTv",
            "https://letterboxd.com/kenny/rss/",
        ])

    def test_numbered_review_missing_from_rss_recovers_with_unfurl_ua(self):
        challenge = b"<!DOCTYPE html><title>Just a moment...</title>"
        real_page = b'<meta property="og:type" content="letterboxd:review"><p>rewatch text</p>'
        other_feed = RSS_FEED.replace(b"/uptown-girls/1/", b"/another-film/1/")
        calls = []

        def fake_fetch(target, timeout=proxy.TIMEOUT, user_agent=proxy.BROWSER_UA):
            calls.append((target, user_agent))
            if target == "https://boxd.it/i6awTv":
                return 403, "https://letterboxd.com/kenny/film/uptown-girls/1/", "text/html", challenge
            if target == "https://letterboxd.com/kenny/rss/":
                return 200, target, "application/rss+xml", other_feed
            if target == "https://letterboxd.com/kenny/film/uptown-girls/1/":
                if user_agent == proxy.UNFURL_UA:
                    return 200, target, "text/html", real_page
                return 403, target, "text/html", challenge
            return 500, target, "text/html", b""

        with mock.patch.object(proxy, "fetch_target", side_effect=fake_fetch), \
             mock.patch.object(proxy.time, "sleep", lambda *_: None):
            status, final_url, _ctype, body = proxy._fetch_with_retry("https://boxd.it/i6awTv")

        self.assertEqual(status, 200)
        self.assertEqual(final_url, "https://letterboxd.com/kenny/film/uptown-girls/1/")
        self.assertEqual(body, real_page)
        self.assertEqual(calls, [
            ("https://boxd.it/i6awTv", proxy.BROWSER_UA),
            ("https://letterboxd.com/kenny/rss/", proxy.BROWSER_UA),
            ("https://letterboxd.com/kenny/film/uptown-girls/1/", proxy.UNFURL_UA),
        ])

    def test_still_challenged_after_unfurl_retry_stays_blocked(self):
        challenge = b"<!DOCTYPE html><title>Just a moment...</title>"
        other_feed = RSS_FEED.replace(b"/uptown-girls/1/", b"/another-film/1/")
        uas = []

        def fake_fetch(target, timeout=proxy.TIMEOUT, user_agent=proxy.BROWSER_UA):
            uas.append(user_agent)
            if target == "https://letterboxd.com/kenny/film/uptown-girls/1/":
                return 403, target, "text/html", challenge
            if target == "https://letterboxd.com/kenny/rss/":
                return 200, target, "application/rss+xml", other_feed
            return 500, target, "text/html", b""

        with mock.patch.object(proxy, "fetch_target", side_effect=fake_fetch), \
             mock.patch.object(proxy.time, "sleep", lambda *_: None):
            status, final_url, _ctype, body = proxy._fetch_with_retry(
                "https://letterboxd.com/kenny/film/uptown-girls/1/")

        self.assertEqual(status, 403)
        self.assertIn(b"Just a moment", body)
        self.assertEqual(final_url, "https://letterboxd.com/kenny/film/uptown-girls/1/")
        # the unfurl UA is tried exactly once, never as the primary fetch
        self.assertEqual(uas.count(proxy.UNFURL_UA), 1)
        self.assertEqual(uas.count(proxy.BROWSER_UA), len(proxy.CHALLENGE_RETRY_DELAYS) + 2)

    def test_non_numbered_page_never_uses_unfurl_ua(self):
        challenge = b"<!DOCTYPE html><title>Just a moment...</title>"
        uas = []

        def fake_fetch(target, timeout=proxy.TIMEOUT, user_agent=proxy.BROWSER_UA):
            uas.append(user_agent)
            return 403, target, "text/html", challenge

        with mock.patch.object(proxy, "fetch_target", side_effect=fake_fetch), \
             mock.patch.object(proxy.time, "sleep", lambda *_: None):
            status, _final, _ctype, _body = proxy._fetch_with_retry(
                "https://letterboxd.com/film/la-la-land/")

        self.assertEqual(status, 403)
        self.assertEqual(uas, [proxy.BROWSER_UA] * (len(proxy.CHALLENGE_RETRY_DELAYS) + 1))


class InputLimitTests(unittest.TestCase):
    def test_tmdb_rejects_oversized_title_without_network(self):
        status, _headers, _body = tmdb.respond("title=" + "a" * 500)
        self.assertEqual(status, 400)

    def test_proxy_rejects_missing_url(self):
        status, _headers, _body = proxy.respond("")
        self.assertEqual(status, 400)


if __name__ == "__main__":
    unittest.main()
