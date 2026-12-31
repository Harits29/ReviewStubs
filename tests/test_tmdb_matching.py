"""Regression tests for TMDB title+year matching in /api/tmdb.

Stdlib only, no network: run with `python -m unittest discover -s tests`.
"""
import importlib.util
import pathlib
import unittest
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlparse
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


tmdb = _load("storycard_tmdb_match", "api/tmdb.py")


# Trimmed copy of a real TMDB /search/movie?query=Resurrection response,
# in TMDB's relevance order. Note the first hit is "Mechanic: Resurrection".
RESULTS = [
    {"id": 278924, "title": "Mechanic: Resurrection", "original_title": "Mechanic: Resurrection",
     "release_date": "2016-08-25"},
    {"id": 8078, "title": "Alien Resurrection", "original_title": "Alien Resurrection",
     "release_date": "1997-11-12"},
    {"id": 878608, "title": "Resurrection", "original_title": "\u72c2\u91ce\u65f6\u4ee3",
     "release_date": "2025-11-22", "director": "Bi Gan"},
    {"id": 11442, "title": "Halloween: Resurrection", "original_title": "Halloween: Resurrection",
     "release_date": "2002-07-01"},
    {"id": 10359, "title": "Resurrection", "original_title": "Resurrection",
     "release_date": "1999-06-05", "director": "Russell Mulcahy"},
    {"id": 872497, "title": "Resurrection", "original_title": "Resurrection",
     "release_date": "2022-07-29", "director": "Andrew Semans"},
    {"id": 1572413, "title": "Resurrection", "original_title": "Resurrection",
     "release_date": "2025-10-31", "director": "Someone Else"},
]


class FakeTMDB:
    """Stands in for tmdb._get_json, serving RESULTS and detail payloads."""

    def __init__(self, results=None):
        self.results = list(RESULTS if results is None else results)
        self.search_calls = []
        self.detail_ids = []

    def __call__(self, url):
        parsed = urlparse(url)
        if parsed.path == "/3/search/movie":
            qs = parse_qs(parsed.query)
            self.search_calls.append(qs)
            results = self.results
            if qs.get("primary_release_year"):
                year = qs["primary_release_year"][0]
                results = [r for r in results if (r.get("release_date") or "").startswith(year)]
            return {"results": results}
        if parsed.path.startswith("/3/movie/"):
            mid = int(parsed.path.rsplit("/", 1)[1])
            self.detail_ids.append(mid)
            movie = next((r for r in self.results if r["id"] == mid), {})
            return {
                "id": mid,
                "title": movie.get("title", ""),
                "release_date": movie.get("release_date", ""),
                "poster_path": "/p.jpg",
                "backdrop_path": "/b.jpg",
                "credits": {
                    "crew": [{"job": "Director", "name": movie.get("director", "")}],
                    "cast": [{"name": "Someone"}],
                },
                "images": {},
            }
        raise AssertionError("unexpected url: " + url)


class TmdbMatchingTests(unittest.TestCase):
    def setUp(self):
        tmdb._cache.clear()

    def _lookup(self, fake, *args, **kwargs):
        with mock.patch.object(tmdb, "_get_json", side_effect=fake):
            return tmdb.lookup(*args, **kwargs)

    def test_year_picks_reviewed_film_over_more_popular_same_title(self):
        fake = FakeTMDB()
        out = self._lookup(fake, "Resurrection", 2025, api_key="test-key")
        self.assertEqual(fake.detail_ids, [878608])
        self.assertEqual(out["director"], "Bi Gan")
        self.assertEqual(out["year"], "2025")
        # the first search must carry a strict primary_release_year filter
        self.assertEqual(fake.search_calls[0].get("primary_release_year"), ["2025"])

    def test_year_as_string_and_trailing_year_in_title(self):
        for args in (("Resurrection", "2025"), ("Resurrection (2025)", None)):
            tmdb._cache.clear()
            fake = FakeTMDB()
            out = self._lookup(fake, args[0], args[1], api_key="test-key")
            self.assertEqual(fake.detail_ids, [878608])
            self.assertEqual(out["year"], "2025")

    def test_title_only_still_prefers_exact_title_over_fuzzy_hit(self):
        fake = FakeTMDB()
        out = self._lookup(fake, "Resurrection", api_key="test-key")
        # "Mechanic: Resurrection" is TMDB's first hit but not an exact match
        self.assertEqual(fake.detail_ids, [878608])
        self.assertEqual(out["director"], "Bi Gan")
        self.assertNotIn("primary_release_year", fake.search_calls[0])

    def test_other_year_returns_that_years_film(self):
        fake = FakeTMDB()
        out = self._lookup(fake, "Resurrection", 2022, api_key="test-key")
        self.assertEqual(fake.detail_ids, [872497])
        self.assertEqual(out["director"], "Andrew Semans")

    def test_letterboxd_year_not_matching_tmdb_primary_year_falls_back(self):
        # e.g. a festival year on Letterboxd while TMDB lists the wide release
        fake = FakeTMDB()
        out = self._lookup(fake, "Resurrection", 2024, api_key="test-key")
        # filtered search had no hit, so an unfiltered search picked the exact
        # title match closest to 2024 (2025 over 2022/1999)
        self.assertEqual(fake.detail_ids, [878608])
        self.assertEqual(out["year"], "2025")
        self.assertTrue(any("primary_release_year" in c for c in fake.search_calls))
        self.assertTrue(any("primary_release_year" not in c for c in fake.search_calls))

    def test_accents_and_punctuation_do_not_break_exact_match(self):
        fake = FakeTMDB([
            {"id": 1, "title": "Amelie: A Movie", "original_title": "Amelie Something Else",
             "release_date": "2001-04-25", "director": "Fuzzy"},
            {"id": 2, "title": "Am\u00e9lie", "original_title": "Le Fabuleux Destin d'Am\u00e9lie Poulain",
             "release_date": "2001-04-25", "director": "Jean-Pierre Jeunet"},
        ])
        out = self._lookup(fake, "Amelie", 2001, api_key="test-key")
        self.assertEqual(fake.detail_ids, [2])
        self.assertEqual(out["director"], "Jean-Pierre Jeunet")

    def test_cache_is_keyed_by_year(self):
        fake = FakeTMDB()
        with mock.patch.object(tmdb, "_get_json", side_effect=fake):
            a = tmdb.lookup("Resurrection", 2022, api_key="test-key")
            b = tmdb.lookup("Resurrection", 2025, api_key="test-key")
            c = tmdb.lookup("Resurrection", 2025, api_key="test-key")
        self.assertEqual(a["director"], "Andrew Semans")
        self.assertEqual(b["director"], "Bi Gan")
        self.assertIs(b, c)  # second 2025 lookup came from cache
        self.assertEqual(fake.detail_ids, [872497, 878608])

    def test_respond_accepts_year_and_ignores_invalid_year(self):
        with mock.patch.object(tmdb, "lookup", return_value=None) as m:
            tmdb.respond("title=Resurrection&year=2025")
            m.assert_called_with("Resurrection", "2025")
        with mock.patch.object(tmdb, "lookup", return_value=None) as m:
            tmdb.respond("title=Resurrection&year=not-a-year")
            m.assert_called_with("Resurrection", None)
        with mock.patch.object(tmdb, "lookup", return_value=None) as m:
            tmdb.respond("title=Resurrection")
            m.assert_called_with("Resurrection", None)


class FakeTMDBById:
    """Stands in for tmdb._get_json for exact-id lookups; id 404 is missing."""

    def __init__(self):
        self.detail_ids = []

    def __call__(self, url):
        parsed = urlparse(url)
        if parsed.path.startswith("/3/movie/"):
            mid = int(parsed.path.rsplit("/", 1)[1])
            self.detail_ids.append(mid)
            if mid == 404:
                raise HTTPError(url, 404, "Not Found", None, None)
            return {
                "id": mid,
                "title": "Resurrection",
                "release_date": "2025-11-22",
                "poster_path": "/p.jpg",
                "backdrop_path": "/b.jpg",
                "credits": {
                    "crew": [{"job": "Director", "name": "Bi Gan"}],
                    "cast": [{"name": "Someone"}],
                },
                "images": {},
            }
        raise AssertionError("unexpected url: " + url)


class TmdbIdLookupTests(unittest.TestCase):
    def setUp(self):
        tmdb._cache.clear()

    def test_lookup_by_id_fetches_exact_movie_without_search(self):
        fake = FakeTMDBById()
        with mock.patch.object(tmdb, "_get_json", side_effect=fake):
            out = tmdb.lookup_by_id("878608", api_key="test-key")
        self.assertEqual(fake.detail_ids, [878608])
        self.assertEqual(out["director"], "Bi Gan")
        self.assertEqual(out["year"], "2025")
        self.assertEqual(out["poster"], "https://image.tmdb.org/t/p/w780/p.jpg")

    def test_lookup_by_id_caches_and_handles_missing(self):
        fake = FakeTMDBById()
        with mock.patch.object(tmdb, "_get_json", side_effect=fake):
            a = tmdb.lookup_by_id(878608, api_key="test-key")
            b = tmdb.lookup_by_id("878608", api_key="test-key")
            missing = tmdb.lookup_by_id(404, api_key="test-key")
            bad = tmdb.lookup_by_id("not-an-id", api_key="test-key")
        self.assertIs(a, b)
        self.assertIsNone(missing)
        self.assertIsNone(bad)
        self.assertEqual(fake.detail_ids, [878608, 404])

    def test_respond_id_path_and_validation(self):
        with mock.patch.object(tmdb, "lookup_by_id", return_value=None) as m:
            status, _headers, _body = tmdb.respond("id=878608")
            m.assert_called_with(878608)
            self.assertEqual(status, 404)
        with mock.patch.object(tmdb, "lookup_by_id", return_value=None) as m:
            status, _headers, _body = tmdb.respond("id=abc")
            m.assert_not_called()
            self.assertEqual(status, 400)
        with mock.patch.object(tmdb, "lookup", return_value=None) as m:
            tmdb.respond("id=878608&title=Resurrection")
            m.assert_not_called()


if __name__ == "__main__":
    unittest.main()
