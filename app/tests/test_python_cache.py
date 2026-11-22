"""Valida a limpeza de arquivos legados do LomaTunes."""

import importlib.util
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest


PATH = Path(__file__).resolve().parents[1] / "python/ytdlp/cache.py"
SPEC = importlib.util.spec_from_file_location("cache_sob_teste", PATH)
CACHE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CACHE)


class LegacyCacheTest(unittest.TestCase):
    def test_removes_only_known_files_from_private_cache_directories(self):
        with TemporaryDirectory() as temp:
            private = Path(temp) / "files"
            cache = private / "audio_cache"
            cache.mkdir(parents=True)
            allowed = cache / "previous.m4a"
            allowed.write_bytes(b"abc")
            missing = cache / "missing.m4a"
            protected = private / "playlist.mp4"
            protected.write_bytes(b"data")
            external_cache = Path(temp) / "audio_cache"
            external_cache.mkdir()
            wrong = external_cache / "same-name.m4a"
            wrong.write_bytes(b"music")
            payload = list(map(str, [allowed, missing, protected, wrong]))

            result = CACHE.cleanup_cache(payload, str(private))
            self.assertEqual(result["removed"], [str(allowed)])
            self.assertEqual(result["missing"], [str(missing)])
            self.assertEqual(result["errors"], [str(protected), str(wrong)])
            self.assertEqual(result["freedBytes"], 3)
            self.assertTrue(protected.exists())
            self.assertTrue(wrong.exists())
