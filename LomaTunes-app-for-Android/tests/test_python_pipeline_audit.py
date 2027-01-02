"""Behavioral tests for the Python pipeline audit slice."""
import copy
import errno
import os
import pathlib
import struct
import sys
import tempfile
import time
import unittest
import urllib.error
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "shared/python"))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from ytdlp import auth, innertube, main, stream, windows_video  # noqa: E402
import test_python_stream as base  # noqa: E402

GV = "https://rr1---sn-test.googlevideo.com"


class RankingEligibilityTest(unittest.TestCase):
    def test_clean_muxed_720_beats_risky_separate_1080(self):
        result, _ = base.run_windows({"ANDROID_VR": base.player(
            [base.muxed(22, 720)],
            [base.video_only(137, 1080, codec="avc3.640028"),
             base.audio_only(140, codec="mp4a.40.5")])})
        self.assertEqual(result["preparation"], "progressive-mp4")
        self.assertEqual(result["height"], 720)

    def test_dubbed_muxed_1080_loses_to_original_separate_720(self):
        dubbed = base.muxed(37, 1080)
        dubbed["audioTrack"] = {"audioIsDefault": False}
        result, _ = base.run_windows({"ANDROID_VR": base.player(
            [dubbed],
            [base.video_only(136, 720), base.audio_only(140)])})
        self.assertEqual(result["preparation"], "ffmpeg-remux")
        self.assertEqual(result["height"], 720)

    def test_codec_eligibility(self):
        def fmt(codecs):
            return {"mimeType": 'video/mp4; codecs="%s"' % codecs,
                    "url": GV + "/x"}
        self.assertEqual(innertube._aac_rank(fmt("mp4a.40.2")), 4)
        self.assertEqual(innertube._aac_rank(fmt("mp4a.40.5")), 1)
        for bad in ("mp4a.40.1", "mp4a.6b", "mp4a.a5", "mp4a.40.3"):
            self.assertEqual(innertube._aac_rank(fmt(bad)), 0, bad)
            self.assertNotEqual(innertube._codec(
                'audio/mp4; codecs="%s"' % bad, "audio"), "aac")
        self.assertGreater(innertube._avc_rank(fmt("avc1.640028")),
                           innertube._avc_rank(fmt("avc3.640028")))
        self.assertEqual(innertube._avc_rank(fmt("avc1.6e0028")), 0)
        self.assertEqual(innertube._avc_rank(fmt("avc1.640034")), 0)

    def test_format_rejections(self):
        good = base.video_only(137, 1080)
        self.assertFalse(innertube._format_rejection(good))
        for mutate in (
                lambda f: f.update(url="https://evil.example/x"),
                lambda f: f.update(type="FORMAT_STREAM_TYPE_OTF"),
                lambda f: f.update(drmFamilies=["WIDEVINE"]),
                lambda f: f.update(projectionType="EQUIRECTANGULAR"),
                lambda f: f.update(fps=120),
                lambda f: f.update(bitrate=80_000_000),
                lambda f: f.update(colorInfo={
                    "transferCharacteristics": "SMPTE2084"})):
            fmt = copy.deepcopy(good)
            mutate(fmt)
            self.assertIsNotNone(innertube._format_rejection(fmt), fmt)


class IdentityTest(unittest.TestCase):
    def test_expected_mismatch_rejected_before_clients(self):
        with patch.object(innertube, "_player") as player:
            with self.assertRaises(innertube.InnerTubeError) as ctx:
                innertube.get_windows_video_stream(
                    base.VIDEO_URL, expected_video_id="ZZZZZZZZZZZ")
        self.assertEqual(ctx.exception.code, "IDENTITY_MISMATCH")
        player.assert_not_called()

    def test_wrong_response_video_skipped(self):
        wrong = base.player([base.muxed(22, 720)])
        wrong["videoDetails"]["videoId"] = "ZZZZZZZZZZZ"
        result, _ = base.run_windows({
            "VISIONOS": wrong,
            "ANDROID_VR": base.player([base.muxed(18, 360)])})
        self.assertEqual(result["height"], 360)
        self.assertEqual(result["video_id"], "abcdefghijk")
        self.assertEqual(result["expectedVideoId"], "abcdefghijk")

    def test_remux_sides_carry_cpn_and_identity(self):
        data = base.player(adaptive=[base.video_only(137, 1080),
                                     base.audio_only(140)])
        data["_cpn"] = "cpn123"
        result, _ = base.run_windows({"ANDROID_VR": data})
        self.assertEqual(result["preparation"], "ffmpeg-remux")
        self.assertIn("cpn=cpn123", result["video_url"])
        self.assertIn("cpn=cpn123", result["audio_url"])
        self.assertEqual(result["video_url"].count("cpn="), 1)
        self.assertEqual(result["video_id"], "abcdefghijk")
        if "fallback_muxed" in result:
            self.assertEqual(result["fallback_muxed"]["video_id"],
                             "abcdefghijk")

    def test_bridge_result_identity_mismatch_never_playable(self):
        result = stream._verify_identity(
            {"success": True, "video_id": "ZZZZZZZZZZZ"}, "abcdefghijk")
        self.assertFalse(result["success"])
        self.assertEqual(result["code"], "IDENTITY_MISMATCH")

    def test_main_keyboard_interrupt_is_cancelled(self):
        with patch.object(main.stream_api, "get_audio_stream_url",
                          side_effect=KeyboardInterrupt):
            result = main.request(
                "audio_stream",
                '{"url": "https://youtu.be/abcdefghijk",'
                ' "expectedVideoId": "abcdefghijk"}')
        self.assertEqual(result["code"], "CANCELLED")
        self.assertTrue(result["cancelled"])


class HistoryIdentityTest(unittest.TestCase):
    def test_lockup_history_identity_preserved(self):
        item = {
            "contentId": "abcdefghijk",
            "contentType": "LOCKUP_CONTENT_TYPE_VIDEO",
            "metadata": {"lockupMetadataViewModel": {
                "title": {"content": "Song"},
                "metadata": {"contentMetadataViewModel": {
                    "metadataRows": [{"metadataParts": [
                        {"text": {"content": "Artist"}}]}]}}}},
            "onTap": {"innertubeCommand": {"watchEndpoint": {
                "videoId": "abcdefghijk",
                "watchEndpointMusicSupportedConfigs": {
                    "watchEndpointMusicConfig": {
                        "musicVideoType": "MUSIC_VIDEO_TYPE_OMV"}}}}},
        }
        track = innertube._lockup_track(item)
        self.assertEqual(track["musicVideoType"], "MUSIC_VIDEO_TYPE_OMV")
        self.assertEqual(track["videoType"], "MUSIC_VIDEO_TYPE_OMV")
        self.assertEqual(track["queueContext"]["musicVideoType"],
                         "MUSIC_VIDEO_TYPE_OMV")
        self.assertEqual(track["contentType"],
                         "LOCKUP_CONTENT_TYPE_VIDEO")


class Mp4StructuralTest(unittest.TestCase):
    def _write(self, tmp, data):
        path = os.path.join(tmp, "clip.mp4")
        with open(path, "wb") as handle:
            handle.write(data)
        return path

    def test_valid_and_nonfaststart(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write(tmp, base.MP4_BYTES)
            info = windows_video.mp4_info(path)
            self.assertEqual(info["videoProfile"], 100)
            self.assertEqual(info["audioObjectType"], 2)
            ftyp_len = struct.unpack_from(">I", base.MP4_BYTES, 0)[0]
            moov_len = struct.unpack_from(">I", base.MP4_BYTES, ftyp_len)[0]
            nonfast = (base.MP4_BYTES[:ftyp_len]
                       + base.MP4_BYTES[ftyp_len + moov_len:]
                       + base.MP4_BYTES[ftyp_len:ftyp_len + moov_len])
            path = self._write(tmp, nonfast)
            self.assertIsNone(windows_video.mp4_info(path))
            self.assertIsNotNone(windows_video.mp4_info(
                path, require_faststart=False))

    def test_esds_mp3_and_avcc_mismatch_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            bad_esds = base.MP4_BYTES.replace(
                bytes([0x04, 17, 0x40, 0x15]),
                bytes([0x04, 17, 0x6B, 0x15]))
            self.assertIsNone(windows_video.mp4_info(
                self._write(tmp, bad_esds)))
            bad_sps = base.MP4_BYTES.replace(
                bytes.fromhex("67640028"), bytes.fromhex("676e0028"))
            self.assertIsNone(windows_video.mp4_info(
                self._write(tmp, bad_sps)))


class CacheTest(unittest.TestCase):
    def test_cache_key_identity_params(self):
        plan = base.remux_plan()
        key = windows_video.cache_key(plan)
        self.assertTrue(key.startswith("v2-"))
        self.assertNotEqual(key, windows_video.cache_key(
            base.remux_plan(requestedHeight=720)))
        self.assertNotEqual(key, windows_video.cache_key(
            base.remux_plan(codecs="avc1.640028,mp4a.40.5")))
        self.assertNotEqual(key, windows_video.cache_key(
            base.remux_plan(fps=60)))

    def test_cleanup_keeps_in_use(self):
        with tempfile.TemporaryDirectory() as tmp:
            old = time.time() - 30 * 24 * 3600
            paths = []
            for index in range(12):
                path = os.path.join(tmp, "clip-%02d.mp4" % index)
                with open(path, "wb") as handle:
                    handle.write(base.MP4_BYTES)
                os.utime(path, (old + index, old + index))
                paths.append(path)
            windows_video.mark_cache_in_use(paths[0])
            windows_video.cleanup_cache(tmp)
            self.assertTrue(os.path.isfile(paths[0]))


class DownloadDirectTest(unittest.TestCase):
    def test_unknown_total_exact_chunk_416_is_eof(self):
        payload = base.MP4_BYTES + b"x" * (
            stream._RANGE_CHUNK - len(base.MP4_BYTES))

        class Response:
            def __init__(self, data, content_range):
                self._data = data
                self.status = 206
                self.headers = {"Content-Range": content_range,
                                "Content-Length": str(len(data))}
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False
            def read(self, n=-1):
                data, self._data = self._data[:n], self._data[n:]
                return data

        def opener(request, timeout=None):
            start = int(request.headers["Range"].split("=")[1]
                        .split("-")[0])
            if start >= len(payload):
                raise urllib.error.HTTPError(
                    request.full_url, 416, "range", {}, None)
            end = min(len(payload) - 1,
                      start + stream._RANGE_CHUNK - 1)
            return Response(payload[start:end + 1],
                            "bytes %d-%d/*" % (start, end))

        with tempfile.TemporaryDirectory() as tmp, patch.object(
                innertube, "googlevideo_urlopen", side_effect=opener):
            path = os.path.join(tmp, "song.m4a")
            stream._download_direct(
                {"url": GV + "/a.m4a", "http_headers": {}}, path)
            self.assertEqual(os.path.getsize(path), len(payload))

    def test_html_body_and_foreign_host_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "song.m4a")
            with self.assertRaises(innertube.InnerTubeError):
                stream._download_direct(
                    {"url": "https://evil.example/a.m4a"}, path)
            html = b"<html>error</html>" * 100

            class Response:
                status = 200
                headers = {"Content-Type": "text/html",
                           "Content-Length": str(len(html))}
                def __enter__(self):
                    return self
                def __exit__(self, *args):
                    return False
                def read(self, n=-1):
                    return html[:n] if n > 0 else html

            with patch.object(innertube, "googlevideo_urlopen",
                              return_value=Response()):
                with self.assertRaises(innertube.InnerTubeError):
                    stream._download_direct(
                        {"url": GV + "/a.m4a", "http_headers": {}}, path)
            self.assertFalse(os.path.exists(path + ".part"))

    def test_disk_full_classified(self):
        self.assertTrue(stream._is_disk_full(
            OSError(errno.ENOSPC, "full")))
        self.assertTrue(windows_video.is_disk_full(
            OSError(errno.ENOSPC, "full")))


class RecoveryLadderTest(unittest.TestCase):
    def test_720_recovery_after_alternate_failure(self):
        plans = []

        def extract(url, quality, alternate_first=False, **_kwargs):
            plans.append((quality, alternate_first))
            if quality == "720p":
                return {"success": True,
                        "preparation": "progressive-mp4",
                        "protocol": "https", "url": GV + "/720",
                        "ext": "mp4", "video_id": "abcdefghijk",
                        "format_id": "22", "player_client": "ios"}
            raise innertube.InnerTubeError(
                "blocked", "INNERTUBE_PROVIDER_BLOCKED", http_status=403)

        with patch.object(innertube, "get_windows_video_stream",
                          side_effect=extract):
            result = stream.get_windows_video_stream_url(
                base.VIDEO_URL, "1080p")
        self.assertTrue(result["success"])
        self.assertEqual(plans, [("1080p", False), ("1080p", True),
                                 ("720p", True)])
        self.assertEqual(result["recoveredFrom"],
                         "INNERTUBE_PROVIDER_BLOCKED")

    def test_remux_soft_deadline_with_fallback(self):
        plan = base.remux_plan()
        plan["fallback_muxed"] = {
            "success": True, "preparation": "progressive-mp4",
            "protocol": "https", "url": GV + "/muxed", "ext": "mp4",
            "video_id": "abcdefghijk", "validated": True,
            "expiresAt": int(time.time()) + 3600, "http_headers": {}}
        seen = {}

        def prepare(_plan, deadline=None, **_kwargs):
            seen["budget"] = deadline - time.monotonic()
            raise windows_video.WindowsVideoError(
                "slow", "FFMPEG_TIMEOUT")

        with patch.object(innertube, "get_windows_video_stream",
                          return_value=plan), patch.object(
                              windows_video, "prepare_remux",
                              side_effect=prepare):
            result = stream.get_windows_video_stream_url(base.VIDEO_URL)
        self.assertTrue(result["success"])
        self.assertEqual(result["url"], GV + "/muxed")
        self.assertLessEqual(seen["budget"], 61)
        self.assertGreater(seen["budget"], 50)


class FfmpegCancelTest(unittest.TestCase):
    def test_keyboard_interrupt_terminates_ffmpeg(self):
        events = []

        class FakeProcess:
            returncode = None
            def poll(self):
                raise KeyboardInterrupt
            def terminate(self):
                events.append("terminate")
            def kill(self):
                events.append("kill")
            def wait(self, timeout=None):
                events.append("wait")
                return 0

        with tempfile.TemporaryDirectory() as tmp, patch.object(
                windows_video.subprocess, "Popen",
                return_value=FakeProcess()):
            with self.assertRaises(windows_video.WindowsVideoError) as ctx:
                windows_video._run_ffmpeg(
                    "ffmpeg", "v.mp4", "a.m4a", "out.mp4", tmp, None, 10)
        self.assertEqual(ctx.exception.code, "CANCELLED")
        self.assertIn("terminate", events)
        self.assertIn("wait", events)


class ReviewFixesTest(unittest.TestCase):
    """Regressions for the shared/python review defects."""

    def _write(self, tmp, data, name="clip.mp4"):
        path = os.path.join(tmp, name)
        with open(path, "wb") as handle:
            handle.write(data)
        return path

    def test_esds_real_shape_inside_decoder_config(self):
        def entry(es_body):
            esds = b"\x00" * 4 + bytes([0x03, len(es_body)]) + es_body
            return bytes(28) + base._box(b"esds", esds)

        def object_type(data):
            # Entry box shape _esds_aac_object_type expects: the
            # sample entry starts with its 8-byte box header.
            boxed = base._box(b"mp4a", data)
            return windows_video._esds_aac_object_type(
                boxed, 0, len(boxed))

        specific_lc = bytes([0x05, 0x02, 0x12, 0x10])
        specific_he = bytes([0x05, 0x02, 0x2A, 0x10])
        sl = bytes([0x06, 0x01, 0x02])
        for specific, expected in ((specific_lc, 2), (specific_he, 5)):
            config_body = bytes([0x40, 0x15]) + b"\x00" * 11 + specific
            config = bytes([0x04, len(config_body)]) + config_body
            real = entry(b"\x00\x01\x00" + config + sl)
            self.assertEqual(object_type(real), expected)
        # Sibling-shaped DecoderSpecificInfo is not the real tree.
        config_body = bytes([0x40, 0x15]) + b"\x00" * 11
        config = bytes([0x04, len(config_body)]) + config_body
        sibling = entry(b"\x00\x01\x00" + config + specific_lc + sl)
        self.assertEqual(object_type(sibling), 0)
        # Long-form (0x80-padded) descriptor lengths, as some
        # muxers write them, still parse.
        config_body = bytes([0x40, 0x15]) + b"\x00" * 11 + specific_lc
        config = (bytes([0x04, 0x80, 0x80, 0x80, len(config_body)])
                  + config_body)
        es_body = b"\x00\x01\x00" + config + sl
        esds = (b"\x00" * 4
                + bytes([0x03, 0x80, 0x80, 0x80, len(es_body)])
                + es_body)
        boxed = base._box(b"mp4a", bytes(28) + base._box(b"esds", esds))
        self.assertEqual(windows_video._esds_aac_object_type(
            boxed, 0, len(boxed)), 2)
        # And the full structural gate accepts the real fixture.
        with tempfile.TemporaryDirectory() as tmp:
            info = windows_video.mp4_info(self._write(tmp, base.MP4_BYTES))
            self.assertEqual(info["audioObjectType"], 2)

    def test_side_failure_not_masked_by_cancelled(self):
        cancelled = windows_video.WindowsVideoError(
            "cancelled", "CANCELLED")
        refused = windows_video.WindowsVideoError(
            "refused", "WINDOWS_VIDEO_STREAM_UNAVAILABLE",
            http_status=403)
        for video_error, audio_error in (
                (cancelled, refused), (refused, cancelled)):
            def download(side, *_args, **_kwargs):
                raise video_error if side == "video" else audio_error

            with tempfile.TemporaryDirectory() as tmp, patch.object(
                    windows_video, "find_ffmpeg", return_value="ffmpeg"), \
                    patch.object(windows_video, "_download_side",
                                 side_effect=download):
                with self.assertRaises(
                        windows_video.WindowsVideoError) as ctx:
                    windows_video.prepare_remux(
                        base.remux_plan(), cache_directory=tmp)
            self.assertEqual(ctx.exception.http_status, 403)
            self.assertNotEqual(ctx.exception.code, "CANCELLED")

        def download_cancelled(*_args, **_kwargs):
            raise windows_video.WindowsVideoError(
                "cancelled", "CANCELLED")

        with tempfile.TemporaryDirectory() as tmp, patch.object(
                windows_video, "find_ffmpeg", return_value="ffmpeg"), \
                patch.object(windows_video, "_download_side",
                             side_effect=download_cancelled):
            with self.assertRaises(
                    windows_video.WindowsVideoError) as ctx:
                windows_video.prepare_remux(
                    base.remux_plan(), cache_directory=tmp)
        self.assertEqual(ctx.exception.code, "CANCELLED")

    def test_avc3_side_accepted_output_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write(
                tmp, base.make_mp4(video_entry=b"avc3"), "side.mp4")
            info = windows_video.side_info(path, "video")
            self.assertIsNotNone(info)
            self.assertEqual(info["codecProfile"], 100)
            # Finished clip/cache output stays avc1-only.
            self.assertIsNone(windows_video.mp4_info(path))
            self.assertFalse(windows_video._cache_matches(
                base.remux_plan(vcodec="avc3.640028",
                                codecs="avc3.640028,mp4a.40.2"), path))

    def test_mp4a_cache_token_exact(self):
        he_bytes = base.MP4_BYTES.replace(
            bytes([0x05, 0x02, 0x12, 0x10]),
            bytes([0x05, 0x02, 0x2A, 0x10]))
        self.assertNotEqual(he_bytes, base.MP4_BYTES)
        with tempfile.TemporaryDirectory() as tmp:
            he_path = self._write(tmp, he_bytes, "he.mp4")
            self.assertEqual(
                windows_video.mp4_info(he_path)["audioObjectType"], 5)
            # mp4a.40.29 must not demand AAC-LC via the mp4a.40.2
            # substring it contains.
            self.assertTrue(windows_video._cache_matches(
                base.remux_plan(codecs="avc1.640028,mp4a.40.29"),
                he_path))
            self.assertFalse(windows_video._cache_matches(
                base.remux_plan(codecs="avc1.640028,mp4a.40.2"),
                he_path))
            lc_path = self._write(tmp, base.MP4_BYTES, "lc.mp4")
            self.assertFalse(windows_video._cache_matches(
                base.remux_plan(codecs="avc1.640028,mp4a.40.29"),
                lc_path))
            self.assertTrue(windows_video._cache_matches(
                base.remux_plan(codecs="avc1.640028, mp4a.40.2"),
                lc_path))

    def _run_windows_probe(self, clients, url_status):
        def fake_player(_video_id, client_name, **_kwargs):
            return copy.deepcopy(clients.get(client_name, base.EMPTY))

        with patch.object(innertube, "_player",
                          side_effect=fake_player), \
                patch.object(innertube, "_account_player",
                             side_effect=fake_player), \
                patch.object(innertube, "_url_status",
                             side_effect=url_status), \
                patch.object(innertube._auth, "access_token",
                             return_value=""), \
                patch.object(innertube._auth, "web_session_snapshot",
                             return_value={"state": "disconnected"}):
            return innertube.get_windows_video_stream(
                base.VIDEO_URL, "1080p")

    def test_probe_status0_unvalidated_retried_not_cached(self):
        calls = []

        def url_status(url, _ua, **_kwargs):
            calls.append(url)
            # First probe: network trouble (status 0). The same
            # URL must be reprobed, not cached as refused/tried.
            return (False, 0) if len(calls) == 1 else (True, 200)

        result = self._run_windows_probe(
            {"ANDROID_VR": base.player([base.muxed(22, 720)])},
            url_status)
        self.assertTrue(result["success"])
        self.assertEqual(result["height"], 720)
        self.assertGreaterEqual(len(calls), 2)
        self.assertEqual(calls[0], calls[1])

    def test_probe_status0_does_not_block_other_candidate(self):
        def url_status(url, _ua, **_kwargs):
            return (False, 0) if "/22" in url else (True, 200)

        result = self._run_windows_probe(
            {"ANDROID_VR": base.player([base.muxed(22, 720)]),
             "IOS": base.player([base.muxed(18, 360)])},
            url_status)
        self.assertTrue(result["success"])
        self.assertEqual(result["height"], 360)

    def test_ffmpeg_file_protocol_not_vacuous(self):
        header_only = ("Supported file protocols:\nInput:\n  async\n"
                       "Output:\n  md5\n")
        self.assertFalse(windows_video._ffmpeg_component_present(
            header_only, ("file",), bare=True))
        with_file = ("Supported file protocols:\nInput:\n  file\n"
                     "Output:\n  file\n")
        self.assertTrue(windows_video._ffmpeg_component_present(
            with_file, ("file",), bare=True))
        # Description column never counts as the component name.
        self.assertFalse(windows_video._ffmpeg_component_present(
            " E matroska MP4 format\n", ("mp4",)))
        self.assertTrue(windows_video._ffmpeg_component_present(
            " E mp4 MP4 format\n", ("mp4",)))

    def test_ffmpeg_validation_deadline_not_cached(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake = base.write_fake_ffmpeg(tmp)
            windows_video._FFMPEG_VALIDATED.clear()
            self.assertIsNone(windows_video.find_ffmpeg(
                fake, deadline=time.monotonic() - 1))
            # The deadline-cut validation did not poison the cache.
            self.assertEqual(windows_video.find_ffmpeg(fake), fake)
            windows_video._FFMPEG_VALIDATED.clear()
            timeouts = []

            class Completed:
                returncode = 0
                stdout = b"ffmpeg version 7.1-test\n"

            def run(command, **kwargs):
                timeouts.append(kwargs.get("timeout"))
                return Completed()

            with patch.object(windows_video.subprocess, "run",
                              side_effect=run):
                windows_video.find_ffmpeg(
                    fake, deadline=time.monotonic() + 0.5)
            self.assertTrue(timeouts)
            self.assertTrue(all(t <= 0.5 for t in timeouts))

    def test_run_ffmpeg_base_exception_narrowed(self):
        events = []

        class FakeProcess:
            returncode = None
            def poll(self):
                raise RuntimeError("poll broke")
            def terminate(self):
                events.append("terminate")
            def kill(self):
                events.append("kill")
            def wait(self, timeout=None):
                events.append("wait")
                return 0

        with tempfile.TemporaryDirectory() as tmp, patch.object(
                windows_video.subprocess, "Popen",
                return_value=FakeProcess()):
            with self.assertRaises(RuntimeError):
                windows_video._run_ffmpeg(
                    "ffmpeg", "v.mp4", "a.m4a", "out.mp4", tmp, None, 10)
        self.assertIn("terminate", events)
        self.assertIn("wait", events)

    def test_stsz_huge_count_rejected_without_alloc(self):
        huge = 100_000_000
        data = base.MP4_BYTES.replace(
            struct.pack(">III", 1, 6000, 33),
            struct.pack(">III", 1, huge, 33))
        data = data.replace(
            b"stsz" + b"\x00" * 4 + struct.pack(">II", 1, 6000),
            b"stsz" + b"\x00" * 4 + struct.pack(">II", 1, huge))
        data = data.replace(
            struct.pack(">I", 200000),
            struct.pack(">I", huge * 33))
        self.assertNotEqual(data, base.MP4_BYTES)
        with tempfile.TemporaryDirectory() as tmp:
            self.assertIsNone(windows_video.mp4_info(
                self._write(tmp, data)))

    def test_format_rejection_int_guards(self):
        good = base.video_only(137, 1080)
        for field, value, expected in (
                ("fps", "fast", "fps"), ("fps", [60], "fps"),
                ("fps", float("nan"), "fps"), ("fps", True, "fps"),
                ("fps", "120", "fps"), ("fps", 29.97, ""),
                ("fps", "30", ""), ("bitrate", {}, "bitrate"),
                ("bitrate", "99999999", "bitrate"),
                ("bitrate", "4000000", ""), ("bitrate", None, "")):
            fmt = copy.deepcopy(good)
            fmt[field] = value
            self.assertEqual(
                innertube._format_rejection(fmt), expected,
                (field, value))

    def test_hls_host_validation(self):
        def pick(url):
            return innertube._pick_video(
                [], {"streamingData": {"hlsManifestUrl": url}}, 1080)

        self.assertIsNone(pick("https://evil.example/h.m3u8"))
        self.assertIsNone(pick(
            "http://rr1---sn-test.googlevideo.com/h.m3u8"))
        self.assertIsNone(pick(
            "https://rr1---sn-test.googlevideo.com@evil.example/h.m3u8"))
        picked = pick("https://rr1---sn-test.googlevideo.com/h.m3u8")
        self.assertEqual(picked["itag"], "hls")

    def test_auth_oauth_search_safe_paths_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            exe_dir = os.path.join(tmp, "install")
            evil = os.path.join(tmp, "evil")
            os.makedirs(exe_dir)
            os.makedirs(evil)
            env = {name: "" for name in (
                "LOMATUNES_OAUTH_CLIENT_JSON", "LOMATUNES_EXE_DIR",
                "LOMATUNES_INSTALL_DIR", "LOMATUNES_INSTDIR",
                "LOMATUNES_APP_DIR")}
            with patch.dict(os.environ, env), patch.object(
                    auth.sys, "executable",
                    os.path.join(exe_dir, "LomaTunes.exe")), \
                    patch.object(auth.sys, "argv",
                                 [os.path.join(exe_dir, "LomaTunes.exe")]), \
                    patch.object(auth.sys, "path",
                                 [evil, ".", exe_dir,
                                  os.path.join(exe_dir, "python-app")]):
                candidates = auth._oauth_client_candidates()
            self.assertIn(os.path.join(
                exe_dir, "python-app", "ytdlp", "oauth-client.json"),
                candidates)
            self.assertNotIn(os.path.join(evil, "oauth-client.json"),
                             candidates)
            self.assertNotIn(os.path.join(
                evil, "ytdlp", "oauth-client.json"), candidates)
            self.assertNotIn(os.path.join(
                os.getcwd(), "oauth-client.json"), candidates)
            here = os.path.dirname(os.path.abspath(auth.__file__))
            self.assertIn(os.path.join(here, "oauth-client.json"),
                          candidates)
            self.assertNotIn(os.path.join(
                os.path.dirname(here), "oauth-client.json"), candidates)
            # Relative override resolves against the exe folder only.
            env["LOMATUNES_OAUTH_CLIENT_JSON"] = "oauth-client.json"
            with patch.dict(os.environ, env), patch.object(
                    auth.sys, "executable",
                    os.path.join(exe_dir, "LomaTunes.exe")), \
                    patch.object(auth.sys, "argv",
                                 [os.path.join(exe_dir, "LomaTunes.exe")]):
                candidates = auth._oauth_client_candidates()
            self.assertIn(os.path.join(exe_dir, "oauth-client.json"),
                          candidates)
            self.assertNotIn(os.path.join(
                os.getcwd(), "oauth-client.json"), candidates)

    def test_main_info_and_formats_forward_expected_video_id(self):
        seen = {}

        def extract_info(url, expected_video_id=""):
            seen["info"] = expected_video_id
            return {"title": "Song", "duration": 200, "artist": "A"}

        def list_formats(url, expected_video_id=""):
            seen.setdefault("formats", []).append(expected_video_id)
            return []

        payload = ('{"url": "https://youtu.be/abcdefghijk",'
                   ' "expectedVideoId": "abcdefghijk"}')
        with patch.object(innertube, "extract_info",
                          side_effect=extract_info), \
                patch.object(innertube, "list_formats",
                             side_effect=list_formats):
            self.assertTrue(main.request("info", payload)["success"])
            self.assertTrue(
                main.request("audio_formats", payload)["success"])
            self.assertTrue(
                main.request("video_formats", payload)["success"])
        self.assertEqual(seen["info"], "abcdefghijk")
        self.assertEqual(seen["formats"],
                         ["abcdefghijk", "abcdefghijk"])


if __name__ == "__main__":
    unittest.main()
