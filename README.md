# ReviewStubs

Turns a Letterboxd review into an Instagram Story card (1080x1920 PNG).

## Files
- index.html  — the page (controls + preview)
- style.css  — styling (5 templates, backdrop layers)
- app.js     — logic (Letterboxd fetch, TMDB, render, dynamic text sizing)
- server.py  — local proxy (Letterboxd CORS fix + TMDB API key)
- start.bat  — one-click launcher

## Run it
Double-click `start.bat`, or manually:

    python server.py

Then open http://127.0.0.1:8000/

## Requirements
- Python 3.12 (uv install at C:\Users\harits\AppData\Roaming\uv\python\...)
- curl_cffi  (pip install curl_cffi)

## TMDB API key
Create a `.env` file next to `server.py` (it is git-ignored, never commit it):

    TMDB_KEY=your_tmdb_api_key_here

Get a free key at https://www.themoviedb.org/settings/api. `server.py` reads it from the
environment or from `.env` on startup.
