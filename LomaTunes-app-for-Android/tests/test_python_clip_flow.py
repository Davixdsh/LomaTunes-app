"""Videoclip in-flow + anonymous PO token + abuse limiter.

Davi's rules (2026-12-29): logged-in profile uses the person's own
account and never generates an anonymous token; logged-out profile
generates its own isolated token; limiter is exactly 50 requests
per minute on the clip path, the 51st blocks that path for 1 hour;
the clip plays in flow (local DASH SegmentBase, no remux).
"""
import os
import sys
import unittest
import xml.etree.ElementTree as ET
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..",
                                "shared", "python"))
from ytdlp import abuse_limiter, dash_manifest, innertube, po_token, stream  # noqa: E402


class FakeClock:
    def __init__(self):
        self.now = 1_000_000.0

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


class AbuseLimiterTest(unittest.TestCase):
    def test_fifty_pass_fifty_first_blocks_one_hour(self):
        clock = FakeClock()
        logs = []
        limiter = abuse_limiter.AbuseLimiter(clock=clock,
                                             logger=logs.append)
        for _ in range(50):
            limiter.acquire("perfil-a", kind="player")
        with self.assertRaises(abuse_limiter.AbuseBlocked) as ctx:
            limiter.acquire("perfil-a", kind="player")
        self.assertEqual(ctx.exception.code, "CLIP_ABUSE_BLOCKED")
        self.assertAlmostEqual(ctx.exception.retry_after_seconds,
                               3600.0, delta=1.0)
        self.assertTrue(any("BLOCKED" in line for line in logs))
        # Still blocked just before the hour, free right after.
        clock.advance(3599)
        with self.assertRaises(abuse_limiter.AbuseBlocked):
            limiter.acquire("perfil-a", kind="probe")
        clock.advance(2)
        self.assertEqual(limiter.acquire("perfil-a", kind="player"), 1)

    def test_block_is_per_profile_and_not_extended(self):
        clock = FakeClock()
        limiter = abuse_limiter.AbuseLimiter(clock=clock,
                                             logger=lambda m: None)
        for _ in range(51):
            try:
                limiter.acquire("perfil-a", kind="player")
            except abuse_limiter.AbuseBlocked:
                pass
        # Another profile is untouched by the burst/block.
        self.assertEqual(limiter.acquire("perfil-b", kind="player"), 1)
        # Refused calls during the block do not extend it.
        clock.advance(1800)
        with self.assertRaises(abuse_limiter.AbuseBlocked) as ctx:
            limiter.acquire("perfil-a", kind="player")
        self.assertAlmostEqual(ctx.exception.retry_after_seconds,
                               1800.0, delta=1.0)

    def test_normal_use_with_prefetch_never_trips(self):
        # ~100 songs/day with clip prefetch: a busy minute is a
        # flip (2 player + 2 probes + 1 mint) plus three prefetched
        # clips (~4 calls each) -- far under 50/minute.
        clock = FakeClock()
        limiter = abuse_limiter.AbuseLimiter(clock=clock,
                                             logger=lambda m: None)
        for minute in range(30):
            for kind in (["po-token"] + ["player", "probe"] * 2
                         + ["player", "probe"] * 6):
                limiter.acquire("perfil-a", kind=kind)
            clock.advance(60)
        self.assertEqual(limiter.blocked_until("perfil-a"), 0.0)


class PoTokenIsolationTest(unittest.TestCase):
    def setUp(self):
        po_token.reset_for_tests()
        abuse_limiter.reset_for_tests()

    def tearDown(self):
        po_token.reset_for_tests()
        abuse_limiter.reset_for_tests()

    def test_logged_in_never_mints_and_never_reads_token(self):
        self.assertEqual(po_token.clip_route(True), "account")
        self.assertFalse(po_token.mint_request_allowed("a", True))
        po_token.store_minted("a", "JqwPCzJnYyY", "tok-a", "vis-a")
        # Even a token minted before sign-in is not handed back to
        # the logged-in profile: the account route is theirs.
        self.assertEqual(
            po_token.token_for("a", "JqwPCzJnYyY", logged_in=True), "")

    def test_logged_out_token_isolated_per_profile(self):
        self.assertEqual(po_token.clip_route(False), "anonymous")
        self.assertTrue(po_token.mint_request_allowed("a", False))
        po_token.store_minted("a", "JqwPCzJnYyY", "tok-a", "vis-a")
        self.assertEqual(po_token.token_for("a", "JqwPCzJnYyY"),
                         "tok-a")
        # Profile B never sees A's token or visitor.
        self.assertEqual(po_token.token_for("b", "JqwPCzJnYyY"), "")
        self.assertEqual(po_token.visitor_for("b"), "")
        self.assertEqual(po_token.visitor_for("a"), "vis-a")
        # Switching back and forth does not mix identities.
        po_token.store_minted("b", "JqwPCzJnYyY", "tok-b", "vis-b")
        self.assertEqual(po_token.token_for("a", "JqwPCzJnYyY"),
                         "tok-a")
        self.assertEqual(po_token.token_for("b", "JqwPCzJnYyY"),
                         "tok-b")
        # Deleting a profile forgets only its own token/visitor.
        po_token.forget_profile("a")
        self.assertEqual(po_token.token_for("a", "JqwPCzJnYyY"), "")
        self.assertEqual(po_token.visitor_for("a"), "")
        self.assertEqual(po_token.token_for("b", "JqwPCzJnYyY"),
                         "tok-b")

    def test_token_expires_and_is_not_persisted(self):
        po_token.store_minted("a", "vid", "tok", "vis",
                              ttl_seconds=10, now=1000.0)
        self.assertEqual(po_token.token_for("a", "vid", now=1005.0),
                         "tok")
        self.assertEqual(po_token.token_for("a", "vid", now=1011.0),
                         "")


def _fmt(itag, mime, **extra):
    fmt = {"itag": itag, "mimeType": mime, "bitrate": 1000000,
           "initRange": {"start": 0, "end": 740},
           "indexRange": {"start": 741, "end": 2000},
           "contentLength": "50000000", "approxDurationMs": "180000"}
    fmt.update(extra)
    return fmt


class DashManifestTest(unittest.TestCase):
    def test_segment_base_mpd_one_representation_each(self):
        video = dash_manifest.dash_format(_fmt(
            137, 'video/mp4; codecs="avc1.640028"',
            width=1920, height=1080, fps=30))
        audio = dash_manifest.dash_format(_fmt(
            140, 'audio/mp4; codecs="mp4a.40.2"',
            audioSampleRate=44100, audioChannels=2))
        mpd = dash_manifest.build_mpd(video, audio, 180)
        self.assertIsNotNone(mpd)
        root = ET.fromstring(mpd)
        ns = {"d": "urn:mpeg:dash:schema:mpd:2011"}
        reps = root.findall(".//d:Representation", ns)
        self.assertEqual(len(reps), 2)
        bases = [el.text for el in root.findall(".//d:BaseURL", ns)]
        self.assertEqual(bases, [dash_manifest.VIDEO_BASE_URL,
                                 dash_manifest.AUDIO_BASE_URL])
        # No signed URL ever lands in the manifest.
        self.assertNotIn("googlevideo", mpd)
        segment_bases = root.findall(".//d:SegmentBase", ns)
        self.assertEqual(segment_bases[0].get("indexRange"),
                         "741-2000")

    def test_missing_ranges_refuse_manifest(self):
        video = _fmt(137, 'video/mp4; codecs="avc1.640028"')
        del video["indexRange"]
        self.assertIsNone(dash_manifest.dash_format(video))
        self.assertIsNone(dash_manifest.build_mpd(None, None, 180))


class DashResultTest(unittest.TestCase):
    def test_plan_becomes_dash_stream_without_remux(self):
        plan = {
            "success": True, "preparation": "ffmpeg-remux",
            "video_url": "https://rr1.googlevideo.com/videoplayback?v",
            "audio_url": "https://rr1.googlevideo.com/videoplayback?a",
            "video_headers": {"User-Agent": "visionos"},
            "audio_headers": {"User-Agent": "visionos"},
            "dash_video": dash_manifest.dash_format(_fmt(
                137, 'video/mp4; codecs="avc1.640028"',
                width=1920, height=1080)),
            "dash_audio": dash_manifest.dash_format(_fmt(
                140, 'audio/mp4; codecs="mp4a.40.2"')),
            "duration": 180, "format_id": "137+140", "height": 1080,
            "video_id": "JqwPCzJnYyY", "videoId": "JqwPCzJnYyY",
            "expectedVideoId": "JqwPCzJnYyY",
            "clipRoute": "anonymous-token",
        }
        with patch.object(innertube, "get_windows_video_stream",
                          return_value=plan):
            result = stream.get_windows_video_stream_url(
                "https://www.youtube.com/watch?v=JqwPCzJnYyY",
                "1080p", allow_remux=False, purpose="prefetch")
        self.assertTrue(result["success"])
        self.assertEqual(result["preparation"], "dash-stream")
        self.assertEqual(result["protocol"], "dash")
        self.assertIn("SegmentBase", result["dashManifest"])
        self.assertEqual(result["clipRoute"], "anonymous-token")


class ClipRouteExtractionTest(unittest.TestCase):
    """Logged-in goes account-first; logged-out never spends it."""

    def setUp(self):
        abuse_limiter.reset_for_tests()
        po_token.reset_for_tests()

    def tearDown(self):
        abuse_limiter.reset_for_tests()
        po_token.reset_for_tests()

    def _player_data(self):
        fmt_v = _fmt(137, 'video/mp4; codecs="avc1.640028"',
                     width=1920, height=1080, bitrate=4000000)
        fmt_v["url"] = "https://rr1.googlevideo.com/videoplayback?v"
        fmt_v["height"] = 1080
        fmt_v["width"] = 1920
        fmt_a = _fmt(140, 'audio/mp4; codecs="mp4a.40.2"', bitrate=128000)
        fmt_a["url"] = "https://rr1.googlevideo.com/videoplayback?a"
        return {
            "playabilityStatus": {"status": "OK"},
            "videoDetails": {"videoId": "JqwPCzJnYyY",
                             "title": "MEGAVERSE",
                             "lengthSeconds": "180"},
            "streamingData": {"adaptiveFormats": [fmt_v, fmt_a]},
        }

    def test_logged_in_account_first_no_anonymous(self):
        calls = []

        def fake_account(video_id, client, timeout=12.0):
            calls.append(("account", client))
            return self._player_data()

        def fake_anonymous(video_id, client, fresh_identity=False,
                           timeout=12.0):
            calls.append(("anonymous", client))
            return self._player_data()

        with patch.object(innertube, "_account_attempts",
                          return_value=[("TVHTML5", True)]), \
                patch.object(innertube, "_account_player",
                             side_effect=fake_account), \
                patch.object(innertube, "_player",
                             side_effect=fake_anonymous), \
                patch.object(innertube, "_url_status",
                             return_value=(True, 206)):
            plan = innertube.get_windows_video_stream(
                "https://www.youtube.com/watch?v=JqwPCzJnYyY",
                "1080p")
        self.assertEqual(calls[0][0], "account")
        self.assertFalse(any(c[0] == "anonymous" for c in calls))
        self.assertEqual(plan["clipRoute"], "account")
        self.assertIsNotNone(plan["dash_video"])

    def test_logged_out_anonymous_only(self):
        calls = []

        def fake_anonymous(video_id, client, fresh_identity=False,
                           timeout=12.0):
            calls.append(client)
            return self._player_data()

        with patch.object(innertube, "_account_attempts",
                          return_value=[]), \
                patch.object(innertube, "_account_player",
                             side_effect=AssertionError("account!")), \
                patch.object(innertube, "_player",
                             side_effect=fake_anonymous), \
                patch.object(innertube, "_url_status",
                             return_value=(True, 206)):
            plan = innertube.get_windows_video_stream(
                "https://www.youtube.com/watch?v=JqwPCzJnYyY",
                "1080p")
        self.assertEqual(calls[0], "VISIONOS")
        self.assertEqual(plan["clipRoute"], "anonymous-token")


if __name__ == "__main__":
    unittest.main()


class ClipBudgetTest(unittest.TestCase):
    """0.4.82Testing paid 37 s per clip attempt; caps stay sane."""

    def test_extraction_deadline_capped_inside_clip_budget(self):
        seen = {}

        def fake_extract(url, quality, **kwargs):
            seen.update(kwargs)
            raise innertube.InnerTubeError(
                "indisponível", "INNERTUBE_VIDEO_UNAVAILABLE")

        for purpose, caller_deadline, cap in (
                ("playback", 50, 20.0), ("prefetch", 20, 12.0)):
            seen.clear()
            with patch.object(innertube, "get_windows_video_stream",
                              side_effect=fake_extract):
                result = stream.get_windows_video_stream_url(
                    "https://www.youtube.com/watch?v=JqwPCzJnYyY",
                    "1080p", purpose=purpose, deadline=caller_deadline)
            self.assertFalse(result["success"])
            self.assertLessEqual(seen["deadline"], cap)
            self.assertGreater(seen["deadline"], 0)
