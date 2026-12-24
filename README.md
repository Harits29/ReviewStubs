# ReviewStubs

Turns a Letterboxd review into an Instagram Story card (1080x1920 PNG).

## How it works

- `index.html`, `style.css`, `app.js` — the static site (controls, preview, export)
- `api/proxy.py` — serverless function `GET /api/proxy?url=...`: fetches a Letterboxd page
  or poster/backdrop image server-side (no CORS, browser User-Agent, SSRF guard)
- `api/tmdb.py` — serverless function `GET /api/tmdb?title=...`: TMDB lookup; the API key
  stays server-side
- `server.py` — local dev server: serves the static site **and the same `/api/*` endpoints**
  (it imports `api/proxy.py` and `api/tmdb.py`, so local == production)
- `start.bat` — one-click local launcher

Everything uses only the Python standard library — no `pip install` needed.

## Run locally

    python server.py

Then open http://127.0.0.1:4444/ (or double-click `start.bat`).

## TMDB API key

Create a `.env` file next to `server.py` (git-ignored — never commit it):

    TMDB_KEY=your_tmdb_api_key_here

Get a free key at https://www.themoviedb.org/settings/api.

## Deploy on Vercel (free Hobby plan)

1. Push this repo to GitHub.
2. On https://vercel.com: **Add New → Project** and import the repo.
   No framework, no build command — Vercel serves the root static files and turns
   `api/*.py` into serverless functions automatically.
3. In the project: **Settings → Environment Variables** → add `TMDB_KEY`
   (for Production, Preview and Development).
4. **Deploy**. Your app is live at `https://<project>.vercel.app/`; the functions are at
   `/api/proxy` and `/api/tmdb`.

To move to a VPS or other host later, keep the static files as they are and run the same
two endpoints behind any Python WSGI/HTTP setup — the frontend only depends on `/api/*`.
