# ReviewStubs

Turns a Letterboxd review into an Instagram Story card (1080x1920 PNG).

## How it works

- `index.html`, `style.css`, `app.js`, `theme-init.js`, `favicon.svg`, `robots.txt` — the static site (controls, preview, export)
  - `theme-init.js` also holds the Vercel Web Analytics queue stub (external so CSP can stay `script-src 'self'`); the
    `/_vercel/insights/script.js` tag in `index.html` is injected as a same-origin route once Web Analytics is enabled
    in the Vercel dashboard
- `vendor/html2canvas.min.js` — html2canvas 1.4.1 (MIT), served locally so there is no third-party script dependency at runtime
- `api/proxy.py` — serverless function `GET /api/proxy?url=...`: fetches a Letterboxd page, a
  user's public activity (RSS) feed or a Letterboxd / TMDB image server-side (no CORS, browser
  User-Agent, SSRF guard, host allow-list)
- `api/tmdb.py` — serverless function `GET /api/tmdb?title=...&year=...` or `?id=...`: TMDB
  lookup by title (+ optional release year) or by exact TMDB movie id; the API key stays server-side
  - the "01 Review" panel has two input modes: **Username** loads a Letterboxd user's recent
    activity (RSS via the proxy) as a pickable list, or **Review link** fetches a pasted review URL
    as before. Picking a film fills the card from the feed (title, year, rating, poster, review)
    and then chains into TMDB using the entry's exact movie id when present.
- `server.py` — local dev server: serves the static site **and the same `/api/*` endpoints**
  (it calls the same `respond()` functions as `api/proxy.py` and `api/tmdb.py`, so local == production)
- `start.bat` — one-click local launcher (uses `py -3` or `python` from PATH)
- `vercel.json` — security headers (CSP, HSTS, nosniff, frame deny), long-lived caching for
  `vendor/`, and `maxDuration` for the functions
- `.vercelignore` — keeps secrets and dev-only files (`.env`, `server.py`, `start.bat`, `README.md`)
  out of the deployed bundle

Everything uses only the Python standard library — no `pip install` needed.
The frontend has no build step.

## Run locally

    python server.py

Then open http://127.0.0.1:4444/ (or double-click `start.bat`).
Missing assets and non-site files return 404, like production.

## TMDB API key

Create a `.env` file next to `server.py` (git-ignored — never commit it):

    TMDB_KEY=your_tmdb_api_key_here

Get a free key at https://www.themoviedb.org/settings/api.

## Attribution

TMDB's API terms require the notice "This product uses the TMDB API but is not endorsed or
certified by TMDB." in an About/Credits section, plus an unmodified TMDB logo. Both live in the
footer at the bottom of the control deck (`index.html`, `.deck-foot`): visible on desktop when the
panel is scrolled down, and on mobile below the bottom tab bar, inside the tool bar's own scroll
area: open a tab, then scroll the bar down past the tabs to reveal it. `assets/tmdb-logo.svg` is the
official `blue_short` logo from https://www.themoviedb.org/about/logos-attribution — do not edit
or recolor it. The footer also credits Letterboxd review content and states there is no
affiliation with Letterboxd.

## Load, caching & abuse protection

The public deployment is designed to survive a front-page spike on Vercel's free Hobby plan:

- **Proxy allow-list** — `/api/proxy` only fetches `letterboxd.com`, `www.letterboxd.com`,
  `boxd.it`, `a.ltrbxd.com` and `image.tmdb.org` (http/https, ports 80/443 only). It is not an
  open proxy. URLs are capped at 2 KB, bodies at 12 MB, redirects are re-validated, and every
  resolved IP must be globally routable (SSRF guard).
- **No origin XSS through the proxy** — non-image upstream responses are returned as
  `text/plain` with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`.
  Only real `image/*` responses from image hosts keep an image content type.
- **Edge caching** — successful proxy responses send `Cache-Control` with `s-maxage`
  (images: 7 days at the edge, pages: 5 minutes). TMDB lookups are cached for 24 hours at the
  edge (`stale-while-revalidate` for a week) and for 24 hours in-process, so repeated titles
  cost no TMDB quota. Errors are never cached.
- **TMDB image traffic skips the function** — `image.tmdb.org` sends
  `Access-Control-Allow-Origin: *`, so the browser fetches TMDB posters/backdrops directly
  (falling back to `/api/proxy` if needed). Only Letterboxd pages/images normally hit the API.
- **Rate limits** — per-IP, per-warm-instance fixed windows: `PROXY_RATE_LIMIT` (default 180/min)
  and `TMDB_RATE_LIMIT` (default 90/min). Exceeding a limit returns `429` with `Retry-After`;
  the UI shows a "try again" message. Set either env var to `0` to disable.
  The IP comes from Vercel's trusted `x-vercel-forwarded-for` / `x-real-ip` headers; the
  client-controlled first `X-Forwarded-For` entry is never used as the key.
  These are best-effort (Vercel may run several instances); Vercel's own DDoS protection and
  the caching above are the primary defense.
- **Cross-site requests blocked** — browser requests whose `Sec-Fetch-Site` is `cross-site`, or
  whose `Origin` does not match the `Host`, get `403`. Other sites therefore cannot spend the
  TMDB quota, burn proxy bandwidth or hot-link proxied images. The app is cookie-less and has
  no state-changing endpoints, so there is no CSRF surface beyond this.
- **Input limits & sanitized errors** — titles are whitespace-normalised and capped at 200 chars;
  API errors are generic (`upstream fetch failed`, `tmdb lookup failed`) and never leak exception
  text or the API key.
- **No wildcard CORS** — the API endpoints are same-origin only; browsers on other sites cannot
  call them.
- **Timeouts** — proxy 15 s per attempt (up to 3 quick retries when Letterboxd returns a
  Cloudflare challenge page, capped by a 20 s total budget), TMDB 10 s; functions allow up to
  30 s (`vercel.json`).
- **Security headers** — CSP (self-hosted scripts only; Google Fonts + https images allowed;
  `connect-src` limited to self plus the Letterboxd/boxd.it/TMDB hosts the app calls),
  `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, HSTS,
  `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`,
  `X-Permitted-Cross-Domain-Policies: none`. The same CSP is also in a `<meta>` tag so local
  testing matches production.
- **XSS** — every dynamic value is escaped with `esc()` before it reaches `innerHTML`;
  fetched Letterboxd HTML is parsed with `DOMParser` (inert) and only read as text; there is
  no `eval`, no inline script and no inline event handler. `tests/test_api_security.py`
  covers the API guards and runs in CI.
- **`robots.txt`** disallows `/api/` so crawlers do not spend function invocations.

Tuning: if you expect traffic from many users behind one NAT, raise the rate limits in Vercel's
environment variables. If you need distributed rate limiting, put Vercel WAF / Upstash-style
counters in front of `/api/*`; the in-memory limiter is intentionally dependency-free.

## Deploy on Vercel (free Hobby plan)

1. Push this repo to GitHub.
2. On https://vercel.com: **Add New → Project** and import the repo.
   No framework, no build command — Vercel serves the root static files and turns
   `api/*.py` into serverless functions automatically. `vercel.json` and `.vercelignore`
   are picked up automatically.
3. In the project: **Settings → Environment Variables** → add `TMDB_KEY`
   (for Production, Preview and Development). Optionally set `PROXY_RATE_LIMIT` /
   `TMDB_RATE_LIMIT`.
4. **Deploy**. Your app is live at `https://<project>.vercel.app/`; the functions are at
   `/api/proxy` and `/api/tmdb`.

Notes for production:

- `.env` is git-ignored and listed in `.vercelignore`; never commit real keys. If a key ever
  leaks, rotate it in TMDB and update the Vercel env var.
- Vercel's Hobby plan has monthly limits on function invocations, function duration and fast
  data transfer. Edge caching keeps repeat traffic cheap, and TMDB images no longer flow through
  the function, but a very large viral spike can still exhaust Hobby quotas — check usage under
  **Project → Observability** and consider Pro if traffic grows.
- To move to a VPS or other host later, keep the static files as they are and expose the same
  two endpoints behind any Python WSGI/HTTP setup — the frontend only depends on `/api/*`.
  Remember to reproduce the allow-list, cache headers and security headers from `vercel.json`.

## Known third-party dependencies

- Google Fonts (fonts.googleapis.com / fonts.gstatic.com) for the UI and card fonts.
- TMDB API + image CDN (server-side lookup via `TMDB_KEY`; images loaded by the browser).
- Letterboxd pages, activity (RSS) feeds and images, fetched through `/api/proxy` for links or
  usernames the user supplies.
