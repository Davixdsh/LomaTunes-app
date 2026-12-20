"""Offline stream contracts; media is never downloaded in these tests."""
import importlib.util
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.modules.setdefault('yt_dlp', types.SimpleNamespace())
spec = importlib.util.spec_from_file_location('stream_under_test', ROOT / 'shared/python/ytdlp/stream.py')
stream = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stream)


class StreamContracts(unittest.TestCase):
    def extract(self, info, media='video'):
        calls = []

        class YDL:
            def __init__(self, opts):
                calls.append(opts)

            def __enter__(self):
                return self

            def __exit__(self, *args):
                pass

            def extract_info(self, _url, download=False):
                if download:
                    raise AssertionError('streaming must not download')
                return info

        with patch.object(stream.yt_dlp, 'YoutubeDL', YDL, create=True):
            result = stream.get_stream_url('https://youtube.com/watch?v=abcdefghijk', media_type=media)
        return result, calls

    def test_hls_with_mp4_container_reports_manifest_type(self):
        result, calls = self.extract({'url': 'https://media.test/hls', 'ext': 'mp4', 'protocol': 'm3u8_native', 'height': 1080, 'acodec': 'mp4a.40.2', 'vcodec': 'avc1'})
        self.assertTrue(result['success'])
        self.assertEqual(result['playback_ext'], 'm3u8')
        self.assertTrue(calls[0]['skip_download'])
        self.assertEqual(len(calls), 1)
        self.assertIn('protocol^=m3u8', calls[0]['format'])

    def test_available_lower_resolution_can_be_streamed(self):
        result, calls = self.extract({'url': 'https://media.test/file', 'ext': 'mp4', 'height': 360, 'acodec': 'mp4a.40.2', 'vcodec': 'avc1'})
        self.assertTrue(result['success'])
        selectors = calls[0]['format'].split('/')
        self.assertTrue(any('height>=720' not in value for value in selectors))
        self.assertTrue(all('height<=1080' in value for value in selectors))

    def test_video_only_or_audio_only_is_not_a_playable_clip(self):
        for audio, video in [('none', 'avc1'), ('aac', 'none')]:
            result, _ = self.extract({'url': 'https://media.test/file', 'ext': 'mp4', 'acodec': audio, 'vcodec': video})
            self.assertFalse(result['success'])

    def test_audio_hls_and_progressive_preserve_source_type(self):
        hls, _ = self.extract({'url': 'https://media.test/file.m3u8?q=secret', 'ext': 'm4a', 'protocol': 'm3u8_native'}, 'audio')
        direct, _ = self.extract({'url': 'https://media.test/file', 'ext': 'm4a', 'protocol': 'https'}, 'audio')
        self.assertEqual(hls['playback_ext'], 'm3u8')
        self.assertEqual(direct['playback_ext'], 'm4a')

    def test_audio_can_fall_back_to_a_muxed_source_but_never_video_only(self):
        result, calls = self.extract({'url': 'https://media.test/file', 'ext': 'mp4', 'acodec': 'aac', 'vcodec': 'avc1'}, 'audio')
        self.assertTrue(result['success'])
        self.assertTrue(calls[0]['format'].endswith('/best[acodec!=none]'))
        silent, _ = self.extract({'url': 'https://media.test/file', 'ext': 'mp4', 'acodec': 'none', 'vcodec': 'avc1'}, 'audio')
        self.assertFalse(silent['success'])

    def test_missing_format_is_not_reported_as_a_removed_video(self):
        error = stream._error('Requested format is not available. Use --list-formats')
        self.assertEqual(error['code'], 'YTDLP_FORMAT_NOT_FOUND')
        self.assertEqual(stream._error('Private video')['code'], 'YTDLP_VIDEO_UNAVAILABLE')

    def test_missing_muxed_format_retries_one_public_client_without_downloading(self):
        calls = []

        class YDL:
            def __init__(self, options):
                self.options = options
                calls.append(options)

            def __enter__(self):
                return self

            def __exit__(self, *args):
                pass

            def extract_info(self, _url, download=False):
                self.assert_no_download = download
                if download:
                    raise AssertionError('must not download')
                if 'extractor_args' not in self.options:
                    raise RuntimeError('Requested format is not available')
                return {'url': 'https://media.test/file', 'ext': 'mp4', 'acodec': 'aac', 'vcodec': 'avc1', 'height': 720}

        with patch.object(stream.yt_dlp, 'YoutubeDL', YDL, create=True):
            result = stream.get_video_stream_url('https://youtube.com/watch?v=abcdefghijk')
        self.assertTrue(result['success'])
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[1]['extractor_args']['youtube']['player_client'], ['android'])
        self.assertTrue(all(item['skip_download'] for item in calls))
        self.assertEqual(result['player_client'], 'android')
        self.assertEqual(len(result['extraction_attempts']), 2)
        self.assertIn('extraction_ms', result)

    def test_sd_clip_retries_once_and_prefers_muxed_hd_if_available(self):
        from unittest.mock import patch
        sd = {'success': True, 'url': 'https://media.test/sd', 'height': 360}
        hd = {'success': True, 'url': 'https://media.test/hd', 'height': 1080}
        with patch.object(stream, '_extract', side_effect=[sd, hd]) as extract:
            result = stream.get_video_stream_url('https://media.test/source')
        self.assertEqual(result['height'], 1080)
        self.assertIn('height>=1080', extract.call_args_list[0].args[1].split('/')[0])
        self.assertEqual(extract.call_args_list[1].kwargs['player_client'], 'android')
        with patch.object(stream, '_extract', side_effect=[sd, {'success': False}]) as extract:
            self.assertEqual(stream.get_video_stream_url('https://media.test/source'), sd)
            self.assertEqual(extract.call_count, 2)

    def test_real_unavailability_or_auth_errors_are_not_retried_as_missing_formats(self):
        for message in ['Private video', 'Video unavailable', 'Sign in to confirm your age']:
            with patch.object(stream, '_extract', return_value=stream._error(message)) as extract:
                result = stream.get_video_stream_url('https://youtube.com/watch?v=abcdefghijk')
            self.assertFalse(result['success'])
            self.assertEqual(extract.call_count, 1)


if __name__ == '__main__':
    unittest.main()
