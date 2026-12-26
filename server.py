"""ReviewStubs local dev server.

Serves the static site and the same /api/* endpoints that are deployed as Vercel
serverless functions (api/proxy.py, api/tmdb.py), so local and production behave
identically. Run:  python server.py  ->  http://127.0.0.1:4444/
"""
import http.server
import os
import socketserver
from urllib.parse import parse_qs, urlparse

from api.proxy import _cross_site_request as proxy_cross_site
from api.proxy import respond as proxy_respond
from api.tmdb import _cross_site_request as tmdb_cross_site
from api.tmdb import respond as tmdb_respond

PORT = int(os.environ.get("PORT", "4444"))
ROOT = os.path.dirname(os.path.abspath(__file__))

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json",
    ".txt": "text/plain; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
}

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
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
            self._api(proxy_respond, parsed.query, proxy_cross_site)
        elif parsed.path in ("/api/tmdb", "/tmdb"):
            self._api(tmdb_respond, parsed.query, tmdb_cross_site)
        elif parsed.path == "/api" or parsed.path.startswith("/api/"):
            headers = dict(SECURITY_HEADERS)
            headers["Content-Type"] = "text/plain; charset=utf-8"
            headers["Cache-Control"] = "no-store"
            self._send(404, headers, b"not found")
        else:
            self._static(parsed.path)

    def _api(self, respond, query_string, cross_site):
        # Same-origin check first, matching the Vercel handlers in api/*.py.
        if cross_site(self.headers):
            headers = dict(SECURITY_HEADERS)
            headers["Content-Type"] = "text/plain; charset=utf-8"
            headers["Cache-Control"] = "no-store"
            self._send(403, headers, b"cross-site requests are not allowed")
            return
        client_ip = self.client_address[0] if self.client_address else ""
        status, headers, body = respond(query_string, client_ip)
        self._send(status, headers, body)

    def _static(self, path):
        rel = path.lstrip("/") or "index.html"
        full = os.path.normpath(os.path.join(ROOT, rel))
        inside = full == ROOT or full.startswith(ROOT + os.sep)
        hidden = any(part.startswith(".") for part in rel.replace("\\", "/").split("/"))
        ext = os.path.splitext(full)[1].lower()
        if inside and not hidden and os.path.isfile(full) and ext in CONTENT_TYPES:
            with open(full, "rb") as f:
                data = f.read()
            # no-cache so edits on disk show up on refresh during development
            headers = dict(SECURITY_HEADERS)
            headers["Content-Type"] = CONTENT_TYPES[ext]
            headers["Cache-Control"] = "no-cache"
            self._send(200, headers, data)
        elif inside and not hidden and "." not in rel.rsplit("/", 1)[-1]:
            # extension-less path -> SPA route, serve the app shell
            with open(os.path.join(ROOT, "index.html"), "rb") as f:
                data = f.read()
            headers = dict(SECURITY_HEADERS)
            headers["Content-Type"] = "text/html; charset=utf-8"
            headers["Cache-Control"] = "no-cache"
            self._send(200, headers, data)
        else:
            # missing asset / non-site file (README, server.py, ...): 404 like production
            headers = dict(SECURITY_HEADERS)
            headers["Content-Type"] = "text/plain; charset=utf-8"
            headers["Cache-Control"] = "no-store"
            self._send(404, headers, b"not found")

    def _send(self, status, headers, body):
        try:
            self.send_response(status)
            for key, value in headers.items():
                self.send_header(key, value)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except ConnectionError:
            # client aborted the request (closed tab, refresh mid-request, ...)
            pass

    def log_message(self, fmt, *args):
        pass


class Server(socketserver.ThreadingTCPServer):
    # On Windows SO_REUSEADDR lets a second process silently bind the same port,
    # so only enable it on POSIX where it just speeds up restarts.
    allow_reuse_address = os.name != "nt"
    daemon_threads = True


if __name__ == "__main__":
    if not os.environ.get("TMDB_KEY"):
        print("WARNING: TMDB_KEY is not set (add it to .env) - TMDB lookups will fail.")
    with Server(("127.0.0.1", PORT), Handler) as httpd:
        print("ReviewStubs running at http://127.0.0.1:%d" % PORT)
        httpd.serve_forever()
