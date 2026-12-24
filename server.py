"""StoryCard proxy server - serves the site + proxies Letterboxd + TMDB."""
import http.server, socketserver, os, json, urllib.parse
from urllib.parse import urlparse, parse_qs
from curl_cffi import requests as cf

PORT = 4444
ROOT = os.path.dirname(os.path.abspath(__file__))


def _load_env(path):
    """Read simple KEY=VALUE lines from a .env file (kept out of git)."""
    values = {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                values[key.strip()] = value.strip().strip('"').strip("'")
    except FileNotFoundError:
        pass
    return values


# Real environment variable wins; otherwise fall back to .env next to this file.
TMDB_KEY = os.environ.get("TMDB_KEY") or _load_env(os.path.join(ROOT, ".env")).get("TMDB_KEY", "")

class Handler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)

        # --- Letterboxd proxy ---
        if parsed.path == "/proxy":
            target = qs.get("url", [""])[0]
            if not target:
                self.send_response(400); self.end_headers()
                self.wfile.write(b"missing url"); return
            try:
                r = cf.get(target, impersonate="chrome", timeout=25)
                self.send_response(r.status_code)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(r.content)
            except Exception as e:
                self.send_response(502); self.end_headers()
                self.wfile.write(str(e).encode())
            return

        # --- TMDB lookup (backend holds the key) ---
        if parsed.path == "/tmdb":
            title = qs.get("title", [""])[0]
            if not title:
                self.send_response(400); self.end_headers()
                self.wfile.write(b"missing title"); return
            import re as _re
            def _search(q):
                return cf.get("https://api.themoviedb.org/3/search/movie",
                           params={"query": q, "api_key": TMDB_KEY},
                           impersonate="chrome", timeout=25).json()
            try:
                sdata = _search(title)
                # retry without a trailing (year) if nothing matched
                if not sdata.get("results"):
                    stripped = _re.sub(r"\s*\(\d{4}\)\s*$", "", title).strip()
                    if stripped and stripped != title:
                        sdata = _search(stripped)
                if not sdata.get("results"):
                    self.send_response(404); self.end_headers()
                    self.wfile.write(b"no tmdb match"); return
                mid = sdata["results"][0]["id"]
                d = cf.get("https://api.themoviedb.org/3/movie/%d" % mid,
                           params={"api_key": TMDB_KEY, "append_to_response": "credits,images"},
                           impersonate="chrome", timeout=25)
                ddata = d.json()
                # gather popular backdrops + poster
                backdrops = []
                imgs = ddata.get("images", {})
                for b in imgs.get("backdrops", [])[:6]:
                    if b.get("file_path"):
                        backdrops.append("https://image.tmdb.org/t/p/w1280" + b["file_path"])
                poster = ""
                if ddata.get("poster_path"):
                    poster = "https://image.tmdb.org/t/p/w500" + ddata["poster_path"]
                out = {
                    "backdrop": ("https://image.tmdb.org/t/p/w1280" + ddata["backdrop_path"]) if ddata.get("backdrop_path") else "",
                    "backdrops": backdrops,
                    "poster": poster,
                    "director": next((c["name"] for c in ddata.get("credits",{}).get("crew",[]) if c.get("job")=="Director"), ""),
                    "origin": ", ".join(ddata.get("origin_country", [])),
                    "year": (ddata.get("release_date","")[:4] if ddata.get("release_date") else ""),
                    "cast": [c["name"] for c in ddata.get("credits",{}).get("cast",[])[:5]],
                }
                body = json.dumps(out).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(body)
            except Exception as e:
                self.send_response(502); self.end_headers()
                self.wfile.write(str(e).encode())
            return

        # --- static file ---
        path = parsed.path.lstrip("/")
        if path == "":
            path = "index.html"
        full = os.path.join(ROOT, path)
        if os.path.isdir(full):
            full = os.path.join(full, "index.html")
        if not os.path.exists(full):
            full = os.path.join(ROOT, "index.html")
        with open(full, "rb") as f:
            data = f.read()
        ctype = "text/html"
        if full.endswith(".css"): ctype = "text/css"
        elif full.endswith(".js"): ctype = "application/javascript"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):
        pass

class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True

if __name__ == "__main__":
    if not TMDB_KEY:
        print("WARNING: TMDB_KEY is not set (add it to .env) - TMDB lookups will fail.")
    with Server(("127.0.0.1", PORT), Handler) as httpd:
        print("StoryCard running at http://127.0.0.1:%d" % PORT)
        httpd.serve_forever()
