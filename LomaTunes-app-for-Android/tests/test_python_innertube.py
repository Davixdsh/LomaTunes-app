import pathlib
import sys
import unittest
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "LomaTunes-app-for-Windows/python"))
from ytdlp import innertube

PLAYER = {
    "playabilityStatus": {"status": "OK"},
    "videoDetails": {"title": "Song", "lengthSeconds": "200", "author": "Artist"},
    "streamingData": {
        "formats": [{"itag": 18, "url": "https://cdn.example/v18",
                     "mimeType": 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                     "height": 360, "width": 640, "bitrate": 500000}],
        "adaptiveFormats": [
            {"itag": 140, "url": "https://cdn.example/a140",
             "mimeType": 'audio/mp4; codecs="mp4a.40.2"', "bitrate": 131000},
            {"itag": 251, "url": "https://cdn.example/a251",
             "mimeType": 'audio/webm; codecs="opus"', "bitrate": 160000},
            {"itag": 137, "url": "https://cdn.example/v137",
             "mimeType": 'video/mp4; codecs="avc1.640028"', "height": 1080,
             "bitrate": 4000000},
        ],
    },
}


class InnerTubeTest(unittest.TestCase):
    def test_audio_prefers_aac(self):
        with patch.object(innertube, "_player", return_value=PLAYER):
            result = innertube.get_stream("https://youtu.be/abcdefghijk", "audio", "high")
        self.assertEqual(result["format_id"], "140")
        self.assertEqual(result["ext"], "m4a")
        self.assertEqual(result["provider"], "innertube")

    def test_video_never_returns_video_only(self):
        with patch.object(innertube, "_player", return_value=PLAYER):
            result = innertube.get_stream("abcdefghijk", "video", "1080p")
        self.assertEqual(result["format_id"], "18")
        self.assertNotEqual(result["acodec"], "none")

    def test_bot_block_maps_to_retryable_code(self):
        blocked = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                         "reason": "Sign in to confirm you're not a bot"}}
        with patch.object(innertube, "_player", return_value=blocked):
            with self.assertRaises(innertube.InnerTubeError) as ctx:
                innertube.get_stream("abcdefghijk", "audio")
        self.assertIn(ctx.exception.code,
                      ("YTDLP_AUTH_REQUIRED", "YTDLP_PROVIDER_BLOCKED"))

    def test_refused_url_rotates_client(self):
        calls = []

        def fake_player(video_id, client):
            calls.append(client)
            return PLAYER

        with patch.object(innertube, "_player", side_effect=fake_player), \
                patch.object(innertube, "_url_ok",
                             side_effect=[False, True]), \
                patch.object(innertube._auth, "signed_in", return_value=False):
            result = innertube.get_stream("abcdefghijk", "audio", "high")
        self.assertEqual(result["format_id"], "140")
        self.assertEqual(len(calls), 2)

    def test_account_fallback_after_anonymous_refused(self):
        blocked = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                         "reason": "Sign in to confirm you're not a bot"}}
        with patch.object(innertube, "_player", return_value=blocked), \
                patch.object(innertube, "_account_player",
                             return_value=PLAYER) as account, \
                patch.object(innertube, "_url_ok", return_value=True), \
                patch.object(innertube._auth, "signed_in", return_value=True):
            result = innertube.get_stream("abcdefghijk", "audio", "high")
        self.assertEqual(result["format_id"], "140")
        account.assert_called()


if __name__ == "__main__":
    unittest.main()
