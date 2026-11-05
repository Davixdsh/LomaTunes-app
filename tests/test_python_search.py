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

    def test_query_encoded_and_result_limit(self):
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
            tracks = search.search_youtube('a & ação', 2)
        self.assertEqual(len(tracks), 2)
        self.assertIn('%26', seen[0][0])
        self.assertEqual(seen[0][1], 2)

    def test_blank_query_fails(self):
        with self.assertRaises(ValueError):
            search.search_youtube(' ')


if __name__ == '__main__':
    unittest.main()
