"""Category-prefix defence in the Python parsers.

A shelf subtitle ("Música • Artist • Album", the category alone, or
the whole subtitle posing as the artist) must never leave a parser as
the artist/channel/uploader. Fixtures mirror the renderer shapes the
account home, queue, playlist and history answers actually use.
"""
import pathlib
import sys
import unittest
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "LomaTunes-app-for-Android/python"))
from ytdlp import innertube, playlists, search  # noqa: E402


def runs(text):
    return {"runs": [{"text": text}]}


def music_item(video_id, title, subtitle, video_type="MUSIC_VIDEO_TYPE_OMV"):
    endpoint = {"videoId": video_id}
    if video_type:
        endpoint["watchEndpointMusicSupportedConfigs"] = {
            "watchEndpointMusicConfig": {"musicVideoType": video_type}}
    return {"musicResponsiveListItemRenderer": {
        "overlay": {"musicItemThumbnailOverlayRenderer": {"content": {
            "musicPlayButtonRenderer": {"playNavigationEndpoint": {
                "watchEndpoint": endpoint}}}}},
        "flexColumns": [
            {"musicResponsiveListItemFlexColumnRenderer":
                {"text": runs(title)}},
            {"musicResponsiveListItemFlexColumnRenderer":
                {"text": runs(subtitle)}},
        ],
        "thumbnail": {"musicThumbnailRenderer": {"thumbnail": {"thumbnails": []}}},
    }}


class CleanArtistNameTest(unittest.TestCase):
    def test_categories_and_separators(self):
        cases = [
            ("Música • Stray Kids", "Stray Kids"),
            ("Song • BTS • BE • 3:19", "BTS"),
            ("Vídeo | Stray Kids | 2022", "Stray Kids"),
            ("Single · IU", "IU"),
            ("Álbum • IU", "IU"),
            ("EP • NewJeans", "NewJeans"),
            ("Playlist • Various Artists", "Various Artists"),
            ("Canción • Shakira", "Shakira"),
            ("Chanson • Stromae", "Stromae"),
            ("Clip • ATEEZ", "ATEEZ"),
            ("Clipe • ATEEZ", "ATEEZ"),
            ("Música", ""),
            ("Song", ""),
            ("EP", ""),
            ("Música • Álbum", ""),
            ("Stray Kids • ODDINARY • 2022", "Stray Kids"),
            ("Music Travel Love", "Music Travel Love"),
            ("Single Mothers", "Single Mothers"),
            ("The Album Leaf", "The Album Leaf"),
            ("", ""),
            (None, ""),
            ({"name": "Música • BTS"}, "BTS"),
        ]
        for value, expected in cases:
            self.assertEqual(innertube._clean_artist_name(value), expected, value)

    def test_artist_from_parts(self):
        self.assertEqual(
            innertube._artist_from_parts(["Música", "Stray Kids", "ODDINARY"]),
            ("Stray Kids", ["ODDINARY"]))
        self.assertEqual(
            innertube._artist_from_parts(["Música"]), ("", []))
        self.assertEqual(
            innertube._artist_from_parts(["Stray Kids", "205 mi de visualizações"]),
            ("Stray Kids", ["205 mi de visualizações"]))
        self.assertEqual(
            innertube._artist_from_parts(["2022", "4:18"]), ("", []))


class ParserFixturesTest(unittest.TestCase):
    def test_search_music_videos(self):
        data = {"contents": [
            music_item("abcdefghijk", "MANIAC",
                       "Vídeo • Stray Kids • 205 mi de visualizações • 4:18"),
            music_item("bcdefghijkl", "CASE 143",
                       "Música • Stray Kids • MAXIDENT • 3:12"),
            music_item("cdefghijklm", "S-Class", "Single • Stray Kids • 3:16"),
            music_item("defghijklmn", "Lonely St.", "Música"),
        ]}
        with patch.object(innertube, "_post", return_value=data):
            tracks = innertube.search_music_videos("Stray Kids")
        self.assertEqual([t["artist"] for t in tracks],
                         ["Stray Kids", "Stray Kids", "Stray Kids", ""])
        for track in tracks:
            self.assertEqual(track["channel"], track["artist"])
            self.assertEqual(track["uploader"], track["artist"])
            self.assertEqual(track["artists"],
                             [{"name": track["artist"]}] if track["artist"] else [])

    def test_playlist_track_music_and_byline(self):
        item = music_item("abcdefghijk", "MANIAC",
                          "Música • Stray Kids • ODDINARY • 3:00",
                          "MUSIC_VIDEO_TYPE_ATV")["musicResponsiveListItemRenderer"]
        track = innertube._playlist_track(item, True)
        self.assertEqual(track["artist"], "Stray Kids")
        alone = music_item("abcdefghijk", "MANIAC", "Música",
                           "MUSIC_VIDEO_TYPE_ATV")["musicResponsiveListItemRenderer"]
        self.assertEqual(innertube._playlist_track(alone, True)["artist"], "")
        byline = {
            "videoId": "abcdefghijk", "title": runs("MANIAC"),
            "shortBylineText": runs("Música"),
            "longBylineText": runs("Vídeo • Stray Kids • 2022"),
            "lengthSeconds": "180", "thumbnail": {"thumbnails": []},
        }
        self.assertEqual(innertube._playlist_track(byline, False)["artist"],
                         "Stray Kids")

    def test_lockup_track(self):
        def lockup(parts):
            return {
                "contentId": "abcdefghijk", "contentType": "LOCKUP_CONTENT_TYPE_MUSIC",
                "metadata": {"lockupMetadataViewModel": {
                    "title": {"content": "MANIAC"},
                    "metadata": {"contentMetadataViewModel": {
                        "metadataRows": [{"metadataParts": [
                            {"text": {"content": part}} for part in parts]}]}},
                }},
                "contentImage": {"thumbnailViewModel": {"image": {"sources": []}}},
            }
        self.assertEqual(
            innertube._lockup_track(lockup(["Música", "Stray Kids", "1 mi de visualizações"]))["artist"],
            "Stray Kids")
        self.assertEqual(
            innertube._lockup_track(lockup(["Música • Stray Kids • ODDINARY"]))["artist"],
            "Stray Kids")
        self.assertEqual(
            innertube._lockup_track(lockup(["Música"]))["artist"], "")

    def test_home_tracks_two_row_and_tile(self):
        data = {"contents": [
            {"musicTwoRowItemRenderer": {
                "navigationEndpoint": {"watchEndpoint": {"videoId": "abcdefghijk"}},
                "title": runs("MANIAC"),
                "subtitle": runs("Música • Stray Kids • ODDINARY"),
            }},
            {"tileRenderer": {
                "videoId": "bcdefghijkl", "title": runs("Dynamite"),
                "subtitle": runs("Song"),
                "shortBylineText": runs("Vídeo • BTS • 2020"),
                "thumbnail": {"thumbnails": []},
            }},
            {"videoRenderer": {
                "videoId": "cdefghijklm", "title": runs("CASE 143"),
                "ownerText": runs("Música • Stray Kids"),
                "thumbnail": {"thumbnails": []},
            }},
        ]}
        tracks = innertube._home_tracks(data, 10)
        self.assertEqual([t["artist"] for t in tracks],
                         ["Stray Kids", "BTS", "Stray Kids"])

    def test_radio_track(self):
        item = {
            "videoId": "abcdefghijk", "title": runs("MANIAC"),
            "longBylineText": runs("Música • Stray Kids • ODDINARY"),
            "shortBylineText": runs("Stray Kids"),
            "lengthText": runs("3:00"), "thumbnail": {"thumbnails": []},
            "navigationEndpoint": {"watchEndpoint": {"videoId": "abcdefghijk"}},
        }
        self.assertEqual(innertube._radio_track(item)["artist"], "Stray Kids")
        item["longBylineText"] = runs("Música")
        self.assertEqual(innertube._radio_track(item)["artist"], "Stray Kids")

    def test_extract_info(self):
        data = {"videoDetails": {
            "title": "MANIAC", "lengthSeconds": "180",
            "author": "Música • Stray Kids", "channelId": "UCx",
            "thumbnail": {"thumbnails": []}, "viewCount": "10",
        }}
        with patch.object(innertube, "_post", return_value=data):
            info = innertube.extract_info("https://youtu.be/abcdefghijk")
        self.assertEqual(info["artist"], "Stray Kids")
        self.assertEqual(info["channel"], "Stray Kids")
        self.assertEqual(info["uploader"], "Stray Kids")
        self.assertEqual(info["artists"], [{"name": "Stray Kids"}])
        data["videoDetails"]["author"] = "Música"
        with patch.object(innertube, "_post", return_value=data):
            info = innertube.extract_info("https://youtu.be/abcdefghijk")
        self.assertEqual(info["artist"], "")
        self.assertEqual(info["artists"], [])

    def test_playlists_playable(self):
        track = playlists._playable({
            "videoId": "abcdefghijk", "title": "MANIAC",
            "artist": "Música",
            "artists": [{"name": "Música • Stray Kids"}, {"name": "Song"}],
            "uploader": "Vídeo • Stray Kids", "channel": "Música",
        })
        self.assertEqual(track["artist"], "Stray Kids")
        self.assertEqual(track["artists"], ["Stray Kids"])
        fallback = playlists._playable({
            "videoId": "abcdefghijk", "title": "MANIAC", "artist": "Música",
            "artists": [], "uploader": "Song", "channel": "Vídeo • Stray Kids",
        })
        self.assertEqual(fallback["artist"], "Stray Kids")

    def test_search_video_and_extract_info_cleaned(self):
        raw = [{
            "id": "abcdefghijk", "videoId": "abcdefghijk", "title": "MANIAC",
            "artist": "Música • Stray Kids", "channel": "Música",
            "uploader": "Vídeo • Stray Kids", "duration": 180,
        }]
        with patch.object(innertube, "search_video", return_value=raw):
            tracks = search.search_youtube("maniac", search_type="video")
        self.assertEqual(tracks[0]["artist"], "Stray Kids")
        self.assertEqual(tracks[0]["channel"], "Stray Kids")
        self.assertEqual(tracks[0]["uploader"], "Stray Kids")
        with patch.object(innertube, "extract_info", return_value={
                "title": "MANIAC", "artist": "Música • Stray Kids",
                "channel": "Song • Stray Kids", "duration": 180}):
            info = search.extract_info("https://youtu.be/abcdefghijk")
        self.assertEqual(info["artist"], "Stray Kids")
        self.assertEqual(info["channel"], "Stray Kids")


if __name__ == "__main__":
    unittest.main()
