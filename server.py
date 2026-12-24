"""ReviewStubs local dev server.

Serves the static site and the same /api/* endpoints that are deployed as Vercel
serverless functions (api/proxy.py, api/tmdb.py), so local and production behave
identically. Run:  python server.py  ->  http://127.0.0.1:4444/
"""
import http.server
import json
import os
import socketserver
from urllib.parse import parse_qs, urlparse

from api.proxy import fetch_target
from api.tmdb import lookup

PORT = int(os.environ.get("PORT", "4444"))
ROOT = os.path.dirname(os.path.abspath(__file__))

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
}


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


# Real environment variables win; otherwise fall back to .env next to this file.
for _key, _value in _load_env(os.path.join(ROOT, ".env")).items():
    os.environ.setdefault(_key, _value)


class Handler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        # /api/* matches production; /proxy and /tmdb are kept as local aliases.
        if parsed.path in ("/api/proxy", "/proxy"):
            self._proxy(qs)
        elif parsed.path in ("/api/tmdb", "/tmdb"):
            self._tmdb(qs)
        else:
            self._static(parsed.path)

    def _proxy(self, qs):
        target = qs.get("url", [""])[0]
        if not target:
            self._send(400, "text/plain; charset=utf-8", b"missing url")
            return
        try:
            status, _final_url, ctype, body = fetch_target(target)
        except ValueError as e:
            self._send(400, "text/plain; charset=utf-8", str(e).encode())
            return
        except Exception as e:
            self._send(502, "text/plain; charset=utf-8", ("proxy failed: %s" % e).encode())
            return
        self._send(status, ctype or "text/html; charset=utf-8", body, cors=True)

    def _tmdb(self, qs):
        title = qs.get("title", [""])[0].strip()
        if not title:
            self._send(400, "text/plain; charset=utf-8", b"missing title")
            return
        try:
            out = lookup(title)
        except RuntimeError as e:
            self._send(500, "text/plain; charset=utf-8", str(e).encode(), cors=True)
            return
        except Exception as e:
            self._send(502, "text/plain; charset=utf-8", str(e).encode(), cors=True)
            return
        if out is None:
            self._send(404, "text/plain; charset=utf-8", b"no tmdb match", cors=True)
            return
        self._send(200, "application/json", json.dumps(out).encode(), cors=True)

    def _static(self, path):
        rel = path.lstrip("/") or "index.html"
        full = os.path.normpath(os.path.join(ROOT, rel))
        inside = full == ROOT or full.startswith(ROOT + os.sep)
        hidden = any(part.startswith(".") for part in rel.replace("\\", "/").split("/"))
        if not inside or hidden or not os.path.isfile(full):
            full = os.path.join(ROOT, "index.html")  # SPA-style fallback
        with open(full, "rb") as f:
            data = f.read()
        ctype = CONTENT_TYPES.get(os.path.splitext(full)[1].lower(), "application/octet-stream")
        self._send(200, ctype, data)

    def _send(self, status, ctype, body, cors=False):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if cors:
            self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, fmt, *args):
        pass


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True


if __name__ == "__main__":
    if not os.environ.get("TMDB_KEY"):
        print("WARNING: TMDB_KEY is not set (add it to .env) - TMDB lookups will fail.")
    with Server(("127.0.0.1", PORT), Handler) as httpd:
        print("ReviewStubs running at http://127.0.0.1:%d" % PORT)
        httpd.serve_forever()
