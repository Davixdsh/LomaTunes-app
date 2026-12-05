"""Offline contract tests; no network or installed yt-dlp needed."""
import importlib.util
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.modules.setdefault('yt_dlp', types.SimpleNamespace())
spec = importlib.util.spec_from_file_location('search_under_test', ROOT / 'python/ytdlp/search.py')
search = importlib.util.module_from_spec(spec)
spec.loader.exec_module(search)


class SearchContracts(unittest.TestCase):
    def test_flat_metadata_avoids_extraction(self):
        class YDL:
            def extract_info(self, *_args, **_kwargs):
                raise AssertionError('Metadata already present')
        result = search._enrich_search_result(YDL(), {'id': 'abcdefghijk', 'title': 'Dynamite', 'channel': 'BTS – Topic', 'duration': 199})
        self.assertEqual(result['artist'], 'BTS – Topic')
        self.assertEqual(result['channel'], 'BTS – Topic')
        self.assertEqual(search.format_duration(result['duration']), '03:19')

    def test_missing_channel_enriched_once(self):
        calls = []
        class YDL:
            def extract_info(self, *args, **kwargs):
                calls.append(args)
                return {'channel': 'BTS - Topic', 'duration': 199}
        self.assertEqual(search._enrich_search_result(YDL(), {'id': 'abcdefghijk'})['channel'], 'BTS - Topic')
        self.assertEqual(len(calls), 1)

    def test_video_uses_normal_youtube_and_result_limit(self):
        seen = []
        class YDL:
            def __init__(self, opts):
                self.opts = opts
            def __enter__(self):
                self.assert_limit = self.opts['playlistend']
                return self
            def __exit__(self, *args):
                pass
            def extract_info(self, target, **kwargs):
                seen.append((target, self.assert_limit))
                return {'entries': [{'id': 'abcdefghijk', 'channel': 'BTS - Topic', 'title': 'Dynamite', 'duration': 199} for _ in range(5)]}
        with patch.object(search.yt_dlp, 'YoutubeDL', YDL, create=True):
            tracks = search.search_youtube('a & ação', 2, 'video')
        self.assertEqual(len(tracks), 2)
        self.assertEqual(seen, [('ytsearch2:a & ação', 2)])

    def test_music_uses_only_song_filter_and_keeps_distinct_recordings(self):
        seen = []
        sessions = []

        class HTTPSession:
            def request(self, **kwargs):
                return kwargs["timeout"]

        class Catalog:
            def __init__(self, requests_session):
                sessions.append(requests_session)

            def search(self, query, *, filter, limit):
                seen.append((query, filter, limit))
                first = {'videoId': 'abcdefghijk', 'resultType': 'song', 'title': query,
                         'artists': [{'name': 'Artista A'}], 'album': {'name': 'Álbum A'},
                         'duration_seconds': 185}
                return [first, dict(first), {'resultType': 'video', 'videoId': 'cdefghijklm'},
                        {**first, 'videoId': 'bcdefghijkl', 'artists': [{'name': 'Artista B'}]}]

        with (
            patch.object(search, '_catalog_worker', types.SimpleNamespace()),
            patch.dict(sys.modules, {'ytmusicapi': types.SimpleNamespace(YTMusic=Catalog),
                                     'requests': types.SimpleNamespace(Session=HTTPSession)}),
        ):
            tracks = search.search_youtube('  a & ação  ', 2)
            search.search_youtube('outra música', 2)
        self.assertEqual(seen, [('a & ação', 'songs', 2), ('outra música', 'songs', 2)])
        self.assertEqual(len(sessions), 1)
        self.assertEqual(sessions[0].request(), (3.05, 8))
        self.assertEqual([track['videoId'] for track in tracks], ['abcdefghijk', 'bcdefghijkl'])
        self.assertEqual(tracks[0]['album']['name'], 'Álbum A')
        self.assertEqual(tracks[1]['artists'][0]['name'], 'Artista B')
        self.assertEqual(tracks[0]['duration'], 185)

    def test_search_suggestions_are_trimmed_deduplicated_and_limited(self):
        class Catalog:
            def get_search_suggestions(self, query, detailed_runs=False):
                self.query = query
                self.detailed_runs = detailed_runs
                return [" faded ", "Faded", "faded alan walker", "", None, "faded lyrics"]

        catalog = Catalog()
        with patch.object(search, "_music_client", return_value=catalog):
            suggestions = search.get_search_suggestions("  fade  ", limit=2)
        self.assertEqual(catalog.query, "fade")
        self.assertFalse(catalog.detailed_runs)
        self.assertEqual(suggestions, ["faded", "faded alan walker"])

    def test_short_search_suggestions_skip_network(self):
        with patch.object(search, "_music_client", side_effect=AssertionError("network should not run")):
            self.assertEqual(search.get_search_suggestions(" a "), [])

    def test_blank_query_fails(self):
        with self.assertRaises(ValueError):
            search.search_youtube(' ')


if __name__ == '__main__':
    unittest.main()
