"""Offline download jobs: per-song percent, cancel deletes the
partial, a file reused from another profile is never deleted, cover
gap-fill and the orphan-sweep listing."""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "shared", "python"))
from ytdlp import download as download_api  # noqa: E402
from ytdlp import stream as stream_api  # noqa: E402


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
            path = os.path.join(target, "abc123.m4a")
            with open(path, "wb") as handle:
                handle.write(b"x" * 100)
            return {"success": True, "filePath": path, "ext": "m4a", "fileSize": 100}
        stream_api.get_audio_file = fake
        result = download_api.download_offline_track(
            "https://www.youtube.com/watch?v=abc123", None, self.offline, "job-1")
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
                handle.write(b"x")
            download_api.offline_download_cancel("job-3")
            return {"success": True, "filePath": path, "ext": "m4a", "fileSize": 1}
        stream_api.get_audio_file = fake_new
        result = download_api.download_offline_track(
            "https://www.youtube.com/watch?v=abc123", None, self.offline, "job-3")
        self.assertTrue(result["cancelled"])
        self.assertFalse(os.path.exists(path))

        # Same song already on disk for another profile: cancel must
        # not delete the shared physical file.
        with open(path, "wb") as handle:
            handle.write(b"x")

        def fake_reused(url, quality, target, cleanup=False, progress=None, cancelled=None):
            download_api.offline_download_cancel("job-4")
            return {"success": True, "filePath": path, "ext": "m4a",
                    "fileSize": 1, "fromCache": True}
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
            handle.write(b"x")
        # Existing cover file is reused without a request.
        cover = os.path.join(self.offline, "abc123.jpg")
        with open(cover, "wb") as handle:
            handle.write(b"jpg")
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


if __name__ == "__main__":
    unittest.main()
