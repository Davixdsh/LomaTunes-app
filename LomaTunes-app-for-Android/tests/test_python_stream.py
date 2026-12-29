"""Stream contracts, including the Windows-only MP4 videoclip path.

All clients/network/ffmpeg are mocked or faked: no real YouTube and
no real media. The previous version of this file tested the removed
yt-dlp extractor and no longer imported at all.
"""
import contextlib
import copy
import errno
import io
import json
import os
import pathlib
import stat
import struct
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "shared/python"))
from ytdlp import innertube, main, stream, windows_video

VIDEO_URL = "https://www.youtube.com/watch?v=abcdefghijk"
def _box(name, payload=b""):
    return struct.pack(">I4s", 8 + len(payload), name) + payload


def _track(handler, entry, chunk_offset):
    mdhd = _box(b"mdhd", b"\x00" * 4 + struct.pack(">IIII", 0, 0, 1000, 200000)
                + b"\x00" * 4)
    hdlr = _box(b"hdlr", b"\x00" * 8 + handler + b"\x00" * 12)
    # Sample entry with its codec configuration child (avcC after
    # the 78-byte visual fixed fields, esds after the 28-byte
    # audio fixed fields), as a real ffmpeg remux writes.
    if entry in (b"avc1", b"avc3"):
        sps = bytes.fromhex("67640028ace501e00898")
        pps = bytes.fromhex("68ee3cb0")
        avcc = (bytes([1, 100, 0, 40, 0xFF, 0xE1])
                + struct.pack(">H", len(sps)) + sps
                + bytes([1]) + struct.pack(">H", len(pps)) + pps)
        visual = bytearray(78)
        struct.pack_into(">HH", visual, 32, 1920, 1080)
        entry_box = _box(entry, bytes(visual) + _box(b"avcC", avcc))
    else:
        # esds, real shape: ES_Descriptor > DecoderConfigDescriptor
        # (MPEG-4 Audio 0x40, AudioStream, 13 fixed bytes) with the
        # DecoderSpecificInfo (AAC-LC 44.1k stereo) INSIDE the
        # config body at offset 13, then SLConfigDescriptor as the
        # ES sibling -- exactly as ffmpeg/YouTube write it.
        specific = bytes([0x05, 0x02, 0x12, 0x10])
        config_body = bytes([0x40, 0x15]) + b"\x00" * 11 + specific
        config = bytes([0x04, len(config_body)]) + config_body
        sl = bytes([0x06, 0x01, 0x02])
        es_body = b"\x00\x01\x00" + config + sl
        esds = b"\x00" * 4 + bytes([0x03, len(es_body)]) + es_body
        audio = bytearray(28)
        struct.pack_into(">HH", audio, 16, 2, 16)
        struct.pack_into(">I", audio, 24, 44100 << 16)
        entry_box = _box(entry, bytes(audio) + _box(b"esds", esds))
    stsd = _box(b"stsd", b"\x00" * 4 + struct.pack(">I", 1) + entry_box)
    stts = _box(b"stts", b"\x00" * 4 + struct.pack(">III", 1, 6000, 33))
    stsc = _box(b"stsc", b"\x00" * 4 + struct.pack(">IIII", 1, 1, 6000, 1))
    stsz = _box(b"stsz", b"\x00" * 4 + struct.pack(">II", 1, 6000))
    stco = _box(b"stco", b"\x00" * 4 + struct.pack(">II", 1, chunk_offset))
    stbl = _box(b"stbl", stsd + stts + stsc + stsz + stco)
    media_header = _box(b"vmhd" if handler == b"vide" else b"smhd",
                        b"\x00" * 8)
    minf = _box(b"minf", media_header + stbl)
    mdia = _box(b"mdia", mdhd + hdlr + minf)
    tkhd = _box(b"tkhd", b"\x00" * 76
                + struct.pack(">II", 1920 << 16, 1080 << 16))
    return _box(b"trak", tkhd + mdia)


def make_mp4(chunk_offset=None, video_entry=b"avc1"):
    """Structurally valid faststart avc1+mp4a MP4 (synthetic)."""
    ftyp = _box(b"ftyp", b"isom\x00\x00\x02\x00isomiso2avc1mp41")
    mvhd = _box(b"mvhd", b"\x00" * 4
                + struct.pack(">IIII", 0, 0, 1000, 200000) + b"\x00" * 80)
    if chunk_offset is None:
        probe = _box(b"moov", mvhd + _track(b"vide", video_entry, 0)
                     + _track(b"soun", b"mp4a", 0))
        chunk_offset = len(ftyp) + len(probe) + 8  # mdat payload
    moov = _box(b"moov", mvhd + _track(b"vide", video_entry, chunk_offset)
                + _track(b"soun", b"mp4a", chunk_offset))
    return ftyp + moov + _box(b"mdat", b"\x00" * 16384)


MP4_BYTES = make_mp4()


def fmt(itag, mime, url=None, **extra):
    item = {"itag": itag, "mimeType": mime,
            "url": url or ("https://rr1---sn-test.googlevideo.com/%s" % itag)}
    item.update(extra)
    return item


def muxed(itag=18, height=360, fps=30, bitrate=500_000, url=None):
    return fmt(itag, 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', url,
               height=height, width=height * 16 // 9, fps=fps,
               bitrate=bitrate)


def video_only(itag=137, height=1080, fps=30, bitrate=4_000_000, url=None,
               codec="avc1.640028", container="mp4"):
    return fmt(itag, 'video/%s; codecs="%s"' % (container, codec), url,
               height=height, width=height * 16 // 9, fps=fps,
               bitrate=bitrate)


def audio_only(itag=140, bitrate=131_000, url=None, codec="mp4a.40.2",
               container="mp4"):
    return fmt(itag, 'audio/%s; codecs="%s"' % (container, codec), url,
               bitrate=bitrate)


def player(formats=(), adaptive=(), hls=None):
    streaming = {"formats": list(formats), "adaptiveFormats": list(adaptive)}
    if hls:
        streaming["hlsManifestUrl"] = hls
    return {"playabilityStatus": {"status": "OK"},
            "videoDetails": {"title": "Song", "lengthSeconds": "200"},
            "streamingData": streaming}


EMPTY = player()


def run_windows(clients, quality="1080p", url_ok=None, token="",
                account=None, alternate=False, purpose="playback",
                web_state="disconnected"):
    """clients: {client_name: player dict}; missing clients are empty."""
    calls = []

    def fake_player(_video_id, client_name, **_kwargs):
        calls.append(client_name)
        return copy.deepcopy(clients.get(client_name, EMPTY))

    def fake_account(_video_id, client_name, **_kwargs):
        calls.append(client_name)
        return copy.deepcopy(account if account is not None else EMPTY)

    with patch.object(innertube, "_player", side_effect=fake_player), \
            patch.object(innertube, "_account_player",
                         side_effect=fake_account), \
            patch.object(innertube, "_url_status",
                         side_effect=lambda url, _ua, **_kw: (
                             (lambda ok: (ok, 200 if ok else 403))(
                                 url_ok(url, _ua))
                             if url_ok else (True, 200))), \
            patch.object(innertube._auth, "access_token",
                         return_value=token), \
            patch.object(innertube._auth, "web_session_snapshot",
                         return_value={"state": web_state}), \
            contextlib.redirect_stdout(io.StringIO()):
        try:
            return innertube.get_windows_video_stream(
                VIDEO_URL, quality, alternate_first=alternate,
                purpose=purpose), calls
        except innertube.InnerTubeError as exc:
            return exc, calls


class WindowsSelectionTest(unittest.TestCase):
    def test_muxed_progressive_beats_hls_and_lower_separate(self):
        result, calls = run_windows({
            "VISIONOS": player(hls="https://rr1---sn-test.googlevideo.com/hls.m3u8"),
            "ANDROID_VR": player([muxed(22, 720)]),
            "IOS": player(adaptive=[video_only(136, 480), audio_only()]),
        })
        self.assertEqual(calls, ["VISIONOS", "IOS_PRODUCER", "ANDROID_VR",
                                 "IOS", "ANDROID"])
        self.assertEqual(result["preparation"], "progressive-mp4")
        self.assertEqual(result["protocol"], "https")
        self.assertEqual(result["ext"], "mp4")
        self.assertEqual(result["height"], 720)
        self.assertNotIn(".m3u8", result["url"])
        # Native-client identity only: UA, no web Referer/Origin.
        self.assertEqual(set(result["http_headers"]), {"User-Agent"})
        self.assertIn("vr.oculus", result["http_headers"]["User-Agent"])

    def test_lower_height_used_and_nothing_above_cap(self):
        result, _ = run_windows(
            {"ANDROID_VR": player([muxed(18, 360), muxed(37, 1440)])},
            quality="720p")
        self.assertEqual(result["height"], 360)
        result, _ = run_windows(
            {"ANDROID_VR": player([muxed(37, 1440)],
                                  [audio_only()])},
            quality="720p")
        self.assertIsInstance(result, innertube.InnerTubeError)
        self.assertEqual(result.code, "WINDOWS_VIDEO_STREAM_UNAVAILABLE")

    def test_separate_pair_higher_height_beats_lower_muxed(self):
        result, _ = run_windows({
            "VISIONOS": player(hls="https://rr1---sn-test.googlevideo.com/hls.m3u8"),
            "ANDROID_VR": player([muxed(18, 360)],
                                 [video_only(137, 1080), audio_only(140)]),
        })
        self.assertEqual(result["preparation"], "ffmpeg-remux")
        self.assertEqual(result["format_id"], "137+140")
        self.assertEqual(result["height"], 1080)
        self.assertEqual(result["vcodec"], "avc1.640028")
        self.assertEqual(result["acodec"], "aac")
        self.assertEqual(result["title"], "Song")
        self.assertEqual(result["duration"], 200)
        self.assertIn("vr.oculus", result["video_headers"]["User-Agent"])
        self.assertIn("vr.oculus", result["audio_headers"]["User-Agent"])
        self.assertTrue(result["extraction_attempts"])

    def test_equal_height_prefers_muxed_over_separate(self):
        result, _ = run_windows({
            "ANDROID_VR": player(
                [muxed(22, 720, fps=30, bitrate=1_000_000)],
                [video_only(136, 720, fps=60, bitrate=5_000_000),
                 audio_only()]),
        }, quality="720p")
        self.assertEqual(result["preparation"], "progressive-mp4")
        self.assertEqual(result["format_id"], "22")

    def test_av1_vp9_webm_opus_only_rejected(self):
        result, _ = run_windows({
            "ANDROID_VR": player(adaptive=[
                video_only(401, 1080, codec="av01.0.08M.08"),
                video_only(248, 1080, codec="vp9", container="webm"),
                audio_only(251, codec="opus", container="webm"),
            ]),
        })
        self.assertEqual(result.code, "WINDOWS_MP4_NOT_FOUND")

    def test_audio_missing_is_specific(self):
        result, _ = run_windows({
            "ANDROID_VR": player(adaptive=[
                video_only(137, 1080),
                audio_only(251, codec="opus", container="webm"),
            ]),
        })
        self.assertEqual(result.code, "WINDOWS_AUDIO_STREAM_UNAVAILABLE")

    def test_hls_only_rejected(self):
        hls = player(hls="https://rr1---sn-test.googlevideo.com/hls.m3u8?sig=secret")
        result, _ = run_windows({name: hls for name in
                                 ("VISIONOS", "IOS_PRODUCER", "ANDROID_VR", "IOS", "ANDROID")})
        self.assertEqual(result.code, "WINDOWS_MP4_NOT_FOUND")
        self.assertNotIn("secret", str(result))

    def test_m3u8_format_url_is_never_a_candidate(self):
        result, _ = run_windows({
            "ANDROID_VR": player([muxed(
                22, 720, url="https://rr1---sn-test.googlevideo.com/clip.m3u8?sig=x")]),
        })
        self.assertEqual(result.code, "WINDOWS_MP4_NOT_FOUND")

    def test_head_refusal_falls_back_to_next_candidate(self):
        refused = "https://rr1---sn-test.googlevideo.com/refused"
        result, _ = run_windows(
            {"ANDROID_VR": player([muxed(22, 720, url=refused),
                                   muxed(18, 360)])},
            url_ok=lambda url, _ua: url != refused)
        self.assertEqual(result["height"], 360)

    def test_audio_head_refusal_falls_back_to_other_client_audio(self):
        refused = "https://rr1---sn-test.googlevideo.com/audio-refused"
        result, _ = run_windows(
            {"ANDROID_VR": player(adaptive=[
                video_only(137, 1080),
                audio_only(140, url=refused)]),
             "IOS": player(adaptive=[audio_only(141, bitrate=96_000)])},
            url_ok=lambda url, _ua: url != refused)
        self.assertEqual(result["preparation"], "ffmpeg-remux")
        self.assertEqual(result["format_id"], "137+141")
        self.assertIn("ios", result["audio_headers"]["User-Agent"].lower())

    def test_blocked_precedence_preserved_when_no_candidates(self):
        blocked = {"playabilityStatus": {
            "status": "LOGIN_REQUIRED",
            "reason": "Sign in to confirm you're not a bot"},
            "streamingData": {}}
        result, _ = run_windows({
            "VISIONOS": blocked,
            "ANDROID_VR": player(hls="https://rr1---sn-test.googlevideo.com/hls.m3u8"),
        })
        self.assertEqual(result.code, "INNERTUBE_PROVIDER_BLOCKED")
        self.assertTrue(result.attempts)

    def test_account_not_called_with_anonymous_candidate(self):
        # Account is reserve only: a viable anonymous candidate
        # means the account client never runs (it used to be
        # collected every time and merely lose the tie).
        result, calls = run_windows(
            {"ANDROID_VR": player([muxed(22, 720)])},
            token="token", account=player([muxed(22, 720)]))
        self.assertEqual(calls, ["VISIONOS", "IOS_PRODUCER",
                                 "ANDROID_VR", "IOS", "ANDROID"])
        self.assertEqual(result["player_client"], "android_vr")


    def test_exempt_rotation_producer_covers_refused_visionos(self):
        # PO-token-exempt principals first: visionos delivers a
        # 1080p pair whose URL the CDN refuses (the user's 403),
        # the producer pair from the same round is selected, and
        # the gated clients are never collected.
        refused = "https://rr1---sn-test.googlevideo.com/refused137"
        result, calls = run_windows({
            "VISIONOS": player(adaptive=[
                video_only(137, 1080, url=refused), audio_only()]),
            "IOS_PRODUCER": player(adaptive=[
                video_only(137, 1080,
                           url="https://rr1---sn-test.googlevideo.com/p137"),
                audio_only(url="https://rr1---sn-test.googlevideo.com/p140")]),
        }, url_ok=lambda url, _ua: url != refused)
        self.assertEqual(calls, ["VISIONOS", "IOS_PRODUCER"])
        self.assertEqual(result["player_client"], "ios_producer")
        self.assertEqual(result["height"], 1080)
        self.assertEqual(result["preparation"], "ffmpeg-remux")
        self.assertIn("youtubeproducer",
                      result["video_headers"]["User-Agent"])

    def test_rotation_order_exempt_first(self):
        self.assertEqual(
            innertube._rotation_clients(),
            ["VISIONOS", "IOS_PRODUCER", "ANDROID_VR", "IOS",
             "ANDROID"])
        self.assertEqual(
            innertube._rotation_clients(alternate_first=True)[:2],
            ["IOS_PRODUCER", "VISIONOS"])
        # Coherent visionos identity: context and UA are one form.
        visionos = innertube._CLIENTS["VISIONOS"]
        self.assertEqual(visionos["context"]["deviceModel"],
                         "RealityDevice17,1")
        self.assertIn("Safari", visionos["user_agent"])
        self.assertEqual(innertube._CLIENTS["IOS_PRODUCER"]["id"], "92")

    def test_deep_probe_refuses_mid_file_403(self):
        # Head opens, range past 1 MiB 403s: not a playable clip.
        mp4_head = b"\x00\x00\x00\x18ftypisom" + b"\x00" * 64
        ranges = []

        class Response:
            status = 206
            headers = {"Content-Type": "video/mp4",
                       "Content-Range": "bytes 0-65535/5000000"}

            def read(self, _n=-1):
                return mp4_head

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

        def fake_open(request, timeout=None):
            ranges.append(request.headers.get("Range"))
            if ranges[-1] and ranges[-1].startswith("bytes=1048576"):
                raise urllib.error.HTTPError(
                    request.full_url, 403, "Forbidden", {}, None)
            return Response()

        with patch.object(innertube, "googlevideo_urlopen",
                          side_effect=fake_open):
            ok, status = innertube._url_status(
                "https://rr1---sn-test.googlevideo.com/v137", "UA",
                require_mp4=True)
        self.assertFalse(ok)
        self.assertEqual(status, 403)
        self.assertEqual(ranges, ["bytes=0-65535",
                                  "bytes=1048576-1114111"])

    def test_second_pass_then_account_reserve_when_no_candidate(self):
        blocked = {"playabilityStatus": {
            "status": "LOGIN_REQUIRED",
            "reason": "Sign in to confirm you're not a bot"},
            "streamingData": {}}
        clients = {name: blocked for name in
                   ("VISIONOS", "IOS_PRODUCER", "ANDROID_VR", "IOS", "ANDROID")}
        result, calls = run_windows(
            clients, token="token", account=player([muxed(22, 720)]))
        # Anonymous pass, second anonymous pass, account last.
        self.assertEqual(calls, ["VISIONOS", "IOS_PRODUCER",
                                 "ANDROID_VR", "IOS", "ANDROID",
                                 "IOS_PRODUCER", "VISIONOS",
                                 "ANDROID_VR", "IOS", "ANDROID",
                                 "TVHTML5"])
        self.assertEqual(result["player_client"], "tvhtml5")
        self.assertEqual(result["height"], 720)

    def test_prefetch_windows_anonymous_only_second_pass(self):
        blocked = {"playabilityStatus": {
            "status": "LOGIN_REQUIRED",
            "reason": "Sign in to confirm you're not a bot"},
            "streamingData": {}}
        clients = {name: blocked for name in
                   ("VISIONOS", "IOS_PRODUCER", "ANDROID_VR", "IOS", "ANDROID")}
        result, calls = run_windows(
            clients, token="token", account=player([muxed(22, 720)]),
            purpose="prefetch", web_state="connected")
        self.assertIsInstance(result, innertube.InnerTubeError)
        self.assertEqual(result.code, "INNERTUBE_PROVIDER_BLOCKED")
        self.assertEqual(calls, ["VISIONOS", "IOS_PRODUCER",
                                 "ANDROID_VR", "IOS", "ANDROID",
                                 "IOS_PRODUCER", "VISIONOS",
                                 "ANDROID_VR", "IOS", "ANDROID"])
        self.assertNotIn("TVHTML5", calls)
        self.assertNotIn("LOGIN_REQUIRED", str(result))

    def test_expired_web_session_never_sent_for_windows_clip(self):
        blocked = {"playabilityStatus": {
            "status": "LOGIN_REQUIRED",
            "reason": "Sign in to confirm your age"},
            "streamingData": {}}
        clients = {name: blocked for name in
                   ("VISIONOS", "IOS_PRODUCER", "ANDROID_VR", "IOS", "ANDROID")}
        result, calls = run_windows(
            clients, account=player([muxed(22, 720)]),
            web_state="expired")
        self.assertIsInstance(result, innertube.InnerTubeError)
        self.assertNotIn("WEB", calls)
        self.assertNotIn("TVHTML5", calls)

    def test_refused_anonymous_url_second_pass_then_account(self):
        refused = "https://rr1---sn-test.googlevideo.com/refused"
        result, calls = run_windows(
            {"ANDROID_VR": player([muxed(22, 720, url=refused)])},
            url_ok=lambda url, _ua: url != refused,
            token="token", account=player([muxed(22, 720)]))
        self.assertEqual(result["player_client"], "tvhtml5")
        # The second anonymous pass ran before the account.
        self.assertEqual(calls[-1], "TVHTML5")
        self.assertEqual(calls.count("ANDROID_VR"), 2)


class FakeResponse:
    def __init__(self, body, status=200, headers=None):
        self._body = io.BytesIO(body)
        self.status = status
        self.headers = {"Content-Length": str(len(body))}
        if headers:
            self.headers.update(headers)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def close(self):
        pass

    def read(self, size=-1):
        return self._body.read(size)


def range_opener(body, record=None, fail_once=(), refuse_ranges=(),
                 delay=0.0):
    """Fake CDN honouring Range with 206/Content-Range slices."""
    state = {"failed": set(), "active": 0, "max_active": 0}
    lock = threading.Lock()

    def opener(request, timeout=None):
        range_header = request.headers.get("Range")
        with lock:
            state["active"] += 1
            state["max_active"] = max(state["max_active"], state["active"])
            if record is not None:
                record.append(range_header)
        try:
            if delay:
                time.sleep(delay)
            if not range_header:
                return FakeResponse(body)
            start, end = (int(part) for part in
                          range_header.removeprefix("bytes=").split("-"))
            if start in refuse_ranges:
                raise urllib.error.HTTPError(
                    request.full_url, 403, "Forbidden", {}, None)
            if start in fail_once and start not in state["failed"]:
                state["failed"].add(start)
                raise urllib.error.URLError("transient")
            end = min(end, len(body) - 1)
            return FakeResponse(
                body[start:end + 1], status=206,
                headers={"Content-Range": "bytes %d-%d/%d"
                         % (start, end, len(body))})
        finally:
            with lock:
                state["active"] -= 1

    opener.state = state
    return opener


def write_fake_ffmpeg(directory, fail=False, record=None, output=None):
    path = os.path.join(directory, "ffmpeg")
    script = (
        "#!/usr/bin/env python3\n"
        "import sys\n"
        "if '-version' in sys.argv:\n"
        "    print('ffmpeg version 7.1-test')\n"
        "    sys.exit(0)\n"
        "if '-muxers' in sys.argv:\n"
        "    print(' E mp4 MP4 format')\n"
        "    sys.exit(0)\n"
        "if '-demuxers' in sys.argv:\n"
        "    print(' D mov,mp4,m4a QuickTime')\n"
        "    sys.exit(0)\n"
        "if '-protocols' in sys.argv:\n"
        "    print('Supported file protocols:')\n"
        "    print('Input:')\n"
        "    print('  file')\n"
        "    print('Output:')\n"
        "    print('  file')\n"
        "    sys.exit(0)\n"
        + ("open(%r, 'a').write(' '.join(sys.argv[1:]) + '\\n')\n"
           % record if record else "")
        + ("sys.stderr.write('boom https://rr1---sn-test.googlevideo.com/x?sig=secret\\n')\n"
           "sys.exit(1)\n" if fail else
           "open(sys.argv[-1], 'wb').write(%r)\n"
           % (MP4_BYTES if output is None else output)))
    with open(path, "w") as handle:
        handle.write(script)
    os.chmod(path, os.stat(path).st_mode | stat.S_IEXEC)
    return path


def remux_plan(**overrides):
    plan = {
        "success": True, "preparation": "ffmpeg-remux",
        "video_url": "https://rr1---sn-test.googlevideo.com/video?sig=v",
        "audio_url": "https://rr1---sn-test.googlevideo.com/audio?sig=a",
        "video_headers": {"User-Agent": "video-ua"},
        "audio_headers": {"User-Agent": "audio-ua"},
        "title": "Song", "duration": 200, "format_id": "137+140",
        "format": "137+140", "height": 1080, "width": 1920, "fps": 30,
        "vcodec": "avc1.640028", "acodec": "aac", "abr": 131,
        "player_client": "android_vr", "video_id": "abcdefghijk",
        "extraction_attempts": [{"client": "android_vr",
                                 "outcome": "ok"}],
    }
    plan.update(overrides)
    return plan


class WindowsRemuxTest(unittest.TestCase):
    def test_remux_success_progress_and_cache_reuse(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = os.path.join(tmp, "cache")
            record = os.path.join(tmp, "ffmpeg-args")
            ffmpeg = write_fake_ffmpeg(tmp, record=record)
            seen = []

            def opener(request, timeout=None):
                seen.append((request.full_url, dict(request.headers)))
                return FakeResponse(MP4_BYTES)

            progress = []
            result = windows_video.prepare_remux(
                remux_plan(), progress=lambda d, t: progress.append((d, t)),
                cache_directory=cache, ffmpeg_path=ffmpeg, opener=opener)
            self.assertTrue(result["success"])
            self.assertEqual(result["protocol"], "local-file")
            self.assertEqual(result["preparation"], "ffmpeg-remux")
            self.assertEqual(result["ext"], "mp4")
            self.assertEqual(result["mime_type"], "video/mp4")
            self.assertEqual(result["http_headers"], {})
            self.assertTrue(result["url"].startswith("file:"))
            self.assertFalse(result["fromCache"])
            self.assertTrue(windows_video.valid_mp4(result["filePath"]))
            self.assertNotIn("sig=", result["filePath"])
            self.assertTrue(progress and progress[-1][0] == 2 * len(MP4_BYTES))
            self.assertEqual({ua for _u, h in seen
                              for ua in [h.get("User-agent")]},
                             {"video-ua", "audio-ua"})
            with open(record) as handle:
                args = handle.read()
            for expected in ("-c:v copy", "-c:a copy", "-map 0:v:0",
                             "-map 1:a:0", "+faststart", "-nostdin"):
                self.assertIn(expected, args)

            def forbidden_opener(*_a, **_k):
                raise AssertionError("cache reuse must not download")

            again = windows_video.prepare_remux(
                remux_plan(), cache_directory=cache,
                ffmpeg_path=os.path.join(tmp, "missing-ffmpeg"),
                opener=forbidden_opener)
            self.assertTrue(again["fromCache"])
            self.assertEqual(again["filePath"], result["filePath"])

    def test_ffmpeg_missing_specific_and_no_partial(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = os.path.join(tmp, "cache")
            with self.assertRaises(windows_video.WindowsVideoError) as ctx:
                windows_video.prepare_remux(
                    remux_plan(), cache_directory=cache,
                    ffmpeg_path=os.path.join(tmp, "nope", "ffmpeg"),
                    opener=lambda *_a, **_k: FakeResponse(MP4_BYTES))
            self.assertEqual(ctx.exception.code, "FFMPEG_UNAVAILABLE")
            self.assertEqual(
                [n for n in os.listdir(cache) if n.endswith(".mp4")], [])

    def test_ffmpeg_failure_cleanup_and_sanitized_stderr(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = os.path.join(tmp, "cache")
            ffmpeg = write_fake_ffmpeg(tmp, fail=True)
            with self.assertRaises(windows_video.WindowsVideoError) as ctx:
                windows_video.prepare_remux(
                    remux_plan(), cache_directory=cache, ffmpeg_path=ffmpeg,
                    opener=lambda *_a, **_k: FakeResponse(MP4_BYTES))
            self.assertEqual(ctx.exception.code, "FFMPEG_REMUX_FAILED")
            self.assertNotIn("secret", str(ctx.exception))
            self.assertNotIn("googlevideo.com", str(ctx.exception))
            self.assertEqual(
                [n for n in os.listdir(cache) if n.endswith(".mp4")], [])
            ops = os.path.join(cache, ".ops")
            self.assertEqual(os.listdir(ops) if os.path.isdir(ops) else [], [])

    def test_audio_network_refusal_is_specific(self):
        with tempfile.TemporaryDirectory() as tmp:
            ffmpeg = write_fake_ffmpeg(tmp)

            def opener(request, timeout=None):
                if "audio" in request.full_url:
                    raise urllib.error.HTTPError(
                        request.full_url, 403, "Forbidden", {}, None)
                return FakeResponse(MP4_BYTES)

            with self.assertRaises(windows_video.WindowsVideoError) as ctx:
                windows_video.prepare_remux(
                    remux_plan(), cache_directory=os.path.join(tmp, "cache"),
                    ffmpeg_path=ffmpeg, opener=opener)
            self.assertEqual(ctx.exception.code,
                             "WINDOWS_AUDIO_STREAM_UNAVAILABLE")
            self.assertNotIn("sig=", str(ctx.exception))

    def test_cancelled_before_work(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(windows_video.WindowsVideoError) as ctx:
                windows_video.prepare_remux(
                    remux_plan(), cancelled=lambda: True,
                    cache_directory=os.path.join(tmp, "cache"),
                    ffmpeg_path=write_fake_ffmpeg(tmp),
                    opener=lambda *_a, **_k: FakeResponse(MP4_BYTES))
            self.assertEqual(ctx.exception.code, "CANCELLED")

    def test_concurrent_same_clip_dedupes(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = os.path.join(tmp, "cache")
            record = os.path.join(tmp, "ffmpeg-runs")
            ffmpeg = write_fake_ffmpeg(tmp, record=record)
            entered = threading.Event()
            release = threading.Event()
            calls = []
            lock = threading.Lock()

            def opener(request, timeout=None):
                with lock:
                    calls.append(request.full_url)
                entered.set()
                release.wait(5)
                return FakeResponse(MP4_BYTES)

            results, errors = [], []

            def run():
                try:
                    results.append(windows_video.prepare_remux(
                        remux_plan(), cache_directory=cache,
                        ffmpeg_path=ffmpeg, opener=opener))
                except BaseException as exc:  # noqa: BLE001 - test report
                    errors.append(exc)

            first = threading.Thread(target=run)
            first.start()
            self.assertTrue(entered.wait(5))
            second = threading.Thread(target=run)
            second.start()
            time.sleep(0.2)
            release.set()
            first.join(10)
            second.join(10)
            self.assertEqual(errors, [])
            self.assertEqual(len(results), 2)
            self.assertEqual(results[0]["filePath"], results[1]["filePath"])
            self.assertEqual(len(calls), 2)  # one video + one audio total
            with open(record) as handle:
                self.assertEqual(len(handle.read().splitlines()), 1)

    def test_cleanup_bounds_but_protects_returned_and_fresh(self):
        with tempfile.TemporaryDirectory() as tmp:
            old = time.time() - 8 * 24 * 3600
            paths = []
            for index in range(10):
                path = os.path.join(tmp, "clip-%02d.mp4" % index)
                with open(path, "wb") as handle:
                    handle.write(MP4_BYTES)
                os.utime(path, (old + index, old + index))
                paths.append(path)
            fresh = os.path.join(tmp, "fresh.mp4")
            with open(fresh, "wb") as handle:
                handle.write(MP4_BYTES)
            windows_video.cleanup_cache(tmp, protect=paths[0])
            remaining = set(os.listdir(tmp))
            self.assertIn("clip-00.mp4", remaining)   # protected
            self.assertIn("fresh.mp4", remaining)     # in-use grace
            self.assertLess(len(remaining), 11)       # bounds applied

    def test_ffmpeg_never_opens_a_console_window(self):
        # Davi 0.6.3: the GUI host has no console, so a plain Popen
        # of ffmpeg.exe allocated a visible Command Prompt.
        kwargs = windows_video._no_window_kwargs("win32")
        self.assertEqual(kwargs["creationflags"], 0x08000000)
        self.assertEqual(windows_video._no_window_kwargs("linux"), {})
        captured = {}

        class FakeProcess:
            returncode = 0

            def poll(self):
                return 0

        def fake_popen(command, **kw):
            captured.update(kw)
            return FakeProcess()

        with tempfile.TemporaryDirectory() as tmp, \
                patch.object(sys, "platform", "win32"), \
                patch.object(windows_video.subprocess, "Popen",
                             side_effect=fake_popen):
            windows_video._run_ffmpeg(
                "ffmpeg", "v.mp4", "a.m4a", "out.mp4", tmp, None, 10)
        self.assertEqual(captured["creationflags"], 0x08000000)
        self.assertIs(captured["stdin"],
                      windows_video.subprocess.DEVNULL)
        self.assertIs(captured["stdout"],
                      windows_video.subprocess.DEVNULL)

    def test_valid_mp4_rejects_structural_defects(self):
        variants = {
            "truncated": MP4_BYTES[:len(MP4_BYTES) // 2],
            "wrong-video-codec": MP4_BYTES.replace(b"avc1", b"vp09"),
            "missing-audio-codec": MP4_BYTES.replace(b"mp4a", b"xxxx"),
            "bad-chunk-offset": make_mp4(chunk_offset=10),
            "offset-past-eof": make_mp4(chunk_offset=10 ** 9),
            "missing-avcc": MP4_BYTES.replace(b"avcC", b"xxxx"),
            "missing-esds": MP4_BYTES.replace(b"esds", b"xxxx"),
            "zero-dimensions": MP4_BYTES.replace(
                struct.pack(">II", 1920 << 16, 1080 << 16),
                struct.pack(">II", 0, 0)),
            "html": b"<html>error</html>" + b" " * 128,
            "empty": b"",
        }
        # Non-faststart: mdat before moov.
        ftyp_len = struct.unpack_from(">I", MP4_BYTES, 0)[0]
        moov_len = struct.unpack_from(">I", MP4_BYTES, ftyp_len)[0]
        variants["not-faststart"] = (
            MP4_BYTES[:ftyp_len]
            + MP4_BYTES[ftyp_len + moov_len:]
            + MP4_BYTES[ftyp_len:ftyp_len + moov_len])
        with tempfile.TemporaryDirectory() as tmp:
            good = os.path.join(tmp, "good.mp4")
            with open(good, "wb") as handle:
                handle.write(MP4_BYTES)
            self.assertTrue(windows_video.valid_mp4(good))
            for name, data in variants.items():
                path = os.path.join(tmp, name + ".mp4")
                with open(path, "wb") as handle:
                    handle.write(data)
                self.assertFalse(windows_video.valid_mp4(path), name)

    def test_invalid_remux_output_is_specific(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = os.path.join(tmp, "cache")
            ffmpeg = write_fake_ffmpeg(tmp, output=b"not an mp4" * 64)
            with self.assertRaises(windows_video.WindowsVideoError) as ctx:
                windows_video.prepare_remux(
                    remux_plan(), cache_directory=cache,
                    ffmpeg_path=ffmpeg,
                    opener=lambda *_a, **_k: FakeResponse(MP4_BYTES))
            self.assertEqual(ctx.exception.code,
                             "WINDOWS_MP4_INVALID_OUTPUT")
            self.assertEqual(
                [n for n in os.listdir(cache) if n.endswith(".mp4")], [])

    def test_invalid_cached_mp4_is_reprepared_not_reused(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = os.path.join(tmp, "cache")
            os.makedirs(cache)
            final = os.path.join(
                cache, windows_video.cache_key(remux_plan()) + ".mp4")
            with open(final, "wb") as handle:
                handle.write(b"\x00\x00\x00\x18ftypisom"
                             b"\x00\x00\x00\x08moov" + b"\x00" * 64)
            result = windows_video.prepare_remux(
                remux_plan(), cache_directory=cache,
                ffmpeg_path=write_fake_ffmpeg(tmp),
                opener=lambda *_a, **_k: FakeResponse(MP4_BYTES))
            self.assertFalse(result["fromCache"])
            self.assertTrue(windows_video.valid_mp4(result["filePath"]))

    def test_prefetch_remux_skip_code_is_specific(self):
        plan = remux_plan()
        with patch.object(innertube, "get_windows_video_stream",
                          return_value=plan):
            result = stream.get_windows_video_stream_url(
                VIDEO_URL, "720p", allow_remux=False)
        self.assertFalse(result["success"])
        self.assertEqual(result["code"],
                         "WINDOWS_MP4_PREFETCH_REMUX_SKIPPED")

    def test_cache_dir_uses_localappdata(self):
        with patch.dict(os.environ, {"LOCALAPPDATA": "C:/Users/x/AppData/Local"}):
            self.assertTrue(windows_video.cache_dir().endswith(
                os.path.join("LomaTunes", "cache", "video-remux")))


class RangeDownloadTest(unittest.TestCase):
    CHUNK = 1024 * 1024

    def body(self, size):
        pattern = bytes(range(256)) * (size // 256 + 1)
        return (MP4_BYTES + pattern)[:size]

    def download(self, opener, cancelled=None):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = os.path.join(tmp.name, "side.part.mp4")
        progress = []
        with patch.object(windows_video, "_RANGE_CHUNK", self.CHUNK):
            result = windows_video._download_side(
                "video", "https://rr1---sn-test.googlevideo.com/video?sig=x",
                {"User-Agent": "ua"}, path,
                lambda done, total: progress.append((done, total)),
                cancelled, opener)
        return result, path, progress

    def test_parallel_range_chunks_offsets_and_progress(self):
        body = self.body(5 * self.CHUNK + 12345)
        record = []
        opener = range_opener(body, record=record, delay=0.02)
        result, path, progress = self.download(opener)
        self.assertEqual(result, len(body))
        with open(path, "rb") as handle:
            self.assertEqual(handle.read(), body)
        # Probe (chunk 0) + one request per remaining chunk.
        self.assertEqual(len(record), 6)
        self.assertIn("bytes=0-%d" % (self.CHUNK - 1), record)
        self.assertGreater(opener.state["max_active"], 1)
        self.assertEqual(progress[-1], (len(body), len(body)))
        amounts = [done for done, _total in progress]
        self.assertEqual(amounts, sorted(amounts))  # monotonic
        self.assertTrue(all(done <= len(body) for done in amounts))

    def test_chunk_retried_once_on_network_error(self):
        body = self.body(3 * self.CHUNK + 10)
        record = []
        opener = range_opener(body, record=record,
                              fail_once={self.CHUNK})
        started = time.monotonic()
        result, path, _progress = self.download(opener)
        # Retry backs off instead of hammering the edge instantly.
        self.assertGreaterEqual(time.monotonic() - started, 0.35)
        self.assertEqual(result, len(body))
        with open(path, "rb") as handle:
            self.assertEqual(handle.read(), body)
        self.assertEqual(
            record.count("bytes=%d-%d" % (self.CHUNK, 2 * self.CHUNK - 1)),
            2)

    def test_range_unsupported_200_falls_back_single_stream(self):
        body = self.body(2 * self.CHUNK + 10)
        record = []

        def opener(request, timeout=None):
            record.append(request.headers.get("Range"))
            return FakeResponse(body)  # ignores Range: full 200 body

        result, path, progress = self.download(opener)
        self.assertEqual(result, len(body))
        with open(path, "rb") as handle:
            self.assertEqual(handle.read(), body)
        self.assertEqual(len(record), 1)  # the probe body itself
        self.assertEqual(progress[-1], (len(body), len(body)))

    def test_mid_parallel_200_restarts_as_single_stream(self):
        body = self.body(4 * self.CHUNK + 10)
        record = []
        honouring = range_opener(body)

        def opener(request, timeout=None):
            range_header = request.headers.get("Range")
            record.append(range_header)
            if range_header == "bytes=%d-%d" % (2 * self.CHUNK,
                                                3 * self.CHUNK - 1):
                return FakeResponse(body)  # inconsistent 200 mid-way
            return honouring(request, timeout=timeout)

        result, path, _progress = self.download(opener)
        self.assertEqual(result, len(body))
        with open(path, "rb") as handle:
            self.assertEqual(handle.read(), body)
        self.assertIn(None, record)  # plain GET restart happened

    def test_cancelled_queued_chunks_keep_fallback_precedence(self):
        # More pending chunks than workers: the first chunk error
        # cancels the still-queued futures, and exception() on a
        # cancelled future raises CancelledError -- that used to
        # escape parallel_stream and mask the real error, so the
        # _RangeFallback single-stream restart (and the
        # CANCELLED/DISK_FULL precedence over it) never happened.
        body = self.body(10 * self.CHUNK + 10)

        def opener_for(record, disk_full=False):
            honouring = range_opener(body)

            def opener(request, timeout=None):
                range_header = request.headers.get("Range")
                record.append(range_header)
                if range_header:
                    start = int(range_header.removeprefix(
                        "bytes=").split("-")[0])
                    if start == 2 * self.CHUNK:
                        return FakeResponse(body)  # 200: fallback
                    if disk_full and start == self.CHUNK:
                        raise OSError(errno.ENOSPC, "disk full")
                    if start:
                        # Keep every worker busy so later chunks
                        # are still queued when the error lands.
                        time.sleep(0.3)
                return honouring(request, timeout=timeout)

            return opener

        record = []
        result, path, _progress = self.download(opener_for(record))
        self.assertEqual(result, len(body))
        with open(path, "rb") as handle:
            self.assertEqual(handle.read(), body)
        self.assertIn(None, record)  # plain GET restart happened

        # DISK_FULL still outranks the fallback: no plain GET
        # into the same full disk.
        record = []
        with self.assertRaises(windows_video.WindowsVideoError) as ctx:
            self.download(opener_for(record, disk_full=True))
        self.assertEqual(ctx.exception.code, "DISK_FULL")
        self.assertNotIn(None, record)

    def test_ranged_refusal_falls_back_to_plain_get(self):
        body = self.body(self.CHUNK + 10)
        opener = range_opener(body, refuse_ranges={0})
        result, path, _progress = self.download(opener)
        self.assertEqual(result, len(body))
        with open(path, "rb") as handle:
            self.assertEqual(handle.read(), body)

    def test_cancel_before_and_during_parallel(self):
        body = self.body(4 * self.CHUNK)
        calls = []

        def counting_opener(request, timeout=None):
            calls.append(request)
            return range_opener(body)(request, timeout=timeout)

        with self.assertRaises(windows_video.WindowsVideoError) as ctx:
            self.download(counting_opener, cancelled=lambda: True)
        self.assertEqual(ctx.exception.code, "CANCELLED")
        self.assertEqual(calls, [])

        cancel = threading.Event()
        honouring = range_opener(body)

        class SlowResponse(FakeResponse):
            def read(self, size=-1):
                time.sleep(0.01)
                return super().read(min(size, 65536) if size > 0 else size)

        def slow_opener(request, timeout=None):
            response = honouring(request, timeout=timeout)
            if request.headers.get("Range", "").startswith(
                    "bytes=%d-" % self.CHUNK):
                cancel.set()
            slow = SlowResponse(response._body.getvalue(),
                                status=response.status,
                                headers=dict(response.headers))
            return slow

        with self.assertRaises(windows_video.WindowsVideoError) as ctx:
            self.download(slow_opener, cancelled=cancel.is_set)
        self.assertEqual(ctx.exception.code, "CANCELLED")


class HeadValidationTest(unittest.TestCase):
    def test_get_probe_405_501_range_fallback_403_refusal(self):
        # HEAD is not proof: a ranged GET decides. 405/501 to the
        # ranged GET retries one plain GET; a media body there is
        # proof, a refusal is not.
        for code in (405, 501):
            calls = []
            def opener(request, timeout=None, code=code, calls=calls):
                calls.append(request.headers.get("Range"))
                if request.headers.get("Range"):
                    raise urllib.error.HTTPError(
                        request.full_url, code, "x", {}, None)
                return FakeResponse(MP4_BYTES)
            with patch.object(innertube, "googlevideo_urlopen",
                              side_effect=opener):
                self.assertTrue(innertube._url_ok(
                    "https://rr1---sn-test.googlevideo.com/x", "ua"), code)
            self.assertEqual(len(calls), 2)
        for code in (403, 404, 410, 401):
            error = urllib.error.HTTPError(
                "https://rr1---sn-test.googlevideo.com/x", code, "x", {}, None)
            with patch.object(innertube, "googlevideo_urlopen",
                              side_effect=error):
                self.assertFalse(
                    innertube._url_ok("https://rr1---sn-test.googlevideo.com/x", "ua"),
                    code)

    def test_head_validation_capped_at_four_candidates(self):
        # Budget is 12 real HEAD requests per round; the remaining
        # candidates are tried in the next round instead of the
        # clip being declared unavailable with candidates untried.
        formats = [muxed(100 + index, 1080 - index * 10)
                   for index in range(20)]
        head_calls = []

        def refused(url, _ua):
            head_calls.append(url)
            return False

        result, _calls = run_windows(
            {"ANDROID_VR": player(formats)}, url_ok=refused)
        self.assertIsInstance(result, innertube.InnerTubeError)
        self.assertEqual(result.code, "WINDOWS_VIDEO_STREAM_UNAVAILABLE")
        self.assertEqual(len(head_calls), 20)
        self.assertEqual(len(set(head_calls)), 20)
        outcomes = [entry["outcome"] for entry in result.attempts]
        self.assertIn("probe-validation-capped", outcomes)
        capped = [entry for entry in result.attempts
                  if entry["outcome"] == "probe-validation-capped"][0]
        self.assertEqual(capped["candidates"], 20)
        self.assertEqual(capped["validated"], 12)
        self.assertEqual(result.http_status, 403)


class WindowsRoutingTest(unittest.TestCase):
    def test_stream_muxed_passthrough_and_remux_error_shape(self):
        progressive = {"success": True, "preparation": "progressive-mp4",
                       "protocol": "https", "url": "https://rr1---sn-test.googlevideo.com/v",
                       "ext": "mp4"}
        with patch.object(innertube, "get_windows_video_stream",
                          return_value=progressive):
            result = stream.get_windows_video_stream_url(VIDEO_URL)
            self.assertTrue(result["success"])
            self.assertEqual(result["url"], progressive["url"])
            self.assertEqual(result["video_id"], "abcdefghijk")
        with patch.object(innertube, "get_windows_video_stream",
                          return_value=remux_plan()), \
                patch.object(windows_video, "prepare_remux",
                             side_effect=windows_video.WindowsVideoError(
                                 "ffmpeg não encontrado", "FFMPEG_UNAVAILABLE")):
            result = stream.get_windows_video_stream_url(VIDEO_URL)
        self.assertFalse(result["success"])
        self.assertEqual(result["code"], "FFMPEG_UNAVAILABLE")
        self.assertTrue(result["extraction_attempts"])

    def test_stream_url_windows_rejects_hls_format(self):
        hls = {"success": True, "protocol": "m3u8", "ext": "mp4",
               "url": "https://rr1---sn-test.googlevideo.com/hls.m3u8",
               "vcodec": "avc1.640028", "acodec": "aac"}
        with patch.object(innertube, "get_stream_by_format",
                          return_value=hls):
            result = stream.get_stream_url(
                VIDEO_URL, "hls", "video", platform="windows")
        self.assertFalse(result["success"])
        self.assertEqual(result["code"], "WINDOWS_MP4_NOT_FOUND")

    def test_main_routes_platform_windows_only(self):
        with patch.object(main.stream_api, "get_windows_video_stream_url",
                          return_value={"success": True}) as windows, \
                patch.object(main.stream_api, "get_video_stream_url",
                             return_value={"success": True}) as android:
            main.request("video_stream", json.dumps(
                {"url": VIDEO_URL, "quality": "720p",
                 "platform": "windows", "alternateClient": True}))
            windows.assert_called_once_with(
                VIDEO_URL, "720p", alternate_client=True,
                allow_remux=True, purpose="playback",
                expected_video_id="")
            android.assert_not_called()
            main.request("video_stream", json.dumps({"url": VIDEO_URL}))
            android.assert_called_once()
            main.request("stream_url", json.dumps(
                {"url": VIDEO_URL, "type": "video",
                 "platform": "windows"}))
            # stream_url without a format also takes the Windows path
            # (via get_stream_url's platform argument).
            self.assertEqual(windows.call_count, 2)

    def test_video_file_windows_uses_mp4_path_only(self):
        remuxed = {"success": True, "preparation": "ffmpeg-remux",
                   "url": "file:///cache/clip.mp4", "ext": "mp4"}
        with patch.object(stream, "get_windows_video_stream_url",
                          return_value=remuxed) as windows, \
                patch.object(stream, "get_video_stream_url") as android:
            result = stream.get_video_file(
                VIDEO_URL, "720p", platform="windows")
        self.assertIs(result, remuxed)
        windows.assert_called_once_with(
            VIDEO_URL, "720p", cancelled=None, deadline=None,
            expected_video_id="")
        android.assert_not_called()
        with patch.object(main.stream_api, "get_video_file",
                          return_value={"success": True}) as video_file:
            main.request("video_file", json.dumps(
                {"url": VIDEO_URL, "quality": "720p",
                 "platform": "windows"}))
            video_file.assert_called_once_with(
                VIDEO_URL, "720p", None, platform="windows",
                expected_video_id="")

    def test_video_file_deadline_shared_extraction_and_download(self):
        # deadline bounds the WHOLE call: extraction spending
        # 40s of a 100s budget leaves the download the absolute
        # start+100, not a fresh 100s from download start.
        clock = {"now": 1000.0}
        seen = {}

        def fake_extract(url, quality, cancelled=None, deadline=None, expected_video_id=""):
            seen["extract_deadline"] = deadline
            clock["now"] += 40.0
            return {"success": True, "ext": "webm",
                    "url": "https://rr1---sn-test.googlevideo.com/videoplayback"}

        def fake_download(result, path, cancelled=None, deadline=None):
            seen["download_deadline"] = deadline
            with open(path, "wb") as fh:
                fh.write(b"x")
            return path

        with tempfile.TemporaryDirectory() as tmp, \
                patch.object(stream.time, "monotonic",
                             lambda: clock["now"]), \
                patch.object(stream, "get_video_stream_url",
                             side_effect=fake_extract), \
                patch.object(stream, "_download_direct",
                             side_effect=fake_download):
            result = stream.get_video_file(
                VIDEO_URL, "720p", download_dir=tmp, deadline=100)
        self.assertTrue(result["success"])
        self.assertAlmostEqual(seen["extract_deadline"], 100.0)
        self.assertAlmostEqual(seen["download_deadline"], 1100.0)

    def test_stream_url_windows_exact_avc_aac_mp4_passes(self):
        exact = {"success": True, "protocol": "https", "ext": "mp4",
                 "url": "https://rr1---sn-test.googlevideo.com/videoplayback",
                 "vcodec": "avc1.640028", "acodec": "mp4a.40.2"}
        with patch.object(innertube, "get_stream_by_format",
                          return_value=dict(exact)):
            result = stream.get_stream_url(
                VIDEO_URL, "22", "video", platform="windows")
        self.assertTrue(result["success"])
        self.assertEqual(result["preparation"], "progressive-mp4")

    def test_error_classification_unchanged_for_android(self):
        self.assertEqual(
            stream._error("Requested format is missing")["code"],
            "INNERTUBE_FORMAT_NOT_FOUND")
        self.assertEqual(stream._error("Private video")["code"],
                         "INNERTUBE_VIDEO_UNAVAILABLE")



class SelectionHardeningTest(unittest.TestCase):
    def test_portrait_1080_is_a_1080p_candidate(self):
        portrait = fmt(137, 'video/mp4; codecs="avc1.640028"',
                       height=1920, width=1080, fps=30,
                       bitrate=4_000_000)
        result, _ = run_windows(
            {"ANDROID_VR": player(adaptive=[portrait, audio_only()])},
            quality="1080p")
        self.assertEqual(result["preparation"], "ffmpeg-remux")
        self.assertEqual(result["height"], 1920)
        self.assertEqual(result["width"], 1080)

    def test_live_stream_yields_no_windows_candidate(self):
        live = player(adaptive=[video_only(137, 1080), audio_only()])
        live["videoDetails"]["isLive"] = True
        result, _ = run_windows({"ANDROID_VR": live})
        self.assertIsInstance(result, innertube.InnerTubeError)
        self.assertEqual(result.code, "WINDOWS_MP4_NOT_FOUND")
        self.assertIn("ao vivo", str(result))

    def test_live_replay_is_vod_and_yields_candidates(self):
        # isLiveContent without isLive is a finished live replay:
        # a normal VOD counterpart, not an unpreparable stream.
        replay = player(adaptive=[video_only(137, 1080), audio_only()])
        replay["videoDetails"]["isLiveContent"] = True
        result, _ = run_windows({"ANDROID_VR": replay})
        self.assertEqual(result["preparation"], "ffmpeg-remux")

    def test_exact_format_he_aac_rejected_via_codecs_field(self):
        # acodec collapses HE-AAC to "aac"; the detailed codecs
        # field is what the Windows exact-format guard keys on.
        exact = {"success": True, "protocol": "https", "ext": "mp4",
                 "url": "https://rr1---sn-test.googlevideo.com/videoplayback",
                 "vcodec": "avc1.640028", "acodec": "aac",
                 "codecs": "avc1.640028,mp4a.40.5"}
        with patch.object(innertube, "get_stream_by_format",
                          return_value=dict(exact)):
            result = stream.get_stream_url(
                VIDEO_URL, "22", "video", platform="windows")
        self.assertFalse(result["success"])
        self.assertEqual(result["code"], "WINDOWS_MP4_NOT_FOUND")

    def test_default_audio_track_and_aac_lc_preferred(self):
        dubbed = audio_only(140, bitrate=256_000)
        dubbed["audioTrack"] = {"audioIsDefault": False}
        default = audio_only(141, bitrate=96_000)
        default["audioTrack"] = {"audioIsDefault": True}
        result, _ = run_windows({"ANDROID_VR": player(adaptive=[
            video_only(137, 1080), dubbed, default])})
        self.assertEqual(result["format_id"], "137+141")
        he_aac = audio_only(140, bitrate=256_000, codec="mp4a.40.5")
        lc_aac = audio_only(141, bitrate=96_000, codec="mp4a.40.2")
        result, _ = run_windows({"ANDROID_VR": player(adaptive=[
            video_only(137, 1080), he_aac, lc_aac])})
        self.assertEqual(result["format_id"], "137+141")

    def test_alternate_audio_excludes_refused_format(self):
        # MEGAVERSE: AAC 140 passed the probe, then the engine took
        # a googlevideo 403. Recovery must pick a different format
        # (opus 251), not 140 again from a sibling client.
        formats = [audio_only(140),
                   audio_only(251, bitrate=160_000, codec="opus",
                              container="webm")]
        self.assertEqual(
            innertube._pick_audio(formats, "high")["itag"], 140)
        self.assertEqual(
            innertube._pick_audio(
                formats, "high", exclude_format_id="140")["itag"], 251)
        # No alternative: the refused format is still returned
        # rather than leaving the track formatless.
        self.assertEqual(
            innertube._pick_audio(
                formats[:1], "high", exclude_format_id="140")["itag"], 140)

    def test_high10_avc_rejected_avc3_accepted(self):
        result, _ = run_windows({"ANDROID_VR": player(adaptive=[
            video_only(137, 1080, codec="avc1.6e0032"), audio_only()])})
        self.assertIsInstance(result, innertube.InnerTubeError)
        result, _ = run_windows({"ANDROID_VR": player(adaptive=[
            video_only(137, 1080, codec="avc3.640028"), audio_only()])})
        self.assertEqual(result["preparation"], "ffmpeg-remux")

    def test_head_answers_deduped_by_url(self):
        refused = "https://rr1---sn-test.googlevideo.com/video-refused"
        head_calls = []

        def url_ok(url, _ua):
            head_calls.append(url)
            return url != refused

        result, _ = run_windows(
            {"ANDROID_VR": player(adaptive=[
                video_only(137, 1080, url=refused),
                audio_only(140), audio_only(141, bitrate=96_000)]),
             "IOS": player(adaptive=[audio_only(142, bitrate=64_000)])},
            url_ok=url_ok)
        self.assertIsInstance(result, innertube.InnerTubeError)
        # One video URL paired with several audios: HEADed once.
        self.assertEqual(head_calls.count(refused), 1)

    def test_remux_plan_carries_fallback_muxed(self):
        result, _ = run_windows({"ANDROID_VR": player(
            [muxed(22, 720)],
            [video_only(137, 1080), audio_only(140)])})
        self.assertEqual(result["preparation"], "ffmpeg-remux")
        fallback = result["fallback_muxed"]
        self.assertEqual(fallback["preparation"], "progressive-mp4")
        self.assertEqual(fallback["height"], 720)
        self.assertNotIn("video_url", fallback)

    def test_fallback_muxed_used_when_remux_fails(self):
        plan = remux_plan()
        plan["fallback_muxed"] = {
            "success": True, "preparation": "progressive-mp4",
            "protocol": "https", "url": "https://rr1---sn-test.googlevideo.com/muxed",
            "ext": "mp4", "height": 720, "format_id": "22"}
        with patch.object(innertube, "get_windows_video_stream",
                          return_value=plan), \
                patch.object(windows_video, "prepare_remux",
                             side_effect=windows_video.WindowsVideoError(
                                 "ffmpeg não encontrado",
                                 "FFMPEG_UNAVAILABLE")):
            result = stream.get_windows_video_stream_url(VIDEO_URL)
        self.assertTrue(result["success"])
        self.assertEqual(result["preparation"], "progressive-mp4")
        self.assertEqual(result["recoveredFrom"], "FFMPEG_UNAVAILABLE")


class CacheAndDiscoveryTest(unittest.TestCase):
    def test_cache_matches_duration_and_dimensions(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "clip.mp4")
            with open(path, "wb") as handle:
                handle.write(MP4_BYTES)
            self.assertTrue(windows_video._cache_matches(
                remux_plan(), path))
            self.assertFalse(windows_video._cache_matches(
                remux_plan(duration=999), path))
            self.assertFalse(windows_video._cache_matches(
                remux_plan(width=1280, height=720), path))
            info = windows_video.mp4_info(path)
            self.assertEqual(info["width"], 1920)
            self.assertAlmostEqual(info["duration"], 200.0)

    def test_ffmpeg_discovery_validates_binary(self):
        with tempfile.TemporaryDirectory() as tmp:
            text = os.path.join(tmp, "ffmpeg")
            with open(text, "w") as handle:
                handle.write("not a binary")
            os.chmod(text, 0o755)
            self.assertIsNone(windows_video.find_ffmpeg(text))
            self.assertIsNone(windows_video.find_ffmpeg(tmp))
            fake = write_fake_ffmpeg(tmp)
            self.assertEqual(windows_video.find_ffmpeg(fake), fake)

    def test_dedupe_follower_gets_cloned_leader_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = os.path.join(tmp, "cache")
            ffmpeg = write_fake_ffmpeg(tmp, fail=True)
            entered = threading.Event()
            release = threading.Event()

            def opener(request, timeout=None):
                entered.set()
                release.wait(5)
                return FakeResponse(MP4_BYTES)

            errors = []

            def run():
                try:
                    windows_video.prepare_remux(
                        remux_plan(), cache_directory=cache,
                        ffmpeg_path=ffmpeg, opener=opener)
                except BaseException as exc:  # noqa: BLE001
                    errors.append(exc)

            first = threading.Thread(target=run)
            first.start()
            self.assertTrue(entered.wait(5))
            second = threading.Thread(target=run)
            second.start()
            time.sleep(0.2)
            release.set()
            first.join(10)
            second.join(10)
            self.assertEqual(len(errors), 2)
            self.assertIsNot(errors[0], errors[1])
            self.assertEqual({e.code for e in errors},
                             {"FFMPEG_REMUX_FAILED"})

    def test_download_side_size_cap(self):
        body = MP4_BYTES + b"x" * (2 * 1024 * 1024)
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "side.part.mp4")
            with self.assertRaises(windows_video.WindowsVideoError):
                windows_video._download_side(
                    "video", "https://rr1---sn-test.googlevideo.com/video",
                    {"User-Agent": "ua"}, path,
                    lambda done, total: None, None,
                    range_opener(body), max_bytes=1024 * 1024)

    def test_ffmpeg_sync_flags_and_loglevel(self):
        captured = {}

        class FakeProcess:
            returncode = 0

            def poll(self):
                return 0

        def fake_popen(command, **kw):
            captured["command"] = command
            return FakeProcess()

        with tempfile.TemporaryDirectory() as tmp, \
                patch.object(windows_video.subprocess, "Popen",
                             side_effect=fake_popen):
            windows_video._run_ffmpeg(
                "ffmpeg", "v.mp4", "a.m4a", "out.mp4", tmp, None, 10)
        command = captured["command"]
        for expected in ("-loglevel", "error", "+genpts",
                         "-avoid_negative_ts", "make_zero",
                         "-max_muxing_queue_size"):
            self.assertIn(expected, command)


class HeadStatusTest(unittest.TestCase):
    def test_head_429_and_5xx_are_refusals(self):
        for code in (429, 500, 502, 503):
            error = urllib.error.HTTPError(
                "https://rr1---sn-test.googlevideo.com/x", code, "x", {}, None)
            with patch.object(innertube, "googlevideo_urlopen",
                              side_effect=error):
                ok, status = innertube._url_status(
                    "https://rr1---sn-test.googlevideo.com/x", "ua")
                self.assertFalse(ok, code)
                self.assertEqual(status, code)

if __name__ == "__main__":
    unittest.main()
