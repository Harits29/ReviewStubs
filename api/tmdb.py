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

    backdrops = []
    for b in ddata.get("images", {}).get("backdrops", [])[:6]:
        if b.get("file_path"):
            backdrops.append(IMAGE_BASE + "/w1280" + b["file_path"])
    poster = IMAGE_BASE + "/w500" + ddata["poster_path"] if ddata.get("poster_path") else ""
    return {
        "backdrop": (IMAGE_BASE + "/w1280" + ddata["backdrop_path"]) if ddata.get("backdrop_path") else "",
        "backdrops": backdrops,
        "poster": poster,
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
