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
  (PROXY_RATE_LIMIT requests/minute, 0 disables); it keys on Vercel's trusted
  client-IP headers, not the client-controlled first X-Forwarded-For entry
- cross-site browser requests (Sec-Fetch-Site / Origin) are rejected, so other
  pages cannot use the proxy to load images or spend its bandwidth
- errors are generic and never leak upstream exception text
"""
import html
import ipaddress
import json
import os
import re
import socket
import threading
import time
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
# Letterboxd serves numbered review permalinks to link-unfurling bots even when
# Cloudflare challenges regular requests for them. Used only as a last-resort
# retry for a challenged numbered review whose author RSS feed did not match.
UNFURL_UA = "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)"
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
# Letterboxd sits behind Cloudflare, which intermittently answers automated
# requests with a JS challenge ("Just a moment..."). A fresh attempt usually
# gets the real page, so retry those transient challenge responses briefly.
CHALLENGE_RETRY_DELAYS = (0.8, 1.6, 2.4)
CHALLENGE_STATUSES = (403, 429, 503)
# Stay well inside the 30s serverless function limit.
RETRY_BUDGET_SECONDS = 20.0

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


def _client_ip(headers, fallback=""):
    """Return the best available client IP for rate limiting.

    Vercel's edge sets x-vercel-forwarded-for and x-real-ip and clients cannot
    forge them, so those are trusted first. x-forwarded-for is only a last
    resort, and then only its right-most entry: the proxy nearest the server
    appends the real address there, while anything left of it is client-supplied
    and can be rotated to dodge the per-IP limit.
    """
    for name in ("x-vercel-forwarded-for", "x-real-ip"):
        value = (headers.get(name) or "").split(",")[0].strip()
        if value:
            return value
    for value in reversed((headers.get("x-forwarded-for") or "").split(",")):
        if value.strip():
            return value.strip()
    return fallback


def _cross_site_request(headers):
    """True when a browser says this request came from another site.

    Both API endpoints are same-origin only. Blocking cross-site browser
    requests stops other pages from spending our TMDB quota / proxy bandwidth
    (or hot-linking proxied images) without needing cookies or auth. Non-browser
    clients send neither header and stay governed by the IP rate limit.
    """
    if (headers.get("sec-fetch-site") or "").strip().lower() == "cross-site":
        return True
    origin = (headers.get("origin") or "").strip()
    if not origin:
        return False
    if origin.lower() == "null":
        return True
    host = (headers.get("host") or "").strip().lower().rsplit(":", 1)[0].strip("[]")
    try:
        origin_host = (urlparse(origin).hostname or "").lower()
    except ValueError:
        return True
    return not host or origin_host != host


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


def fetch_target(target, timeout=TIMEOUT, user_agent=BROWSER_UA):
    """Fetch target like a browser would.

    Returns (status_code, final_url, content_type, body_bytes).
    Raises ValueError for disallowed URLs; network errors propagate.
    Upstream HTTP errors (403/404/...) are returned as a normal result.
    """
    url = validate_target(target)
    req = Request(url, headers={
        "User-Agent": user_agent,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/*,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
    })
    try:
        with _opener.open(req, timeout=timeout) as r:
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
        # keep the post-redirect URL so callers can see where the request actually landed
        final = e.geturl() or url
        return e.code, final, ctype, body


def _is_challenge(body):
    """True when the upstream body is a Cloudflare browser challenge page.

    Note: normal Letterboxd pages also reference Cloudflare's
    'challenge-platform' script, so that marker alone is not a challenge.
    """
    head = (body or b"")[:4096]
    return (b"Just a moment" in head or b"cf-chl-" in head
            or b"cf_chl_" in head)


# Letterboxd's numbered review permalinks (/user/film/slug/1/) get a permanent
# Cloudflare challenge from automated clients. boxd.it share links redirect to
# the numbered form. The unnumbered URL is NOT the same review (it is the user's
# first review of the film), so it is never used as a substitute. A challenged
# numbered review is recovered exactly from the user's RSS feed when the entry
# is recent enough; otherwise the exact numbered permalink is retried once with
# the unfurl UA Letterboxd allowlists (UNFURL_UA).
_NUMBERED_REVIEW_PATH = re.compile(r"^/([A-Za-z0-9_-]+)/film/[^/]+/\d+/?$")
_LB_NS = "{https://letterboxd.com}"


def _numbered_review_user(final_url):
    """Return the username when final_url is a numbered Letterboxd review permalink."""
    try:
        u = urlparse(final_url)
    except ValueError:
        return None
    host = (u.hostname or "").lower().rstrip(".")
    if host not in ("letterboxd.com", "www.letterboxd.com"):
        return None
    match = _NUMBERED_REVIEW_PATH.match(u.path or "")
    return match.group(1) if match else None


def _review_link_key(url):
    """Normalise a Letterboxd review URL for comparing the request with RSS links."""
    try:
        u = urlparse(url)
    except ValueError:
        return None
    host = (u.hostname or "").lower().rstrip(".")
    if host.startswith("www."):
        host = host[4:]
    if host != "letterboxd.com":
        return None
    return (u.path or "").rstrip("/").lower()


def _rss_review_text(description_html):
    """Extract plain review text (paragraph breaks kept) from an RSS description."""
    s = re.sub(r"<img\b[^>]*>", "", description_html or "", flags=re.I)
    s = re.sub(r"</p\s*>|<br\s*/?>", "\n", s, flags=re.I)
    s = re.sub(r"<[^>]+>", "", s)
    s = html.unescape(s)
    return "\n".join(line.strip() for line in s.splitlines() if line.strip())


def _synthetic_review_html(item, final_url, username):
    """Build a minimal Letterboxd-shaped page the frontend's parser can read.

    Only the metadata the preview needs (title, year, rating, poster, full
    review text, author) is emitted, driven by the user's own RSS entry.
    """
    film = (item.findtext(_LB_NS + "filmTitle") or "").strip()
    year = (item.findtext(_LB_NS + "filmYear") or "").strip()
    raw_title = (item.findtext("title") or "").strip()
    if not film and raw_title:
        m = re.match(r"^(.*?),\s*(\d{4})", raw_title)
        if m:
            film = m.group(1).strip()
            year = m.group(2)
        else:
            film = raw_title
    if not film:
        return None
    try:
        rating = float((item.findtext(_LB_NS + "memberRating") or "").strip())
    except ValueError:
        rating = 0.0
    description = item.findtext("description") or ""
    review = _rss_review_text(description)
    poster_match = re.search(r'<img\b[^>]*\bsrc=["\']([^"\']+)["\']', description, re.I)
    poster = html.unescape(poster_match.group(1)) if poster_match else ""

    display_title = film + (" (" + year + ")" if year else "")
    stars = ""
    if rating:
        full = max(0, min(5, int(rating)))
        half = 1 if rating - int(rating) >= 0.5 and full < 5 else 0
        stars = "\u2605" * full + ("\u00bd" if half else "") + "\u2606" * (5 - full - half)
    og_title = ("A " + stars + " review of " if stars else "A review of ") + display_title

    review_ld = {
        "@context": "https://schema.org",
        "@type": "Review",
        "author": [{
            "@type": "Person",
            "name": username,
            "sameAs": "https://letterboxd.com/" + username + "/",
        }],
        "reviewBody": review,
        "itemReviewed": {
            "@type": "Movie",
            "name": film,
            "dateCreated": year,
        },
    }
    if rating:
        review_ld["reviewRating"] = {"@type": "Rating", "ratingValue": rating}
    ld_json = json.dumps(review_ld, ensure_ascii=False).replace("</", "<\\/")
    e = lambda s: html.escape(s, quote=True)
    return (
        '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
        "<title>Review by " + e(username) + "</title>"
        '<meta property="og:type" content="letterboxd:review">'
        '<meta property="og:title" content="' + e(og_title) + '">'
        '<meta property="og:description" content="' + e(review) + '">'
        '<meta property="og:image" content="' + e(poster) + '">'
        '<meta property="og:url" content="' + e(final_url) + '">'
        '<link rel="canonical" href="' + e(final_url) + '">'
        '<meta name="author" content="' + e(username) + '">'
        '<script type="application/ld+json">' + ld_json + "</script>"
        "</head><body></body></html>"
    )


def _review_from_rss(final_url, username, timeout):
    """Return synthetic review HTML for final_url from the user's RSS feed, or None."""
    rss_url = "https://letterboxd.com/" + username + "/rss/"
    status, _rss_final, _ctype, body = fetch_target(rss_url, timeout=timeout)
    if status != 200 or not body:
        return None
    target_key = _review_link_key(final_url)
    if not target_key:
        return None
    try:
        root = ET.fromstring(body)
    except ET.ParseError:
        return None
    for item in root.findall("./channel/item"):
        link = item.findtext("link") or ""
        if _review_link_key(link) == target_key:
            return _synthetic_review_html(item, final_url, username)
    return None


def _fetch_with_retry(target):
    """fetch_target() with a few retries for transient Cloudflare challenges.

    A challenged numbered Letterboxd review permalink (including a boxd.it
    redirect to one) is recovered exactly from the user's RSS feed when the
    entry is recent enough. Otherwise the exact numbered permalink (never the
    unnumbered URL, which can be a different review) is retried once with
    UNFURL_UA, the link-unfurling bot Letterboxd still serves those pages to.
    Non-numbered targets are only ever fetched with the normal browser headers.

    The whole call stays inside RETRY_BUDGET_SECONDS: each attempt's socket
    timeout is clipped to the budget still left, so a slow upstream can never
    push the function past its 30s serverless limit.
    """
    attempts = len(CHALLENGE_RETRY_DELAYS) + 1
    started = time.monotonic()
    result = None
    rss_tried = False
    for attempt in range(attempts):
        remaining = RETRY_BUDGET_SECONDS - (time.monotonic() - started)
        if attempt > 0 and remaining <= 0.2:
            break
        result = fetch_target(target, timeout=max(0.2, min(TIMEOUT, remaining or TIMEOUT)))
        status, final_url, _ctype, body = result
        challenged = status in CHALLENGE_STATUSES and _is_challenge(body)
        if challenged and not rss_tried:
            username = _numbered_review_user(final_url)
            if username:
                rss_tried = True
                remaining = RETRY_BUDGET_SECONDS - (time.monotonic() - started)
                if remaining > 0.2:
                    try:
                        review_html = _review_from_rss(
                            final_url, username, timeout=max(0.2, min(TIMEOUT, remaining)))
                    except Exception:
                        review_html = None
                    if review_html:
                        return 200, final_url, "text/html; charset=utf-8", review_html.encode("utf-8")
                    # RSS feeds only carry recent entries; retry the exact
                    # numbered permalink with the unfurl UA before giving up.
                    remaining = RETRY_BUDGET_SECONDS - (time.monotonic() - started)
                    if remaining > 0.2:
                        try:
                            unfurl = fetch_target(
                                final_url,
                                timeout=max(0.2, min(TIMEOUT, remaining)),
                                user_agent=UNFURL_UA,
                            )
                        except Exception:
                            unfurl = None
                        if unfurl:
                            u_status, _u_final, _u_ctype, u_body = unfurl
                            if u_status == 200 and not _is_challenge(u_body):
                                result = unfurl
                                break
        if (attempt < attempts - 1 and challenged
                and RETRY_BUDGET_SECONDS - (time.monotonic() - started) > CHALLENGE_RETRY_DELAYS[attempt]):
            time.sleep(CHALLENGE_RETRY_DELAYS[attempt])
            continue
        return result
    return result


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
        status, final_url, ctype, body = _fetch_with_retry(target)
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
        if _cross_site_request(self.headers):
            status, headers, body = _text(403, b"cross-site requests are not allowed")
        else:
            client_ip = _client_ip(
                self.headers,
                self.client_address[0] if self.client_address else "",
            )
            status, headers, body = respond(urlparse(self.path).query, client_ip)
        try:
            self.send_response(status)
            for key, value in headers.items():
                self.send_header(key, value)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except ConnectionError:
            # client went away mid-response; nothing left to do
            pass
