"""Vercel serverless function: GET /api/proxy?url=...

Fetches a Letterboxd page (or a poster/backdrop image) server-side so the browser
never hits CORS. Python standard library only.

Security:
- only http/https URLs are fetched
- hosts resolving to private / loopback / link-local addresses are rejected (SSRF
  guard), and every redirect is re-checked
- responses are capped at MAX_BYTES
"""
import ipaddress
import socket
from http.server import BaseHTTPRequestHandler
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
TIMEOUT = 25
MAX_BYTES = 15 * 1024 * 1024
DEFAULT_CTYPE = "text/html; charset=utf-8"


def validate_target(target):
    """Return the URL if it is safe to fetch, else raise ValueError."""
    try:
        u = urlparse(target)
    except ValueError:
        raise ValueError("invalid url")
    if u.scheme not in ("http", "https"):
        raise ValueError("only http/https urls are allowed")
    if u.username or u.password:
        raise ValueError("credentials in url are not allowed")
    host = (u.hostname or "").lower().rstrip(".")
    if not host or host == "localhost" or host.endswith((".local", ".internal", ".localhost")):
        raise ValueError("blocked host")
    try:
        infos = socket.getaddrinfo(host, None)
    except socket.gaierror:
        raise ValueError("host could not be resolved")
    for info in infos:
        addr = info[4][0].split("%")[0]
        try:
            ip = ipaddress.ip_address(addr)
        except ValueError:
            raise ValueError("blocked host")
        if not ip.is_global:
            raise ValueError("blocked host")
    return target


class _SafeRedirectHandler(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        validate_target(newurl)  # raises ValueError -> redirect is aborted
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_opener = build_opener(_SafeRedirectHandler())


def fetch_target(target):
    """Fetch target like a browser would.

    Returns (status_code, final_url, content_type, body_bytes).
    Raises ValueError for disallowed URLs; network errors propagate.
    Upstream HTTP errors (403/404/...) are returned as a normal result.
    """
    url = validate_target(target)
    req = Request(url, headers={
        "User-Agent": BROWSER_UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/*,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
    })
    try:
        with _opener.open(req, timeout=TIMEOUT) as r:
            body = r.read(MAX_BYTES + 1)
            if len(body) > MAX_BYTES:
                body = body[:MAX_BYTES]
            return r.status, r.geturl(), r.headers.get("Content-Type", DEFAULT_CTYPE), body
    except HTTPError as e:
        try:
            body = e.read(MAX_BYTES) if e.fp else b""
        except Exception:
            body = b""
        ctype = (e.headers.get("Content-Type") if e.headers else None) or DEFAULT_CTYPE
        return e.code, url, ctype, body


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        qs = parse_qs(urlparse(self.path).query)
        target = qs.get("url", [""])[0]
        if not target:
            return self._send(400, "text/plain; charset=utf-8", b"missing url")
        try:
            status, _final_url, ctype, body = fetch_target(target)
        except ValueError as e:
            return self._send(400, "text/plain; charset=utf-8", str(e).encode())
        except Exception as e:
            return self._send(502, "text/plain; charset=utf-8", ("proxy failed: %s" % e).encode())
        self._send(status, ctype, body)

    def _send(self, status, ctype, body):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)
