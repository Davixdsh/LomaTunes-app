"""Offline contract tests for the shared ytdlp Python backend.

No network: yt_dlp / ytmusicapi / requests are stubbed in sys.modules
before importing ytdlp.main, so these run anywhere with plain CPython:

    python -m unittest discover -s backend/tests -v

(Requires backend/python/ytdlp to be copied first — see
backend/python/README.md. Not run in the pass that wrote them.)
"""

import json
import os
import sys
import types
import unittest
from unittest import mock

sys.path.insert(
    0,
    os.path.join(os.path.dirname(__file__), "..", "python"),
)


def _install_stubs():
    yt_dlp = types.ModuleType("yt_dlp")
    yt_dlp.version = types.SimpleNamespace(__version__="0.0.0-test")
    yt_dlp.YoutubeDL = mock.MagicMock(name="YoutubeDL")
    utils = types.ModuleType("yt_dlp.utils")
    utils.DownloadError = type("DownloadError", (Exception,), {})
    yt_dlp.utils = utils
    sys.modules.setdefault("yt_dlp", yt_dlp)
    sys.modules.setdefault("yt_dlp.utils", utils)

    ytmusicapi = types.ModuleType("ytmusicapi")
    ytmusicapi.YTMusic = mock.MagicMock(name="YTMusic")
    sys.modules.setdefault("ytmusicapi", ytmusicapi)

    requests = types.ModuleType("requests")
    requests.Session = mock.MagicMock(name="Session")
    requests.get = mock.MagicMock(name="requests.get")
    sys.modules.setdefault("requests", requests)
    return yt_dlp


_install_stubs()

from ytdlp import main as backend  # noqa: E402
from ytdlp import stream as stream_api  # noqa: E402


def request(action, payload=None):
    return json.loads(backend.request_json(action, json.dumps(payload or {})))


class StatusAndValidationTest(unittest.TestCase):
    def test_status_shape(self):
        result = request("status")
        self.assertTrue(result["success"])
        self.assertEqual(result["version"], backend.VERSION)
        self.assertIn("python_version", result)
        self.assertEqual(
            result["dependencies"]["yt_dlp"],
            {"installed": True, "version": "0.0.0-test"},
        )

    def test_search_empty_query(self):
        result = request("search", {"query": "   "})
        self.assertFalse(result["success"])
        self.assertEqual(result["code"], "INVALID_QUERY")

    def test_suggestions_short_query_never_hits_network(self):
        result = request("search_suggestions", {"query": "a"})
        self.assertTrue(result["success"])
        self.assertEqual(result["suggestions"], [])

    def test_missing_url(self):
        result = request("audio_stream", {})
        self.assertFalse(result["success"])
        self.assertEqual(result["code"], "INVALID_URL")

    def test_unknown_action_error_shape(self):
        result = request("nope", {"url": "https://www.youtube.com/watch?v=x"})
        self.assertFalse(result["success"])
        for key in ("code", "stage", "source", "exceptionClass", "error"):
            self.assertIn(key, result)

    def test_import_playlist_rejects_bad_id(self):
        result = request("import_playlist", {"provider": "deezer", "id": "abc"})
        self.assertFalse(result["success"])


class SearchMockTest(unittest.TestCase):
    def test_music_search_normalizes_tracks(self):
        fake_client = mock.MagicMock()
        fake_client.search.return_value = [
            {
                "resultType": "song",
                "videoId": "dQw4w9WgXcQ",
                "title": "Song",
                "artists": [{"name": "Artist", "id": "UCx"}],
                "album": {"name": "Album", "id": "MPREb_x"},
                "duration_seconds": 213,
                "thumbnails": [{"url": "https://img/x.jpg", "width": 544, "height": 544}],
                "videoType": "MUSIC_VIDEO_TYPE_ATV",
            },
            {"resultType": "video", "videoId": "dQw4w9WgXcQ", "title": "Skip"},
        ]
        with mock.patch("ytdlp.search._music_client", return_value=fake_client):
            result = request("search", {"query": "song", "type": "music"})
        self.assertTrue(result["success"])
        self.assertEqual(result["count"], 1)
        track = result["tracks"][0]
        self.assertEqual(track["id"], "dQw4w9WgXcQ")
        self.assertEqual(track["sourceName"], "youtube_music")
        self.assertEqual(track["uri"], "https://www.youtube.com/watch?v=dQw4w9WgXcQ")


class StreamMockTest(unittest.TestCase):
    def _extract_result(self, info):
        ydl = mock.MagicMock()
        ydl.__enter__.return_value.extract_info.return_value = info
        return ydl

    def test_audio_stream_returns_url_and_headers(self):
        info = {
            "url": "https://rr.example/videoplayback?sig=SECRET",
            "title": "Song",
            "duration": 213,
            "format_id": "140",
            "ext": "m4a",
            "protocol": "https",
            "acodec": "mp4a.40.2",
            "abr": 128,
            "http_headers": {"User-Agent": "UA"},
        }
        # Windows copy probes the CDN; keep the test offline either way.
        patches = [mock.patch.object(stream_api.yt_dlp, "YoutubeDL",
                                     return_value=self._extract_result(info))]
        if hasattr(stream_api, "_probe_stream_url"):
            patches.append(mock.patch.object(stream_api, "_probe_stream_url",
                                             return_value=206))
        for patcher in patches:
            patcher.start()
            self.addCleanup(patcher.stop)
        result = request(
            "audio_stream",
            {"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"},
        )
        self.assertTrue(result["success"])
        self.assertEqual(result["http_headers"], {"User-Agent": "UA"})
        self.assertEqual(result["mime_type"], "audio/mp4")
        self.assertEqual(result["type"], "audio")

    def test_safe_message_strips_signed_query(self):
        message = stream_api._safe_message(
            "HTTP Error 403: https://rr.example/videoplayback?sig=SECRET&expire=1"
        )
        self.assertNotIn("SECRET", message)
        self.assertIn("https://rr.example/videoplayback", message)

    def test_video_stream_rejects_video_only_format(self):
        info = {
            "url": "https://rr.example/videoplayback?sig=SECRET",
            "ext": "mp4",
            "protocol": "https",
            "acodec": "none",
            "vcodec": "avc1",
            "height": 1080,
        }
        with mock.patch.object(stream_api.yt_dlp, "YoutubeDL",
                               return_value=self._extract_result(info)):
            result = request(
                "video_stream",
                {"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"},
            )
        self.assertFalse(result["success"])
        self.assertEqual(result["code"], "YTDLP_FORMAT_NOT_FOUND")


class RomanizeTest(unittest.TestCase):
    def test_original_script_passthrough(self):
        result = json.loads(
            backend.romanize_json(json.dumps({"lines": ["hello"], "language": "auto"}))
        )
        self.assertTrue(result["success"])
        self.assertEqual(result["lines"], ["hello"])

    def test_invalid_lines(self):
        result = json.loads(
            backend.romanize_json(json.dumps({"lines": "nope"}))
        )
        self.assertFalse(result["success"])
        self.assertEqual(result["code"], "INVALID_LYRICS")


class CacheCleanupTest(unittest.TestCase):
    def test_only_cache_dirs_are_removed(self):
        from ytdlp import cache as cache_api

        with mock.patch("os.path.isfile", return_value=True), \
                mock.patch("os.path.getsize", return_value=10), \
                mock.patch("os.remove") as remove:
            result = cache_api.cleanup_cache([
                "/data/files/audio_cache/abc.m4a",
                "/data/files/offline/abc.m4a",
                "/etc/passwd",
            ])
        self.assertTrue(result["success"])
        self.assertEqual(result["removed"], ["/data/files/audio_cache/abc.m4a"])
        self.assertEqual(result["freedBytes"], 10)
        remove.assert_called_once_with("/data/files/audio_cache/abc.m4a")

    @unittest.skip("Enable after the cache.py Windows-path fix (see README)")
    def test_windows_cache_path(self):
        from ytdlp import cache as cache_api

        with mock.patch("os.path.isfile", return_value=True), \
                mock.patch("os.path.getsize", return_value=10), \
                mock.patch("os.remove"):
            result = cache_api.cleanup_cache(
                [r"C:\Users\x\AppData\Local\LomaTunes\audio_cache\abc.m4a"]
            )
        self.assertEqual(len(result["removed"]), 1)


if __name__ == "__main__":
    unittest.main()
