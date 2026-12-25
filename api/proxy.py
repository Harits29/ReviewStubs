"""Vercel serverless function: GET /api/proxy?url=...

Fetches a Letterboxd page (or a Letterboxd / TMDB image) server-side so the
browser never hits CORS. Python standard library only.

Security & load:
- only allow-listed public hosts are fetched (Letterboxd pages, Letterboxd
  images, TMDB images), so this cannot be used as an open web proxy
- hosts resolving to private / loopback / link-local addresses are rejected (SSRF
  guard), and every redirect is re-checked
- URLs and ports are validated, and response bodies are capped at MAX_BYTES
- non-image responses are labelled text/plain with a sandboxing CSP, so proxied
  HTML can never execute as a document on this origin
- successful responses carry Cache-Control so Vercel's edge network absorbs
  repeat traffic (images for a week, pages for five minutes)
- a small in-memory per-IP rate limit blunts scripted abuse
  (PROXY_RATE_LIMIT requests/minute, 0 disables)
- errors are generic and never leak upstream exception text
"""
import ipaddress
import os
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
TIMEOUT = 15
MAX_BYTES = 12 * 1024 * 1024
MAX_URL_LENGTH = 2048
DEFAULT_CTYPE = "text/plain; charset=utf-8"

# Hosts the frontend actually needs. Keep this list as small as possible.
ALLOWED_HOSTS = frozenset({
    "letterboxd.com",
    "www.letterboxd.com",
    "boxd.it",
    "a.ltrbxd.com",
    "image.tmdb.org",
})
# Hosts from which binary image responses may be passed through as images.
IMAGE_HOSTS = frozenset({"a.ltrbxd.com", "image.tmdb.org"})
IMAGE_CTYPES = frozenset({"image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"})

PAGE_CACHE = "public, max-age=60, s-maxage=300, stale-while-revalidate=600"
IMAGE_CACHE = "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400"

try:
    RATE_LIMIT = int(os.environ.get("PROXY_RATE_LIMIT", "180"))
except ValueError:
    RATE_LIMIT = 180
_RATE_WINDOW = 60.0
_RATE_LOCK = threading.Lock()
_RATE_HITS = {}  # client ip -> [window_start, count]


def _rate_limited(ip, limit):
    """Best-effort fixed-window limiter (per warm instance)."""
    now = time.monotonic()
    with _RATE_LOCK:
        entry = _RATE_HITS.get(ip)
        if entry is None or now - entry[0] >= _RATE_WINDOW:
            if len(_RATE_HITS) >= 4096:
                # drop stale entries so a spoofed-IP flood cannot grow memory
                for key in [k for k, v in _RATE_HITS.items() if now - v[0] >= _RATE_WINDOW]:
                    del _RATE_HITS[key]
                if len(_RATE_HITS) >= 4096:
                    _RATE_HITS.clear()
            _RATE_HITS[ip] = [now, 1]
            return False
        if entry[1] >= limit:
            return True
        entry[1] += 1
        return False


def validate_target(target):
    """Return the URL if it is safe to fetch, else raise ValueError."""
    if not isinstance(target, str) or not target or len(target) > MAX_URL_LENGTH:
        raise ValueError("invalid url")
    if any(ch.isspace() or ord(ch) < 0x20 for ch in target):
        raise ValueError("invalid url")
    try:
        u = urlparse(target)
        port = u.port
    except ValueError:
        raise ValueError("invalid url")
    if u.scheme not in ("http", "https"):
        raise ValueError("only http/https urls are allowed")
    if u.username or u.password:
        raise ValueError("credentials in url are not allowed")
    if port is not None and port not in (80, 443):
        raise ValueError("blocked port")
    host = (u.hostname or "").lower().rstrip(".")
    if host not in ALLOWED_HOSTS:
        raise ValueError("host not allowed")
    try:
        infos = socket.getaddrinfo(host, port or (443 if u.scheme == "https" else 80))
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


def _safe_ctype(final_url, ctype):
    """Only pass through real image types from image hosts; everything else is text."""
    if (urlparse(final_url).hostname or "").lower().rstrip(".") in IMAGE_HOSTS:
        bare = (ctype or "").split(";")[0].strip().lower()
        if bare in IMAGE_CTYPES:
            return bare
    return DEFAULT_CTYPE


def _base_headers():
    return {
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "Referrer-Policy": "no-referrer",
    }


def _text(status, message, extra=None):
    headers = _base_headers()
    headers["Content-Type"] = DEFAULT_CTYPE
    headers["Cache-Control"] = "no-store"
    if extra:
        headers.update(extra)
    return status, headers, message


def respond(query_string, client_ip=""):
    """Return (status, headers, body) for GET /api/proxy?url=..."""
    if RATE_LIMIT > 0 and _rate_limited(client_ip or "unknown", RATE_LIMIT):
        return _text(429, b"too many requests - slow down", {"Retry-After": "30"})
    qs = parse_qs(query_string)
    target = qs.get("url", [""])[0]
    if not target:
        return _text(400, b"missing url")
    try:
        status, final_url, ctype, body = fetch_target(target)
    except ValueError as e:
        return _text(400, str(e).encode("utf-8"))
    except Exception:
        # network error / timeout: generic message, no exception details
        return _text(502, b"upstream fetch failed")
    headers = _base_headers()
    headers["Content-Type"] = _safe_ctype(final_url, ctype)
    if status == 200:
        headers["Cache-Control"] = IMAGE_CACHE if headers["Content-Type"].startswith("image/") else PAGE_CACHE
    else:
        headers["Cache-Control"] = "no-store"
    return status, headers, body


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        client_ip = (
            self.headers.get("x-forwarded-for", "").split(",")[0].strip()
            or self.headers.get("x-real-ip", "").strip()
            or (self.client_address[0] if self.client_address else "")
        )
        status, headers, body = respond(urlparse(self.path).query, client_ip)
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass
