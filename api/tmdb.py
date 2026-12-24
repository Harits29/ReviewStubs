"""Vercel serverless function: GET /api/tmdb?title=...

Looks up a movie on TMDB and returns poster / backdrops / director / cast.
The API key stays server-side (TMDB_KEY environment variable). Stdlib only.
"""
import json
import os
import re
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlencode, urlparse
from urllib.request import Request, urlopen

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
TIMEOUT = 25
TMDB_BASE = "https://api.themoviedb.org/3"
IMAGE_BASE = "https://image.tmdb.org/t/p"


def _get_json(url):
    req = Request(url, headers={"User-Agent": BROWSER_UA, "Accept": "application/json"})
    with urlopen(req, timeout=TIMEOUT) as r:
        return json.loads(r.read().decode("utf-8"))


def lookup(title, api_key=None):
    """Return the TMDB info dict for a movie title, or None if nothing matched.

    Raises RuntimeError when TMDB_KEY is missing; other errors propagate.
    """
    api_key = api_key or os.environ.get("TMDB_KEY", "")
    if not api_key:
        raise RuntimeError("TMDB_KEY is not set")

    def search(query):
        url = TMDB_BASE + "/search/movie?" + urlencode({"query": query, "api_key": api_key})
        return _get_json(url)

    sdata = search(title)
    # retry without a trailing (year) if nothing matched
    if not sdata.get("results"):
        stripped = re.sub(r"\s*\(\d{4}\)\s*$", "", title).strip()
        if stripped and stripped != title:
            sdata = search(stripped)
    if not sdata.get("results"):
        return None

    mid = sdata["results"][0]["id"]
    durl = TMDB_BASE + "/movie/%d?" % mid + urlencode(
        {"api_key": api_key, "append_to_response": "credits,images"}
    )
    ddata = _get_json(durl)

    # TMDB images carry no "popularity" field, so rank alternates by vote_count
    # (most voted), with vote_average as the tie-breaker. Foreign-language images
    # are skipped for the alternates; if that leaves nothing, keep them all.
    def _is_english(img):
        return img.get("iso_639_1") in (None, "", "en")

    def _area(img):
        return (img.get("width") or 0) * (img.get("height") or 0)

    def _popular(lst):
        return sorted(
            lst,
            key=lambda p: (p.get("vote_count") or 0, p.get("vote_average") or 0),
            reverse=True,
        )

    images = ddata.get("images", {})

    # backdrops: highest resolution first (4K before 1080p), then most voted.
    # Original size is fetched so the 1080x1920 story crop stays sharp.
    raw_backdrops = [b for b in images.get("backdrops", []) if b.get("file_path")]
    en_backdrops = [b for b in raw_backdrops if _is_english(b)] or raw_backdrops
    en_backdrops.sort(
        key=lambda b: (_area(b), b.get("vote_count") or 0, b.get("vote_average") or 0),
        reverse=True,
    )
    backdrops = [IMAGE_BASE + "/original" + b["file_path"] for b in en_backdrops[:6]]

    # posters: the film's official (default) poster always comes first, then the
    # most-voted alternates, served at w780 so the card poster stays crisp.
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
    for p in extra_posters[:5]:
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


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        qs = parse_qs(urlparse(self.path).query)
        title = qs.get("title", [""])[0].strip()
        if not title:
            return self._send(400, "text/plain; charset=utf-8", b"missing title")
        try:
            out = lookup(title)
        except RuntimeError as e:
            return self._send(500, "text/plain; charset=utf-8", str(e).encode())
        except Exception as e:
            return self._send(502, "text/plain; charset=utf-8", str(e).encode())
        if out is None:
            return self._send(404, "text/plain; charset=utf-8", b"no tmdb match")
        self._send(200, "application/json", json.dumps(out).encode())

    def _send(self, status, ctype, body):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)
