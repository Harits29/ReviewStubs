"""Vercel serverless function: GET /api/tmdb?title=...&year=... or ?id=...

Looks up a movie on TMDB and returns poster / backdrops / director / cast.
The API key stays server-side (TMDB_KEY environment variable). Stdlib only.

Matching: a common title such as "Resurrection" returns several films, and
TMDB's first hit is the most popular one, not necessarily the reviewed film.
An optional 4-digit release year narrows the search, exact title/original_title
matches always beat fuzzy ones, and the closest release year breaks ties.
When a Letterboxd activity entry carries a TMDB movie id, `id` fetches that
exact movie instead of searching by title.

Load & safety:
- successful lookups are cached in-process (24h, bounded) and at Vercel's edge
  via Cache-Control, so repeated titles cost no TMDB quota
- titles are whitespace-normalised and length-capped
- a small in-memory per-IP rate limit protects the shared TMDB quota and the
  function itself (TMDB_RATE_LIMIT requests/minute, 0 disables); it keys on
  Vercel's trusted client-IP headers, not the client-controlled first
  X-Forwarded-For entry
- cross-site browser requests (Sec-Fetch-Site / Origin) are rejected so other
  pages cannot spend the shared quota
- errors are generic and never leak exception text or the API key
"""
import json
import os
import re
import threading
import time
import unicodedata
from http.server import BaseHTTPRequestHandler
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlparse
from urllib.request import Request, urlopen

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
TIMEOUT = 10
MAX_TITLE_LENGTH = 200
TMDB_BASE = "https://api.themoviedb.org/3"
IMAGE_BASE = "https://image.tmdb.org/t/p"

SUCCESS_CACHE = "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800"
MISS_CACHE = "public, max-age=300, s-maxage=3600"
_CACHE_TTL = 24 * 3600
_CACHE_MAX = 256
_cache = {}  # (normalised title, year) or ("id:<tmdb id>", None) -> (expires_at, result)
_cache_lock = threading.Lock()

try:
    RATE_LIMIT = int(os.environ.get("TMDB_RATE_LIMIT", "90"))
except ValueError:
    RATE_LIMIT = 90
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

    The endpoint is same-origin only. Blocking cross-site browser requests
    stops other pages from spending the shared TMDB quota. Non-browser clients
    send neither header and stay governed by the IP rate limit.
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


def _get_json(url):
    req = Request(url, headers={"User-Agent": BROWSER_UA, "Accept": "application/json"})
    with urlopen(req, timeout=TIMEOUT) as r:
        return json.loads(r.read(1_500_000).decode("utf-8"))


def _norm_title(value):
    """Casefold, strip accents and punctuation so titles compare cleanly."""
    s = unicodedata.normalize("NFKD", str(value or ""))
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = re.sub(r"[\W_]+", " ", s.casefold())
    return " ".join(s.split())


def _release_year(movie):
    m = re.match(r"(\d{4})", str(movie.get("release_date") or ""))
    return int(m.group(1)) if m else None


def _exact_title_matches(results, title):
    """Results whose title or original_title equals the wanted title."""
    target = _norm_title(title)
    if not target:
        return []
    return [
        r for r in results
        if target in (_norm_title(r.get("title")), _norm_title(r.get("original_title")))
    ]


def _choose_result(results, title, year=None):
    """Pick the best result: exact title match first, then closest release year.

    Ties keep TMDB's own relevance order (the list is already sorted by it).
    """
    exact = _exact_title_matches(results, title)
    pool = exact or results
    if not pool:
        return None
    want = year if isinstance(year, int) else None

    def rank(item):
        index, movie = item
        if want is not None:
            ry = _release_year(movie)
            dist = abs(ry - want) if ry is not None else 99
        else:
            dist = 0
        return (dist, index)

    return min(enumerate(pool), key=rank)[1]


def _cache_store(key, now, result):
    """Store a lookup result in the bounded in-process cache."""
    with _cache_lock:
        if len(_cache) >= _CACHE_MAX:
            for stale in [k for k, v in _cache.items() if v[0] <= now]:
                del _cache[stale]
            if len(_cache) >= _CACHE_MAX:
                _cache.pop(next(iter(_cache)), None)
        _cache[key] = (now + _CACHE_TTL, result)


def _movie_result(mid, api_key):
    """Fetch one TMDB movie by id and return the card metadata, or None on 404."""
    mid = int(mid)
    if mid <= 0:
        return None
    # include_image_language must be explicit: without it TMDB's credits+images
    # response can come back English-only, hiding every textless backdrop.
    durl = TMDB_BASE + "/movie/%d?" % mid + urlencode(
        {"api_key": api_key, "append_to_response": "credits,images",
         "include_image_language": "en,null"}
    )
    try:
        ddata = _get_json(durl)
    except HTTPError as err:
        if err.code == 404:
            err.close()
            return None
        raise

    # TMDB images carry no "popularity" field, so rank alternates by vote_count
    # (most voted), with vote_average as the tie-breaker. Foreign-language images
    # are skipped for the alternates; if that leaves nothing, keep them all.
    def _is_english(img):
        return img.get("iso_639_1") in (None, "", "en")

    def _is_textless(img):
        return img.get("iso_639_1") in (None, "", "xx")

    def _area(img):
        return (img.get("width") or 0) * (img.get("height") or 0)

    def _popular(lst):
        return sorted(
            lst,
            key=lambda p: (p.get("vote_count") or 0, p.get("vote_average") or 0),
            reverse=True,
        )

    images = ddata.get("images", {})

    # backdrops: textless first (tagged backdrops have a title/text baked in),
    # then highest resolution (4K before 1080p), then most voted. Original size
    # is fetched so the 1080x1920 story crop stays sharp.
    raw_backdrops = [b for b in images.get("backdrops", []) if b.get("file_path")]
    en_backdrops = [b for b in raw_backdrops if _is_english(b)] or raw_backdrops
    en_backdrops.sort(
        key=lambda b: (1 if _is_textless(b) else 0, _area(b),
                       b.get("vote_count") or 0, b.get("vote_average") or 0),
        reverse=True,
    )
    backdrops = [IMAGE_BASE + "/original" + b["file_path"] for b in en_backdrops[:15]]

    # posters: the film's official (default) poster always comes first, then the
    # most-voted alternates, served at w780 so the card poster stays crisp.
    # Up to 15 posters in total (1 official + 14 alternates).
    posters = []
    seen_posters = set()
    if ddata.get("poster_path"):
        posters.append(IMAGE_BASE + "/w780" + ddata["poster_path"])
        seen_posters.add(ddata["poster_path"])
    extra_posters = [
        p for p in images.get("posters", [])
        if p.get("file_path") and p["file_path"] not in seen_posters
    ]
    en_posters = [p for p in extra_posters if _is_english(p)]
    extra_posters = _popular(en_posters if en_posters else extra_posters)
    for p in extra_posters[:14]:
        posters.append(IMAGE_BASE + "/w780" + p["file_path"])
    poster = posters[0] if posters else ""
    return {
        "backdrop": (IMAGE_BASE + "/original" + ddata["backdrop_path"]) if ddata.get("backdrop_path") else "",
        "backdrops": backdrops,
        "poster": poster,
        "posters": posters,
        "director": next(
            (c["name"] for c in ddata.get("credits", {}).get("crew", []) if c.get("job") == "Director"),
            "",
        ),
        "origin": ", ".join(ddata.get("origin_country", [])),
        "year": (ddata.get("release_date", "")[:4] if ddata.get("release_date") else ""),
        "cast": [c["name"] for c in ddata.get("credits", {}).get("cast", [])[:5]],
    }


def lookup_by_id(movie_id, api_key=None):
    """Return the TMDB info dict for an exact TMDB movie id, or None if missing.

    Used when a Letterboxd activity entry already carries the film's TMDB id,
    so no title search (and no ambiguous title match) is needed.
    """
    api_key = api_key or os.environ.get("TMDB_KEY", "")
    if not api_key:
        raise RuntimeError("TMDB_KEY is not set")
    try:
        mid = int(str(movie_id).strip())
    except (TypeError, ValueError):
        return None
    if mid <= 0:
        return None
    key = ("id:%d" % mid, None)
    now = time.time()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and hit[0] > now:
            return hit[1]
    result = _movie_result(mid, api_key)
    if result is None:
        return None
    _cache_store(key, now, result)
    return result


def lookup(title, year=None, api_key=None):
    """Return the TMDB info dict for a movie title, or None if nothing matched.

    year is optional; when given (int or 4-digit string) it disambiguates
    common titles. Raises RuntimeError when TMDB_KEY is missing; other errors
    propagate.
    """
    api_key = api_key or os.environ.get("TMDB_KEY", "")
    if not api_key:
        raise RuntimeError("TMDB_KEY is not set")

    title = " ".join(str(title).split())
    # tolerate a display title like "Resurrection (2025)" from older callers
    trailing = re.match(r"^(.*?)\s*\((\d{4})\)\s*$", title)
    if trailing and trailing.group(1).strip():
        title = trailing.group(1).strip()
        if not year:
            year = trailing.group(2)
    try:
        year = int(str(year).strip()) if year and re.fullmatch(r"\d{4}", str(year).strip()) else None
    except (TypeError, ValueError):
        year = None

    key = (_norm_title(title), year)
    now = time.time()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and hit[0] > now:
            return hit[1]

    def search(query, year_filter=None):
        params = {"query": query, "api_key": api_key}
        if year_filter:
            params["primary_release_year"] = str(year_filter)
        url = TMDB_BASE + "/search/movie?" + urlencode(params)
        return _get_json(url)

    def find(query):
        if year:
            # primary_release_year is a strict filter; 'year' is fuzzy and still
            # returns films from other years.
            filtered = search(query, year).get("results") or []
            exact = _exact_title_matches(filtered, query)
            if exact:
                return _choose_result(exact, query, year)
            # Letterboxd and TMDB can disagree on the release year (festival
            # premiere vs wide release), so also try an unfiltered title search
            # and take the exact title match closest to the wanted year.
            unfiltered = search(query).get("results") or []
            exact = _exact_title_matches(unfiltered, query)
            if exact:
                return _choose_result(exact, query, year)
            # no exact match anywhere: prefer the year-filtered hits if any
            return _choose_result(filtered, query, year) or _choose_result(unfiltered, query, year)
        results = search(query).get("results") or []
        return _choose_result(results, query)

    chosen = find(title)
    if chosen is None:
        # retry without a trailing (year) if nothing matched
        stripped = re.sub(r"\s*\(\d{4}\)\s*$", "", title).strip()
        if stripped and stripped != title:
            chosen = find(stripped)
    if chosen is None:
        return None

    result = _movie_result(chosen["id"], api_key)
    if result is None:
        return None
    _cache_store(key, now, result)
    return result


def _headers(ctype, cache_control):
    return {
        "Content-Type": ctype,
        "Cache-Control": cache_control,
        "X-Content-Type-Options": "nosniff",
    }


def _text(status, message, cache_control="no-store", extra=None):
    headers = _headers("text/plain; charset=utf-8", cache_control)
    if extra:
        headers.update(extra)
    return status, headers, message


def respond(query_string, client_ip=""):
    """Return (status, headers, body) for GET /api/tmdb?title=...&year=... or ?id=..."""
    if RATE_LIMIT > 0 and _rate_limited(client_ip or "unknown", RATE_LIMIT):
        return _text(429, b"too many requests - slow down", extra={"Retry-After": "30"})
    qs = parse_qs(query_string)
    # Exact TMDB movie id (from a Letterboxd activity entry) skips title search.
    raw_id = (qs.get("id", [""])[0] or "").strip()
    if raw_id:
        if not re.fullmatch(r"\d{1,10}", raw_id):
            return _text(400, b"invalid id")
        try:
            out = lookup_by_id(int(raw_id))
        except RuntimeError:
            return _text(500, b"tmdb lookup is not configured")
        except Exception:
            return _text(502, b"tmdb lookup failed")
        if out is None:
            return _text(404, b"no tmdb match", cache_control=MISS_CACHE)
        return 200, _headers("application/json; charset=utf-8", SUCCESS_CACHE), json.dumps(out).encode("utf-8")
    title = " ".join(qs.get("title", [""])[0].split())
    year = (qs.get("year", [""])[0]).strip()
    if not title:
        return _text(400, b"missing title")
    if len(title) > MAX_TITLE_LENGTH:
        return _text(400, b"title too long")
    # an invalid year is ignored rather than rejected: callers can omit it
    if not re.fullmatch(r"\d{4}", year):
        year = ""
    try:
        out = lookup(title, year or None)
    except RuntimeError:
        return _text(500, b"tmdb lookup is not configured")
    except Exception:
        return _text(502, b"tmdb lookup failed")
    if out is None:
        return _text(404, b"no tmdb match", cache_control=MISS_CACHE)
    return 200, _headers("application/json; charset=utf-8", SUCCESS_CACHE), json.dumps(out).encode("utf-8")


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
