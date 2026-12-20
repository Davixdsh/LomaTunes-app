"""Playlist metadata only. The normal readers run against controlled provider replies."""
import importlib.util
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import MagicMock, Mock, patch

folder = Path(__file__).resolve().parents[2] / "shared/python/ytdlp"
name = "playlist_contracts"
package = types.ModuleType(name)
package.__path__ = [str(folder)]
spec = importlib.util.spec_from_file_location(name + ".playlists", folder / "playlists.py")
playlists = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, {name: package, "requests": Mock(), "yt_dlp": MagicMock()}):
    spec.loader.exec_module(playlists)


class PublicLists(unittest.TestCase):
    def test_youtube_reads_only_metadata_preserving_order_and_repeats(self):
        rows = [{"id": "aaaaaaaaaaa", "title": "A"}, {"id": "bbbbbbbbbbb", "title": "[Private video]"},
                {"id": "ccccccccccc", "title": "C"}, {"id": "aaaaaaaaaaa", "title": "A"}]
        handle = playlists.yt_dlp.YoutubeDL.return_value.__enter__.return_value
        handle.extract_info.return_value = {"_type": "playlist", "title": "Teste", "entries": rows}
        value = playlists.read_playlist("youtube", "PLabcde0123456789")
        self.assertEqual([t["title"] for t in value["tracks"]], ["A", "C", "A"])
        self.assertEqual(value["skipped"], 1)
        self.assertEqual(len(value["snapshot"]), 64)
        self.assertTrue(playlists.yt_dlp.YoutubeDL.call_args.args[0]["skip_download"])
        handle.extract_info.assert_called_once_with("https://www.youtube.com/playlist?list=PLabcde0123456789", download=False)

    def test_youtube_music_imports_unlisted_and_all_pages(self):
        client = Mock()
        client.get_playlist.return_value = {"privacy": "UNLISTED", "title": "Músicas",
            "tracks": [{"videoId": "abcdefghijk", "title": "Faixa", "artists": [{"name": "Artista"}]},
                       {"videoId": "bbbbbbbbbbb", "title": "Retirada", "isAvailable": False}]}
        with patch.object(playlists, "_music_client", return_value=client):
            result = playlists.read_playlist("youtubeMusic", "PLabcde123456")
        client.get_playlist.assert_called_once_with("PLabcde123456", limit=None)
        self.assertEqual(result["tracks"][0]["artist"], "Artista")
        self.assertEqual(result["skipped"], 1)

    def test_largest_thumbnail_and_playlist_cover_are_preserved(self):
        client = Mock()
        client.get_playlist.return_value = {
            "privacy": "PUBLIC", "title": "Músicas",
            "thumbnails": [
                {"url": "https://lh3.googleusercontent.com/cover=s120", "width": 120, "height": 120},
                {"url": "https://lh3.googleusercontent.com/cover=w544-h544", "width": 544, "height": 544},
            ],
            "tracks": [{
                "videoId": "abcdefghijk", "title": "Faixa",
                "artists": [{"name": "Artista"}],
                "thumbnails": [
                    {"url": "https://lh3.googleusercontent.com/a=s60", "width": 60, "height": 60},
                    {"url": "https://lh3.googleusercontent.com/b=w320-h180", "width": 320, "height": 180},
                    {"url": "https://lh3.googleusercontent.com/c=s300", "width": 300, "height": 300},
                ],
            }, {
                "videoId": "bbbbbbbbbbb", "title": "Sem capa", "artists": [{"name": "Artista"}],
            }],
        }
        with patch.object(playlists, "_music_client", return_value=client):
            result = playlists.read_playlist("youtubeMusic", "PLabcde123456")
        self.assertEqual(result["artworkUrl"],
                         "https://lh3.googleusercontent.com/cover=w544-h544")
        # Largest by area: 300x300 beats 320x180.
        self.assertEqual(result["tracks"][0]["artworkUrl"],
                         "https://lh3.googleusercontent.com/c=s300")
        self.assertEqual(result["tracks"][1]["artworkUrl"],
                         "https://i.ytimg.com/vi/bbbbbbbbbbb/hqdefault.jpg")

    def test_deezer_cover_and_shared_python_source(self):
        replies = [{"id": 42, "public": True, "title": "Teste",
                    "picture_medium": "https://cdn.example/medium.jpg",
                    "picture_xl": "https://cdn.example/xl.jpg"},
                   {"data": [{"title": "Canção", "artist": {"name": "A"}}]}]
        candidate = {"videoId": "abcdefghijk", "title": "Cancao",
                     "artists": [{"name": "A"}],
                     "thumbnails": [{"url": "https://lh3.googleusercontent.com/a=s544",
                                     "width": 544, "height": 544}]}
        with patch.object(playlists, "_public_json", side_effect=replies), \
             patch.object(playlists, "_search_music", return_value=[candidate]):
            result = playlists.read_playlist("deezer", "42")
        self.assertEqual(result["artworkUrl"], "https://cdn.example/xl.jpg")
        self.assertEqual(result["tracks"][0]["artworkUrl"],
                         "https://lh3.googleusercontent.com/a=s544")
        # Single shared source: no per-platform playlists.py copies.
        repo = folder.parents[2]
        self.assertTrue((folder / "playlists.py").is_file())
        self.assertFalse((repo / "LomaTunes-app-for-Android/python").exists())
        self.assertFalse((repo / "LomaTunes-app-for-Windows/python").exists())

    def test_deezer_pagination_and_catalog_matches(self):
        def item(title, artist):
            return {"title": title, "artist": {"name": artist}}
        replies = [{"id": 42, "public": True, "title": "Teste"},
                   {"data": [item("Canção", "A"), item("Outra", "B")], "next": "more"},
                   {"data": [item("Canção", "A")]}]
        candidate = {"videoId": "abcdefghijk", "title": "Cancao", "artists": [{"name": "A"}]}
        with patch.object(playlists, "_public_json", side_effect=replies) as get, \
             patch.object(playlists, "_search_music", return_value=[candidate]) as search:
            result = playlists.read_playlist("deezer", "42")
        self.assertEqual(get.call_args_list[-1].kwargs, {"index": 2, "limit": 100})
        self.assertEqual(search.call_count, 2)
        self.assertEqual([t["id"] for t in result["tracks"]], ["abcdefghijk", "abcdefghijk"])
        self.assertEqual(result["skipped"], 1)

    def test_listenbrainz_private_and_public_and_wrong_ids(self):
        uid = "99999999-1234-4567-a789-123456789abc"
        with patch.object(playlists, "_public_json", return_value={"playlist": {"track": [],
            "extension": {"https://musicbrainz.org/doc/jspf#playlist": {"public": False}}}}):
            with self.assertRaisesRegex(ValueError, "pública"):
                playlists.read_playlist("listenbrainz", uid)
        with patch.object(playlists, "_public_json", return_value={"playlist": {"title": "Teste",
                "track": [{"creator": "B", "title": "Faixa"}]}}), \
             patch.object(playlists, "_search_music", return_value=[{"id": "abcdefghijk", "title": "Faixa",
                      "artists": [{"name": "B"}]}]):
            self.assertEqual(playlists.read_playlist("listenbrainz", uid)["tracks"][0]["artist"], "B")
        for provider, value in [("listenbrainz", "bad"), ("deezer", "../playlist"), ("youtube", "https://www.youtube.com/playlist")]:
            with self.assertRaisesRegex(ValueError, "apenas o ID"):
                playlists.read_playlist(provider, value)


if __name__ == "__main__":
    unittest.main()
