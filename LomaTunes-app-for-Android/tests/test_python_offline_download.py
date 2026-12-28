"""Offline download jobs: per-song percent, cancel deletes the
partial, a file reused from another profile is never deleted, cover
gap-fill and the orphan-sweep listing."""
import os
import struct
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "shared", "python"))
from ytdlp import download as download_api  # noqa: E402
from ytdlp import stream as stream_api  # noqa: E402


def _box(name, payload=b""):
    return struct.pack(">I4s", 8 + len(payload), name) + payload


def valid_m4a(size=1024, duration=200):
    # Structurally real MP4 audio: boxes tile the file, mvhd
    # carries the duration, mdat holds the samples.
    ftyp = _box(b"ftyp", b"M4A \x00\x00\x02\x00M4A mp42")
    mvhd = _box(b"mvhd", b"\x00" * 4
                + struct.pack(">IIII", 0, 0, 1000, duration * 1000)
                + b"\x00" * 80)
    moov = _box(b"moov", mvhd)
    head = ftyp + moov
    mdat_payload = max(16, size - len(head) - 8)
    return head + _box(b"mdat", b"x" * mdat_payload)


def valid_jpg():
    # >= 50 KiB: a smaller saved cover is refetched large by
    # design, so the reuse path needs a full-size cover fixture.
    return b"\xff\xd8\xff\xe0" + b"j" * (51 * 1024) + b"\xff\xd9"


class OfflineDownloadTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.offline = os.path.join(self.tmp, "offline")
        os.makedirs(self.offline)
        self.original = stream_api.get_audio_file

    def tearDown(self):
        stream_api.get_audio_file = self.original

    def test_progress_percent_and_completion(self):
        def fake(url, quality, target, cleanup=False, progress=None, cancelled=None):
            progress(25, 100)
            status = download_api.offline_download_status("job-1")
            self.assertEqual(status["percent"], 25)
            progress(100, 100)
            path = os.path.join(target, "abc123XYZ_1.m4a")
            with open(path, "wb") as handle:
                handle.write(valid_m4a())
            return {"success": True, "filePath": path, "ext": "m4a", "fileSize": 1024}
        stream_api.get_audio_file = fake
        with open(os.path.join(self.offline, "abc123XYZ_1.jpg"), "wb") as handle:
            handle.write(valid_jpg())
        result = download_api.download_offline_track(
            "https://www.youtube.com/watch?v=abc123XYZ_1",
            "https://i.ytimg.com/vi/abc123XYZ_1/hqdefault.jpg",
            self.offline, "job-1")
        self.assertTrue(result["success"])
        status = download_api.offline_download_status("job-1")
        self.assertEqual(status["percent"], 100)
        self.assertEqual(status["status"], "completed")

    def test_cancel_mid_download_reports_cancelled(self):
        def fake(url, quality, target, cleanup=False, progress=None, cancelled=None):
            progress(40, 100)
            download_api.offline_download_cancel("job-2")
            self.assertTrue(cancelled())
            return {"success": False, "code": "CANCELLED", "cancelled": True,
                    "error": "Download cancelado."}
        stream_api.get_audio_file = fake
        result = download_api.download_offline_track(
            "https://www.youtube.com/watch?v=abc123", None, self.offline, "job-2")
        self.assertTrue(result["cancelled"])
        self.assertEqual(download_api.offline_download_status("job-2")["status"],
                         "cancelled")

    def test_cancel_after_rename_deletes_new_file_but_keeps_reused(self):
        path = os.path.join(self.offline, "abc123.m4a")

        def fake_new(url, quality, target, cleanup=False, progress=None, cancelled=None):
            with open(path, "wb") as handle:
                handle.write(valid_m4a())
            download_api.offline_download_cancel("job-3")
            return {"success": True, "filePath": path, "ext": "m4a", "fileSize": 1024}
        stream_api.get_audio_file = fake_new
        result = download_api.download_offline_track(
            "https://www.youtube.com/watch?v=abc123", None, self.offline, "job-3")
        self.assertTrue(result["cancelled"])
        self.assertFalse(os.path.exists(path))

        # Same song already on disk for another profile: cancel must
        # not delete the shared physical file.
        with open(path, "wb") as handle:
            handle.write(valid_m4a())

        def fake_reused(url, quality, target, cleanup=False, progress=None, cancelled=None):
            download_api.offline_download_cancel("job-4")
            return {"success": True, "filePath": path, "ext": "m4a",
                    "fileSize": 1024, "fromCache": True}
        stream_api.get_audio_file = fake_reused
        result = download_api.download_offline_track(
            "https://www.youtube.com/watch?v=abc123", None, self.offline, "job-4")
        self.assertTrue(result["cancelled"])
        self.assertTrue(os.path.exists(path))

    def test_direct_download_cancel_removes_part(self):
        # _download_direct with a cancelled callback raises and the
        # .part file never survives.
        import urllib.request
        path = os.path.join(self.offline, "abc123.m4a")
        with self.assertRaises(Exception):
            stream_api._download_direct(
                {"url": "https://invalid.example/x.m4a"}, path,
                cancelled=lambda: True)
        self.assertFalse(os.path.exists(path + ".part"))
        self.assertFalse(os.path.exists(path))

    def test_artwork_gap_fill_and_directory_guard(self):
        audio = os.path.join(self.offline, "abc123.m4a")
        with open(audio, "wb") as handle:
            handle.write(valid_m4a())
        # Existing cover file is reused without a request.
        cover = os.path.join(self.offline, "abc123.jpg")
        with open(cover, "wb") as handle:
            handle.write(valid_jpg())
        result = download_api.download_offline_artwork(audio, "https://example.com/c.jpg")
        self.assertTrue(result["success"])
        self.assertEqual(result["artworkPath"], cover)
        # Outside the offline library: refused.
        outside = os.path.join(self.tmp, "abc123.m4a")
        result = download_api.download_offline_artwork(outside, "https://example.com/c.jpg")
        self.assertFalse(result["success"])

    def test_list_offline_files_excludes_partials(self):
        for name in ("a.m4a", "a.jpg", "b.m4a.part", "notes.txt"):
            with open(os.path.join(self.offline, name), "wb") as handle:
                handle.write(b"x")
        result = download_api.list_offline_files(self.offline, min_age_seconds=0)
        names = sorted(os.path.basename(p) for p in result["files"])
        self.assertEqual(names, ["a.jpg", "a.m4a"])

    def test_cover_saved_even_when_audio_fails(self):
        # The reported failure shape: lyrics saved, audio+cover lost.
        # The cover now downloads independently first and survives for
        # the retry even when the audio extraction fails.
        import urllib.request
        original_open = urllib.request.urlopen

        class Response:
            headers = {"Content-Type": "image/jpeg"}
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def read(self, _n=-1): return valid_jpg()
        urllib.request.urlopen = lambda request, timeout=20: Response()
        try:
            stream_api.get_audio_file = lambda *a, **k: {
                "success": False, "code": "INNERTUBE_PROVIDER_BLOCKED",
                "error": "extração recusada"}
            result = download_api.download_offline_track(
                "https://www.youtube.com/watch?v=abc123",
                "https://i.ytimg.com/vi/abc123/hqdefault.jpg",
                self.offline, "job-cover-first")
        finally:
            urllib.request.urlopen = original_open
        self.assertFalse(result["success"])
        self.assertTrue(result["artworkPath"])
        self.assertTrue(os.path.isfile(result["artworkPath"]))

    def test_cover_failure_is_warning_not_fake_complete(self):
        import urllib.error
        import urllib.request
        original_open = urllib.request.urlopen

        def refuse(request, timeout=20):
            raise urllib.error.HTTPError(request.full_url, 404, "no", {}, None)
        urllib.request.urlopen = refuse
        try:
            def fake(url, quality, target, cleanup=False, progress=None, cancelled=None):
                path = os.path.join(target, "abc123.m4a")
                with open(path, "wb") as handle:
                    handle.write(valid_m4a())
                return {"success": True, "filePath": path, "ext": "m4a",
                        "fileSize": 1024}
            stream_api.get_audio_file = fake
            result = download_api.download_offline_track(
                "https://www.youtube.com/watch?v=abc123",
                "https://i.ytimg.com/vi/abc123/hqdefault.jpg",
                self.offline, "job-cover-warn")
        finally:
            urllib.request.urlopen = original_open
        self.assertTrue(result["success"])
        self.assertFalse(result["complete"])
        self.assertIsNone(result["artworkPath"])
        self.assertEqual(result["artworkError"]["code"],
                         "OFFLINE_ARTWORK_NETWORK")
        self.assertEqual(
            download_api.offline_download_status("job-cover-warn")["status"],
            "completed_with_warning")

    def test_invalid_artwork_signature_rejected(self):
        import urllib.request
        original_open = urllib.request.urlopen

        class Response:
            headers = {"Content-Type": "image/jpeg"}
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def read(self, _n=-1): return b"<html>not an image</html>"
        urllib.request.urlopen = lambda request, timeout=20: Response()
        try:
            audio = os.path.join(self.offline, "abc123.m4a")
            with open(audio, "wb") as handle:
                handle.write(valid_m4a())
            result = download_api.download_offline_artwork(
                audio, "https://example.com/c.jpg")
        finally:
            urllib.request.urlopen = original_open
        self.assertFalse(result["success"])
        self.assertEqual(result["code"], "OFFLINE_ARTWORK_INVALID")
        self.assertFalse(os.path.exists(os.path.join(self.offline, "abc123.jpg")))


class AudioFileDownloadTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.offline = os.path.join(self.tmp, "offline")
        os.makedirs(self.offline)
        self.original_stream = stream_api.get_audio_stream_url
        self.original_download = stream_api._download_direct

    def tearDown(self):
        stream_api.get_audio_stream_url = self.original_stream
        stream_api._download_direct = self.original_download

    def test_range_download_validates_total_and_renames(self):
        import urllib.request
        payload = valid_m4a(3000)
        seen_ranges = []

        class Response:
            def __init__(self, data, content_range):
                self._data = data
                self.status = 206
                self.headers = {"Content-Range": content_range,
                                "Content-Length": str(len(data))}
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def read(self, n=-1):
                data, self._data = self._data[:n], self._data[n:]
                return data

        def fake_open(request, timeout=30):
            range_header = request.headers.get("Range") or request.headers.get("range")
            seen_ranges.append(range_header)
            start = int(range_header.split("=")[1].split("-")[0])
            # Serve in two chunks regardless of the requested size by
            # clamping the first answer, like a real CDN may.
            end = min(len(payload) - 1, start + 1499)
            return Response(payload[start:end + 1],
                            f"bytes {start}-{end}/{len(payload)}")
        original_open = stream_api.innertube.googlevideo_urlopen
        stream_api.innertube.googlevideo_urlopen = fake_open
        try:
            path = os.path.join(self.offline, "abc123.m4a")
            percents = []
            stream_api._download_direct(
                {"url": "https://rr1---sn-test.googlevideo.com/a.m4a", "filesize": len(payload),
                 "http_headers": {"User-Agent": "test"}},
                path, progress=lambda d, t: percents.append((d, t)))
        finally:
            stream_api.innertube.googlevideo_urlopen = original_open
        self.assertTrue(stream_api.valid_audio_file(path))
        self.assertEqual(os.path.getsize(path), len(payload))
        self.assertEqual(percents[-1], (len(payload), len(payload)))
        self.assertGreaterEqual(len(seen_ranges), 2)

    def test_truncated_cached_file_is_redownloaded(self):
        cached = os.path.join(self.offline, "abc123XYZ_1.m4a")
        with open(cached, "wb") as handle:
            handle.write(b"tiny")
        stream_api.get_audio_stream_url = lambda url, quality, alternate_client=False, **_kwargs: {
            "success": True, "url": "https://rr1---sn-test.googlevideo.com/a.m4a", "ext": "m4a"}

        def fake_download(stream, path, progress=None, cancelled=None, **_kwargs):
            with open(path, "wb") as handle:
                handle.write(valid_m4a())
            return path
        stream_api._download_direct = fake_download
        result = stream_api.get_audio_file(
            "https://www.youtube.com/watch?v=abc123XYZ_1", "high",
            self.offline, cleanup=False)
        self.assertTrue(result["success"])
        self.assertFalse(result["fromCache"])
        self.assertTrue(stream_api.valid_audio_file(cached))

    def test_cdn_failure_retries_fresh_alternate_extraction(self):
        attempts = []

        def fake_stream(url, quality, alternate_client=False, **_kwargs):
            attempts.append(alternate_client)
            return {"success": True, "url": "https://rr1---sn-test.googlevideo.com/a.m4a",
                    "ext": "m4a"}
        stream_api.get_audio_stream_url = fake_stream
        calls = {"n": 0}

        def fake_download(stream, path, progress=None, cancelled=None, **_kwargs):
            calls["n"] += 1
            if calls["n"] == 1:
                raise stream_api.innertube.InnerTubeError(
                    "CDN recusou o download do áudio (HTTP 403)",
                    "INNERTUBE_PROVIDER_BLOCKED")
            with open(path, "wb") as handle:
                handle.write(valid_m4a())
            return path
        stream_api._download_direct = fake_download
        result = stream_api.get_audio_file(
            "https://www.youtube.com/watch?v=abc123", "high",
            self.offline, cleanup=False)
        self.assertTrue(result["success"])
        self.assertEqual(attempts, [False, True])
        self.assertEqual(result["downloadAttempts"], 2)

    def test_range_chunks_download_in_parallel(self):
        # 4 MiB+ payload, every chunk artificially delayed 0.25s:
        # sequential would take >1.25s, parallel must beat it clearly
        # and actually overlap connections.
        import threading
        import time
        import urllib.request
        payload = valid_m4a(4 * 1024 * 1024 + 12345)
        active = {"now": 0, "peak": 0}
        lock = threading.Lock()

        class Response:
            def __init__(self, data, content_range):
                self._data = data
                self.status = 206
                self.headers = {"Content-Range": content_range}
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def read(self, n=-1):
                data, self._data = self._data[:n], self._data[n:]
                return data

        def fake_open(request, timeout=20):
            with lock:
                active["now"] += 1
                active["peak"] = max(active["peak"], active["now"])
            try:
                time.sleep(0.25)
                range_header = (request.headers.get("Range")
                                or request.headers.get("range"))
                start_s, end_s = range_header.split("=")[1].split("-")
                start, end = int(start_s), min(int(end_s), len(payload) - 1)
                return Response(payload[start:end + 1],
                                f"bytes {start}-{end}/{len(payload)}")
            finally:
                with lock:
                    active["now"] -= 1
        original_open = stream_api.innertube.googlevideo_urlopen
        stream_api.innertube.googlevideo_urlopen = fake_open
        try:
            path = os.path.join(self.offline, "parallel.m4a")
            started = time.monotonic()
            stream_api._download_direct(
                {"url": "https://rr1---sn-test.googlevideo.com/a.m4a",
                 "filesize": len(payload),
                 "http_headers": {"User-Agent": "test"}}, path)
            elapsed = time.monotonic() - started
        finally:
            stream_api.innertube.googlevideo_urlopen = original_open
        self.assertTrue(stream_api.valid_audio_file(path))
        self.assertEqual(os.path.getsize(path), len(payload))
        self.assertGreaterEqual(active["peak"], 3)
        self.assertLess(elapsed, 1.0)



class AudioValidationTest(unittest.TestCase):
    def test_truncated_and_wrong_duration_rejected(self):
        import tempfile as _tempfile
        with _tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "song.m4a")
            with open(path, "wb") as handle:
                handle.write(valid_m4a(4096))
            self.assertTrue(stream_api.valid_audio_file(
                path, expected_duration=200))
            self.assertFalse(stream_api.valid_audio_file(
                path, expected_duration=999))
            with open(path, "wb") as handle:
                handle.write(valid_m4a(4096)[:2048])
            # moov survived, mdat declares past EOF: truncated.
            self.assertFalse(stream_api.valid_audio_file(path))

    def test_download_size_cap_and_429_backoff(self):
        import time
        import urllib.error
        import urllib.request
        payload = valid_m4a(3000)
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "song.m4a")
            with self.assertRaises(Exception):
                stream_api._download_direct(
                    {"url": "https://rr1---sn-test.googlevideo.com/a.m4a",
                     "filesize": len(payload)}, path, max_bytes=1024)
            attempts = {"n": 0}

            class Response:
                status = 206
                headers = {"Content-Range": "bytes 0-%d/%d"
                           % (len(payload) - 1, len(payload))}

                def __enter__(self):
                    return self

                def __exit__(self, *args):
                    return False

                def read(self, n=-1):
                    return payload[:n] if n > 0 else payload

            def flaky(request, timeout=20):
                attempts["n"] += 1
                if attempts["n"] == 1:
                    raise urllib.error.HTTPError(
                        request.full_url, 429, "slow down",
                        {"Retry-After": "0"}, None)
                return Response()

            original = stream_api.innertube.googlevideo_urlopen
            stream_api.innertube.googlevideo_urlopen = flaky
            try:
                started = time.monotonic()
                stream_api._download_direct(
                    {"url": "https://rr1---sn-test.googlevideo.com/a.m4a",
                     "filesize": len(payload)}, path)
                elapsed = time.monotonic() - started
            finally:
                stream_api.innertube.googlevideo_urlopen = original
            self.assertEqual(attempts["n"], 2)
            self.assertGreaterEqual(elapsed, 0.35)
            self.assertTrue(stream_api.valid_audio_file(path))

if __name__ == "__main__":
    unittest.main()
