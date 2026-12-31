import io
import json
import pathlib
import urllib.error
import sys
import unittest
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "shared/python"))
from ytdlp import auth, innertube, main, stream

PLAYER = {
    "playabilityStatus": {"status": "OK"},
    "videoDetails": {"title": "Song", "lengthSeconds": "200", "author": "Artist"},
    "streamingData": {
        "formats": [{"itag": 18, "url": "https://rr1---sn-test.googlevideo.com/v18",
                     "mimeType": 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                     "height": 360, "width": 640, "bitrate": 500000}],
        "adaptiveFormats": [
            {"itag": 140, "url": "https://rr1---sn-test.googlevideo.com/a140",
             "mimeType": 'audio/mp4; codecs="mp4a.40.2"', "bitrate": 131000},
            {"itag": 251, "url": "https://rr1---sn-test.googlevideo.com/a251",
             "mimeType": 'audio/webm; codecs="opus"', "bitrate": 160000},
            {"itag": 137, "url": "https://rr1---sn-test.googlevideo.com/v137",
             "mimeType": 'video/mp4; codecs="avc1.640028"', "height": 1080,
             "bitrate": 4000000},
        ],
    },
}



def _music_item(video_id, title, subtitle, video_type="MUSIC_VIDEO_TYPE_ATV"):
    endpoint = {"videoId": video_id}
    if video_type is not None:
        endpoint["watchEndpointMusicSupportedConfigs"] = {
            "watchEndpointMusicConfig": {"musicVideoType": video_type}}
    return {"musicResponsiveListItemRenderer": {
        "overlay": {"musicItemThumbnailOverlayRenderer": {"content": {
            "musicPlayButtonRenderer": {"playNavigationEndpoint": {
                "watchEndpoint": endpoint}}}}},
        "flexColumns": [
            {"musicResponsiveListItemFlexColumnRenderer":
                {"text": {"runs": [{"text": title}]}}},
            {"musicResponsiveListItemFlexColumnRenderer":
                {"text": {"runs": [{"text": subtitle}]}}},
        ],
        "thumbnail": {"musicThumbnailRenderer": {"thumbnail": {"thumbnails": []}}},
    }}


class InnerTubeTest(unittest.TestCase):
    def test_audio_prefers_aac(self):
        with patch.object(innertube, "_player", return_value=PLAYER), \
                patch.object(innertube, "_url_status", return_value=(True, 200)):
            result = innertube.get_stream("https://youtu.be/abcdefghijk", "audio", "high")
        self.assertEqual(result["format_id"], "140")
        self.assertEqual(result["ext"], "m4a")
        self.assertEqual(result["provider"], "innertube")

    def test_video_never_returns_video_only(self):
        with patch.object(innertube, "_player", return_value=PLAYER), \
                patch.object(innertube, "_url_status", return_value=(True, 200)):
            result = innertube.get_stream("abcdefghijk", "video", "1080p")
        self.assertEqual(result["format_id"], "18")
        self.assertNotEqual(result["acodec"], "none")

    def test_video_defers_hls_for_avc_mp4(self):
        # VISIONOS offers only HLS (VP9/AV1 variants can paint gray on
        # Windows); a later client's muxed AVC MP4 must win.
        hls_only = {"playabilityStatus": {"status": "OK"},
                    "videoDetails": {"title": "Song", "lengthSeconds": "200"},
                    "streamingData": {"formats": [], "adaptiveFormats": [],
                                      "hlsManifestUrl": "https://rr1---sn-test.googlevideo.com/hls.m3u8"}}
        with patch.object(innertube, "_player",
                          side_effect=[hls_only, PLAYER]), \
                patch.object(innertube, "_url_status", return_value=(True, 200)), \
                patch.object(innertube._auth, "access_token", return_value=""), \
                patch.object(innertube._auth, "has_cookie", return_value=False):
            result = innertube.get_stream("abcdefghijk", "video", "1080p")
        self.assertEqual(result["format_id"], "18")
        self.assertTrue(result["vcodec"].startswith("avc1"))
        self.assertEqual(result["ext"], "mp4")

    def test_bot_block_maps_to_retryable_code(self):
        # "Sign in to confirm you're not a bot" is an antibot block,
        # not a missing account: bot/captcha wins over sign-in in
        # innertube, stream and main alike.
        blocked = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                         "reason": "Sign in to confirm you're not a bot"}}
        with patch.object(innertube, "_player", return_value=blocked), \
                patch.object(innertube._auth, "access_token",
                             return_value=""):
            with self.assertRaises(innertube.InnerTubeError) as ctx:
                innertube.get_stream("abcdefghijk", "audio")
        self.assertEqual(ctx.exception.code, "INNERTUBE_PROVIDER_BLOCKED")
        attempts = ctx.exception.attempts
        self.assertTrue(attempts)
        for attempt in attempts:
            if attempt["outcome"] == "account-skipped":
                self.assertEqual(attempt["reasonCategory"], "account")
                continue
            self.assertEqual(attempt["playabilityStatus"],
                             "LOGIN_REQUIRED")
            self.assertEqual(attempt["reasonCategory"], "bot")
        # Category only in the log: never the raw reason text.
        self.assertNotIn("not a bot", json.dumps(attempts))
        message = "Sign in to confirm you're not a bot"
        self.assertEqual(stream._error(message)["code"],
                         "INNERTUBE_PROVIDER_BLOCKED")
        self.assertEqual(main._error_code(message),
                         "INNERTUBE_PROVIDER_BLOCKED")
        self.assertEqual(
            stream._error("Sign in to confirm your age")["code"],
            "INNERTUBE_AUTH_REQUIRED")
        self.assertEqual(
            main._error_code("Sign in to confirm your age"),
            "INNERTUBE_AUTH_REQUIRED")

    def test_video_alternate_client_rotates_first(self):
        # Flip recovery: alternate extraction leads with the other
        # PO-token-exempt principal (IOS_PRODUCER) before VISIONOS,
        # and main forwards the flag for video_stream exactly like
        # audio_stream.
        calls = []

        def fake_player(video_id, client, **_kwargs):
            calls.append(client)
            return PLAYER

        with patch.object(innertube, "_player", side_effect=fake_player), \
                patch.object(innertube, "_url_status", return_value=(True, 200)), \
                patch.object(innertube._auth, "access_token", return_value=""):
            result = innertube.get_stream(
                "abcdefghijk", "video", "720p", alternate_first=True)
        self.assertEqual(calls[0], "IOS_PRODUCER")
        self.assertEqual(result["format_id"], "18")
        with patch.object(stream, "get_video_stream_url",
                          return_value={"success": True}) as video:
            main.request("video_stream", json.dumps(
                {"url": "https://youtu.be/abcdefghijk", "quality": "720p",
                 "alternateClient": True}))
        video.assert_called_once_with(
            "https://youtu.be/abcdefghijk", "720p", alternate_client=True,
            purpose="playback", expected_video_id="")

    def test_python_error_keeps_code_category_and_attempts(self):
        # A classified extraction failure crossing main.request keeps
        # its code, safe category and per-client attempts instead of
        # degrading to a bare PYTHON_ERROR with attempts=null.
        failure = innertube.InnerTubeError(
            "InnerTube HTTP 403", "INNERTUBE_PROVIDER_BLOCKED", http_status=403)
        failure.attempts = [{"client": "visionos", "account": False,
                             "outcome": "INNERTUBE_PROVIDER_BLOCKED",
                             "category": "bot", "httpStatus": 403}]
        with patch.object(stream, "get_video_stream_url",
                          side_effect=failure):
            result = main.request("video_stream", json.dumps(
                {"url": "https://youtu.be/abcdefghijk"}))
        self.assertEqual(result["code"], "INNERTUBE_PROVIDER_BLOCKED")
        self.assertEqual(result["category"], "bot")
        self.assertEqual(result["httpStatus"], 403)
        self.assertEqual(result["extraction_attempts"], failure.attempts)
        # stream._error always carries the same fields.
        wrapped = stream._error("boom", failure)
        self.assertEqual(wrapped["category"], "bot")
        self.assertEqual(wrapped["extraction_attempts"], failure.attempts)
        bare = stream._error("python exploded")
        self.assertEqual(bare["extraction_attempts"], [])
        self.assertIn("category", bare)

    def test_blocked_ladder_does_not_force_visitor_refresh(self):
        # No extraction client consumes the anonymous web visitor, so
        # a bot refusal must not fetch sw.js_data between clients
        # (extra request keeping the antibot surface hot in prefetch).
        blocked = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                         "reason": "Sign in to confirm you're not a bot"}}
        with patch.object(innertube, "_player", return_value=blocked), \
                patch.object(innertube, "_visitor_data") as visitor, \
                patch.object(innertube._auth, "access_token",
                             return_value=""):
            with self.assertRaises(innertube.InnerTubeError):
                innertube.get_stream("abcdefghijk", "audio")
        visitor.assert_not_called()

    def test_refused_url_rotates_client(self):
        calls = []

        def fake_player(video_id, client, **_kwargs):
            calls.append(client)
            return PLAYER

        with patch.object(innertube, "_player", side_effect=fake_player), \
                patch.object(innertube, "_url_status",
                             side_effect=[(False, 403), (True, 200)]), \
                patch.object(innertube._auth, "oauth_signed_in", return_value=False):
            result = innertube.get_stream("abcdefghijk", "audio", "high")
        self.assertEqual(result["format_id"], "140")
        self.assertEqual(len(calls), 2)

    def test_account_fallback_after_anonymous_refused(self):
        blocked = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                         "reason": "Sign in to confirm you're not a bot"}}
        with patch.object(innertube, "_player", return_value=blocked), \
                patch.object(innertube, "_account_player",
                             return_value=PLAYER) as account, \
                patch.object(innertube, "_url_status", return_value=(True, 200)), \
                patch.object(innertube._auth, "access_token", return_value="tok"), \
                patch.object(innertube._auth, "has_cookie", return_value=False):
            result = innertube.get_stream("abcdefghijk", "audio", "high")
        self.assertEqual(result["format_id"], "140")
        account.assert_called()


class AccountStatusTest(unittest.TestCase):
    """A completed device login must stay connected on screen even when
    profile lookup (name/avatar) fails or returns nothing."""

    def test_oauth_session_signed_in_without_profile(self):
        with patch.object(innertube._auth, "access_token", return_value="tok"), \
                patch.object(innertube._auth, "has_oauth_session", return_value=True), \
                patch.object(innertube, "_tv_account_profile", side_effect=RuntimeError("tv off")), \
                patch.object(innertube, "_oauth_profile", side_effect=RuntimeError("api off")), \
                patch.object(innertube._auth, "web_session_snapshot", return_value={"state": "disconnected", "signedIn": False, "accountName": "", "avatarUrl": "", "connectedAt": 0, "lastValidatedAt": 0, "code": ""}):
            status = innertube.account_status()
        self.assertTrue(status["signedIn"])

    def test_oauth_profile_name_and_avatar(self):
        with patch.object(innertube._auth, "access_token", return_value="tok"), \
                patch.object(innertube._auth, "has_oauth_session", return_value=True), \
                patch.object(innertube, "_tv_account_profile",
                             return_value=("Real Channel", "https://img.example/a.jpg")):
            status = innertube.account_status()
        self.assertTrue(status["signedIn"])
        self.assertEqual(status["accountName"], "Real Channel")
        self.assertEqual(status["avatarUrl"], "https://img.example/a.jpg")

    def test_oauth_session_survives_transient_refresh_failure(self):
        with patch.object(innertube._auth, "access_token", return_value=""), \
                patch.object(innertube._auth, "has_oauth_session", return_value=True):
            status = innertube.account_status()
        self.assertTrue(status["signedIn"])

    def test_dead_cookie_is_signed_out(self):
        expired = {"state": "expired", "signedIn": False, "accountName": "",
                   "avatarUrl": "", "connectedAt": 0, "lastValidatedAt": 0,
                   "code": "WEB_SESSION_EXPIRED"}
        with patch.object(innertube._auth, "access_token", return_value=""), \
                patch.object(innertube._auth, "has_oauth_session", return_value=False), \
                patch.object(innertube._auth, "web_session_snapshot", return_value=expired):
            status = innertube.account_status()
        self.assertFalse(status["signedIn"])
        self.assertTrue(status["expired"])
        self.assertEqual(status["web"]["state"], "expired")

    @staticmethod
    def _accounts_list(items, extra=None):
        data = {"contents": [{"accountSectionListRenderer": {"contents": [
            {"accountItemSectionRenderer": {"contents": items}}]}}]}
        if extra:
            data.update(extra)
        return data

    @staticmethod
    def _account_item(name, selected=None, photo="https://img.example/p.jpg"):
        item = {"accountName": {"simpleText": name},
                "accountPhoto": {"thumbnails": [{"url": photo, "width": 88, "height": 88}]},
                "channelHandle": {"simpleText": "@handle"},
                "accountByline": {"simpleText": "someone@example.com"}}
        if selected is not None:
            item["isSelected"] = selected
        return {"accountItem": item}

    def test_tv_profile_reads_only_selected_account(self):
        # Several identities in the list: the first one is NOT the
        # connected account and must never be displayed as it.
        data = self._accounts_list([
            self._account_item("Other Person", selected=False),
            self._account_item("Real Channel", selected=True),
        ])
        with patch.object(innertube, "_post", return_value=data):
            name, avatar = innertube._tv_account_profile()
        self.assertEqual(name, "Real Channel")
        self.assertEqual(avatar, "https://img.example/p.jpg")

    def test_tv_profile_sole_account_item_is_the_token_account(self):
        data = self._accounts_list([self._account_item("Real Channel")])
        with patch.object(innertube, "_post", return_value=data):
            name, _avatar = innertube._tv_account_profile()
        self.assertEqual(name, "Real Channel")

    def test_tv_profile_never_guesses_among_unselected(self):
        data = self._accounts_list([
            self._account_item("First Person"),
            self._account_item("Second Person"),
        ], extra={"name": {"content": "Loose Name"},
                  "avatarViewModel": {"image": {"sources": [
                      {"url": "https://img.example/loose.jpg"}]}}})
        with patch.object(innertube, "_post", return_value=data):
            self.assertEqual(innertube._tv_account_profile(), ("", ""))

    def test_tv_profile_ignores_generic_name_and_content_nodes(self):
        # No account item at all: a loose name/content/avatar anywhere
        # in the response is not identity evidence.
        data = {"contents": [{"name": {"content": "Loose Name"},
                              "channelName": "Loose Channel",
                              "avatarViewModel": {"image": {"sources": [
                                  {"url": "https://img.example/loose.jpg"}]}}}]}
        with patch.object(innertube, "_post", return_value=data):
            self.assertEqual(innertube._tv_account_profile(), ("", ""))

    def test_oauth_identity_never_filled_from_legacy_cookie(self):
        # A leftover cookie can belong to another account; its menu
        # identity must not fill a missing OAuth name/photo.
        with patch.object(innertube._auth, "access_token", return_value="tok"), \
                patch.object(innertube._auth, "has_oauth_session", return_value=True), \
                patch.object(innertube, "_tv_account_profile", return_value=("", "")), \
                patch.object(innertube, "_oauth_profile", return_value=("", "")), \
                patch.object(innertube._auth, "web_session_snapshot", return_value={
                    "state": "connected", "signedIn": True,
                    "accountName": "Other Person",
                    "avatarUrl": "https://img.example/o.jpg",
                    "connectedAt": 0, "lastValidatedAt": 0, "code": ""}), \
                patch.object(innertube, "_account_menu_profile",
                             return_value=("Other Person", "https://img.example/o.jpg", {})) as menu:
            status = innertube.account_status()
        self.assertTrue(status["signedIn"])
        self.assertEqual(status["accountName"], "")
        self.assertEqual(status["avatarUrl"], "")
        menu.assert_not_called()

    def test_poll_result_not_overridden_by_empty_profile(self):
        with patch.object(auth, "oauth_poll",
                          return_value={"success": True, "pending": False, "signedIn": True}), \
                patch.object(innertube, "account_status",
                             return_value={"success": True, "signedIn": False,
                                           "accountName": "", "avatarUrl": ""}):
            result = main.request("youtube_auth_poll", "{}")
        self.assertTrue(result["signedIn"])


class OAuthPollTest(unittest.TestCase):
    def setUp(self):
        auth._DEVICE.clear()
        auth._DEVICE.update({"device_code": "dev", "interval": 5,
                             "expires_at": 9999999999})

    def tearDown(self):
        auth._DEVICE.clear()

    def test_transient_network_keeps_polling_then_connects(self):
        responses = [{"error": "network"},
                     {"error": "http_503", "_http_status": 503},
                     {"access_token": "tok", "refresh_token": "ref",
                      "expires_in": 3600}]
        with patch.object(auth, "_client_credentials", return_value=("id", "secret")), \
                patch.object(auth, "_post_form", side_effect=responses), \
                patch.object(auth, "_save_tokens") as save:
            self.assertTrue(auth.oauth_poll()["pending"])
            self.assertTrue(auth.oauth_poll()["pending"])
            result = auth.oauth_poll()
        self.assertTrue(result["signedIn"])
        save.assert_called_once()

    def test_denied_is_terminal(self):
        with patch.object(auth, "_client_credentials", return_value=("id", "secret")), \
                patch.object(auth, "_post_form", return_value={"error": "access_denied"}):
            result = auth.oauth_poll()
        self.assertFalse(result["pending"])
        self.assertEqual(result["code"], "OAUTH_DENIED")
        self.assertEqual(auth._DEVICE, {})

    def test_logout_clears_everything(self):
        auth._TOKENS = {"access_token": "tok", "refresh_token": "ref"}
        with patch.object(auth, "clear_cookie",
                          return_value={"success": True, "signedIn": False}), \
                patch("os.remove", side_effect=OSError):
            result = auth.clear_all()
        self.assertFalse(result["signedIn"])
        self.assertEqual(auth._TOKENS, {})
        self.assertEqual(auth._DEVICE, {})


class _FakeResponse:
    def __init__(self, payload):
        self._body = json.dumps(payload).encode()
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False
    def read(self):
        return self._body


def _http_error(code):
    return urllib.error.HTTPError("https://music.youtube.com", code, "no",
                                  {}, io.BytesIO(b"{}"))


class TokenUseTest(unittest.TestCase):
    """Token audit: Bearer only on web clients, cookie fallback behind a
    dead Bearer, account surfaces never degrade to anonymous, and
    search reports whether it ran as the signed-in account."""

    def _run_post(self, side_effect, account_required=False, cookie=None):
        seen = []
        def fake_urlopen(request, timeout=None):
            seen.append(request.get_header("Authorization"))
            result = side_effect.pop(0)
            if isinstance(result, Exception):
                raise result
            return _FakeResponse(result)
        with patch.object(innertube, "_visitor_data", return_value=""), \
                patch.object(innertube._auth, "auth_headers",
                             return_value={"Authorization": "Bearer tok"}), \
                patch.object(innertube._auth, "cookie_headers",
                             return_value=cookie or {}), \
                patch.object(innertube._auth, "force_refresh", return_value=""), \
                patch("urllib.request.urlopen", side_effect=fake_urlopen):
            data = innertube._post("music.youtube.com", "search", "WEB_REMIX",
                                   {"query": "x"},
                                   account_required=account_required)
        return data, seen

    def test_web_client_never_carries_oauth_bearer(self):
        data, seen = self._run_post([{"ok": 1}])
        self.assertEqual(data, {"ok": 1})
        self.assertEqual(seen, [None])
        self.assertFalse(innertube._LAST_POST_DEGRADED)

    def test_dead_bearer_never_substituted_by_web_session(self):
        # Account surface as TVHTML5 with a dead Bearer <redacted>
        # instead of silently using the web session or anonymous.
        with self.assertRaises(innertube.InnerTubeError):
            self._run_post([_http_error(401)], account_required=True)

    def test_account_surface_never_degrades_to_anonymous(self):
        with self.assertRaises(innertube.InnerTubeError):
            self._run_post([_http_error(401)], account_required=True)

    def test_search_music_signed_in_still_youtube_music_web_remix(self):
        # Default rule: music search always searches YouTube Music
        # (WEB_REMIX, Songs filter, ATV only), signed in or out. The
        # OAuth token must not divert it to TVHTML5/regular YouTube,
        # whose generic videos are not songs.
        item = _music_item("abcdefghijk", "MANIAC",
                           "M\u00fasica \u2022 Stray Kids \u2022 3:00")
        calls = []
        def fake_post(host, endpoint, client, body, timeout=12, account_required=False, **kwargs):
            calls.append((host, endpoint, client, body, timeout,
                          account_required, kwargs.get("auth_mode")))
            return {"contents": [item]}, {"authenticated": False,
                                          "authProof": ""}
        with patch.object(innertube, "_post_with_metadata", side_effect=fake_post), \
                patch.object(innertube._auth, "access_token", return_value="tok"):
            tracks = innertube.search_music("maniac")
        self.assertEqual(calls, [("music.youtube.com", "search", "WEB_REMIX",
                                  {"query": "maniac",
                                   "params": innertube._MUSIC_SONGS_PARAMS},
                                  8, False, "none")])
        self.assertEqual(tracks[0]["videoId"], "abcdefghijk")
        self.assertEqual(tracks[0]["artist"], "Stray Kids")
        self.assertEqual(tracks[0]["artists"], [{"name": "Stray Kids"}])
        self.assertEqual(tracks[0]["musicVideoType"], "MUSIC_VIDEO_TYPE_ATV")
        self.assertEqual(tracks[0]["videoType"], "MUSIC_VIDEO_TYPE_ATV")
        self.assertEqual(innertube.last_search_info(),
                         {"account": False, "degraded": False,
                          "source": "youtube-music", "client": "WEB_REMIX",
                          "authProof": "", "accountState": "", "code": ""})

    def test_search_music_rejects_non_atv_and_untyped_items(self):
        items = [
            _music_item("aaaaaaaaaaa", "Clip", "Artist \u2022 3:00",
                        "MUSIC_VIDEO_TYPE_OMV"),
            _music_item("bbbbbbbbbbb", "Upload", "Artist \u2022 3:00",
                        "MUSIC_VIDEO_TYPE_UGC"),
            _music_item("ccccccccccc", "Official", "Artist \u2022 3:00",
                        "MUSIC_VIDEO_TYPE_OFFICIAL_SOURCE_MUSIC"),
            _music_item("ddddddddddd", "Generic", "Artist \u2022 3:00", None),
            _music_item("eeeeeeeeeee", "Song", "Music \u2022 Artist \u2022 3:00"),
        ]
        meta = {"authenticated": False, "authProof": ""}
        with patch.object(innertube, "_post_with_metadata",
                          return_value=({"contents": items}, meta)), \
                patch.object(innertube._auth, "access_token", return_value="tok"):
            tracks = innertube.search_music("x")
        self.assertEqual([t["videoId"] for t in tracks], ["eeeeeeeeeee"])
        self.assertEqual(tracks[0]["artist"], "Artist")
        with patch.object(innertube, "_post_with_metadata",
                          return_value=({"contents": items[:4]}, meta)), \
                patch.object(innertube._auth, "access_token", return_value=None):
            with self.assertRaises(innertube.InnerTubeError):
                innertube.search_music("x")

    def test_search_video_clips_still_regular_youtube(self):
        # Other side of the rule: clips search regular YouTube
        # (www.youtube.com WEB), unchanged, never the Songs shelf.
        calls = []
        def fake_post(host, endpoint, client, body, timeout=12, account_required=False, **kwargs):
            calls.append((host, client, body.get("params")))
            if client == "WEB_REMIX":
                return {"contents": [_music_item(
                    "aaaaaaaaaaa", "Clip", "Artist \u2022 3:00",
                    "MUSIC_VIDEO_TYPE_OMV")]}
            return {"contents": [{"videoRenderer": {
                "videoId": "bbbbbbbbbbb",
                "title": {"runs": [{"text": "Regular video"}]},
                "ownerText": {"runs": [{"text": "Channel"}]},
                "lengthText": {"simpleText": "3:00"},
                "thumbnail": {"thumbnails": []}}}]}
        with patch.object(innertube, "_post", side_effect=fake_post), \
                patch.object(innertube._auth, "access_token", return_value=""):
            tracks = innertube.search_video("clip")
        self.assertIn(("www.youtube.com", "WEB", None), calls)
        self.assertNotIn(innertube._MUSIC_SONGS_PARAMS,
                         [params for _h, _c, params in calls])
        self.assertEqual([t["id"] for t in tracks],
                         ["aaaaaaaaaaa", "bbbbbbbbbbb"])

    def test_search_music_keeps_youtube_title_verbatim(self):
        # YouTube Music (hl=pt/gl=BR) itself delivers this duplicated
        # featuring credit; the parser must not rename or "fix" the
        # original title locally.
        title = "TOPLINE (Feat. Tiger JK) (part. Tiger JK)"
        item = _music_item("PiE6xDpbAjU", title,
                           "M\u00fasica \u2022 Stray Kids \u2022 3:24")
        with patch.object(innertube, "_post_with_metadata",
                          return_value=({"contents": [item]},
                                        {"authenticated": False,
                                         "authProof": ""})), \
                patch.object(innertube._auth, "access_token", return_value=None):
            tracks = innertube.search_music("topline")
        self.assertEqual(tracks[0]["title"], title)
        self.assertEqual(tracks[0]["artist"], "Stray Kids")
        self.assertEqual(tracks[0]["artists"], [{"name": "Stray Kids"}])


class MusicSearchWebSessionTest(unittest.TestCase):
    """User-facing Músicas search may authenticate with the web
    session (same SAPISID proof as Home/queue); everything else
    about it -- WEB_REMIX Songs, ATV-only, no OAuth/TVHTML5 -- is
    unchanged, and a failed session falls back labelled."""

    SONG = None  # built per test via _music_item

    def _snapshot(self, state):
        return {"state": state, "signedIn": state == "connected",
                "accountName": "Davi", "avatarUrl": "",
                "connectedAt": 0, "lastValidatedAt": 0, "code": ""}

    def _run(self, responses, state="connected", personalized=True):
        """responses: list of (data, meta) or InnerTubeError per POST."""
        calls = []
        queue = list(responses)
        def fake_post(host, endpoint, client, body, timeout=12,
                      account_required=False, **kwargs):
            calls.append((host, endpoint, client, body.get("params"),
                          account_required, kwargs.get("auth_mode")))
            result = queue.pop(0)
            if isinstance(result, Exception):
                raise result
            return result
        marks = {"expired": [], "error": [], "validated": []}
        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_post), \
                patch.object(innertube._auth, "web_session_snapshot",
                             return_value=self._snapshot(state)), \
                patch.object(innertube._auth, "access_token",
                             side_effect=AssertionError(
                                 "OAuth must not ride music search")), \
                patch.object(innertube._auth, "mark_web_session_expired",
                             side_effect=lambda *a: marks["expired"].append(a)), \
                patch.object(innertube._auth, "mark_web_session_error",
                             side_effect=lambda code: marks["error"].append(code)), \
                patch.object(innertube._auth, "mark_web_session_validated",
                             side_effect=lambda *a: marks["validated"].append(a)):
            tracks = innertube.search_music("maniac", personalized=personalized)
        return tracks, calls, marks

    def _songs(self):
        return {"contents": [
            _music_item("abcdefghijk", "MANIAC",
                        "Música • Stray Kids • 3:00"),
            _music_item("bcdefghijkl", "MANIAC MV",
                        "Stray Kids • 3:00", "MUSIC_VIDEO_TYPE_OMV"),
        ]}

    def test_connected_session_authenticates_web_remix_songs_atv_only(self):
        tracks, calls, _marks = self._run([
            (self._songs(), {"authenticated": True,
                             "authProof": "sapisid"})])
        self.assertEqual(calls, [("music.youtube.com", "search",
                                  "WEB_REMIX",
                                  innertube._MUSIC_SONGS_PARAMS,
                                  True, "web")])
        # OMV rejected even in the account ranking; artist clean.
        self.assertEqual([t["videoId"] for t in tracks], ["abcdefghijk"])
        self.assertEqual(tracks[0]["artist"], "Stray Kids")
        self.assertEqual(tracks[0]["musicVideoType"],
                         "MUSIC_VIDEO_TYPE_ATV")
        info = innertube.last_search_info()
        self.assertEqual(info["source"], "youtube-music-account")
        self.assertEqual(info["authProof"], "sapisid")
        self.assertTrue(info["account"])
        self.assertFalse(info["degraded"])

    def test_no_session_is_plain_anonymous(self):
        tracks, calls, _marks = self._run(
            [(self._songs(), {"authenticated": False, "authProof": ""})],
            state="disconnected")
        self.assertEqual(calls, [("music.youtube.com", "search",
                                  "WEB_REMIX",
                                  innertube._MUSIC_SONGS_PARAMS,
                                  False, "none")])
        self.assertEqual(len(tracks), 1)
        info = innertube.last_search_info()
        self.assertEqual(info["source"], "youtube-music")
        self.assertEqual(info["accountState"], "disconnected")
        self.assertFalse(info["degraded"])

    def test_internal_search_never_uses_the_session(self):
        _tracks, calls, _marks = self._run(
            [(self._songs(), {"authenticated": False, "authProof": ""})],
            state="connected", personalized=False)
        self.assertEqual([c[5] for c in calls], ["none"])
        self.assertEqual(innertube.last_search_info()["source"],
                         "youtube-music")

    def test_expired_session_falls_back_labelled(self):
        expired = innertube.InnerTubeError("HTTP 401", "INNERTUBE_PROVIDER_BLOCKED",
                                           http_status=401)
        tracks, calls, marks = self._run([
            expired,
            (self._songs(), {"authenticated": False, "authProof": ""})])
        self.assertEqual([c[5] for c in calls], ["web", "none"])
        self.assertEqual(len(tracks), 1)
        self.assertEqual(len(marks["expired"]), 1)
        info = innertube.last_search_info()
        self.assertEqual(info["source"],
                         "youtube-music-anonymous-fallback")
        self.assertTrue(info["degraded"])
        self.assertFalse(info["account"])
        self.assertEqual(info["accountState"], "expired")

    def test_session_error_falls_back_labelled_and_keeps_credential(self):
        blocked = innertube.InnerTubeError("HTTP 403", "INNERTUBE_PROVIDER_BLOCKED",
                                           http_status=403)
        _tracks, calls, marks = self._run([
            blocked,
            (self._songs(), {"authenticated": False, "authProof": ""})])
        self.assertEqual([c[5] for c in calls], ["web", "none"])
        self.assertEqual(marks["expired"], [])
        self.assertEqual(marks["error"], ["INNERTUBE_PROVIDER_BLOCKED"])
        info = innertube.last_search_info()
        self.assertEqual(info["source"],
                         "youtube-music-anonymous-fallback")
        self.assertEqual(info["accountState"], "error")
        self.assertEqual(info["code"], "INNERTUBE_PROVIDER_BLOCKED")

    def test_no_sapisid_proof_is_not_the_account(self):
        _tracks, calls, marks = self._run([
            (self._songs(), {"authenticated": False, "authProof": ""}),
            (self._songs(), {"authenticated": False, "authProof": ""})])
        self.assertEqual([c[5] for c in calls], ["web", "none"])
        self.assertEqual(len(marks["expired"]), 1)
        info = innertube.last_search_info()
        self.assertEqual(info["source"],
                         "youtube-music-anonymous-fallback")
        self.assertEqual(info["accountState"], "expired")
        self.assertEqual(info["code"], "WEB_SESSION_NO_COOKIES")

    def test_empty_account_answer_falls_back_labelled(self):
        only_clip = {"contents": [_music_item(
            "bcdefghijkl", "Clip", "Artist \\u2022 3:00",
            "MUSIC_VIDEO_TYPE_OMV")]}
        tracks, calls, _marks = self._run([
            (only_clip, {"authenticated": True, "authProof": "sapisid"}),
            (self._songs(), {"authenticated": False, "authProof": ""})])
        self.assertEqual([c[5] for c in calls], ["web", "none"])
        self.assertEqual([t["videoId"] for t in tracks], ["abcdefghijk"])
        info = innertube.last_search_info()
        self.assertEqual(info["source"],
                         "youtube-music-anonymous-fallback")
        self.assertEqual(info["accountState"], "empty")

    def test_fallback_failure_is_visible_not_masked(self):
        expired = innertube.InnerTubeError("HTTP 401", "INNERTUBE_PROVIDER_BLOCKED",
                                           http_status=401)
        down = innertube.InnerTubeError("network", "NETWORK_ERROR")
        with self.assertRaises(innertube.InnerTubeError):
            self._run([expired, down])
        info = innertube.last_search_info()
        self.assertEqual(info["source"],
                         "youtube-music-anonymous-fallback")
        self.assertTrue(info["degraded"])

    def test_main_dispatch_personalized_only_for_music(self):
        seen = []
        def fake_search(query, max_results, search_type, personalized=False):
            seen.append((search_type, personalized))
            return []
        with patch.object(main.search_api, "search_youtube",
                          side_effect=fake_search), \
                patch.object(main.search_api, "last_search_info",
                             return_value={}):
            main.request("search", json.dumps(
                {"query": "x", "type": "music", "personalized": True}))
            main.request("search", json.dumps(
                {"query": "x", "type": "video", "personalized": True}))
            main.request("search", json.dumps(
                {"query": "x", "type": "music"}))
        self.assertEqual(seen, [("music", True), ("video", False),
                                ("music", False)])


class AnonymousExtractionTest(unittest.TestCase):
    """Video/audio/search must work without login: mobile payloads carry
    no web visitor session, HTTP 400 invalid-argument self-heals with a
    minimal payload, and the account fallback never masks why anonymous
    extraction failed."""

    def _capture_post(self, client, body, responses):
        seen = []
        def fake_urlopen(request, timeout=None):
            seen.append((request.full_url, dict(request.header_items()),
                         json.loads(request.data.decode())))
            result = responses.pop(0)
            if isinstance(result, Exception):
                raise result
            return _FakeResponse(result)
        with patch.object(innertube, "_visitor_data",
                          return_value="Cgtvisitorvisitorvisitor"), \
                patch.object(innertube._auth, "auth_headers",
                             return_value={}), \
                patch("urllib.request.urlopen", side_effect=fake_urlopen):
            data = innertube._post("www.youtube.com", "player", client, body)
        return data, seen

    def test_mobile_payload_has_no_web_visitor_or_origin(self):
        data, seen = self._capture_post(
            "ANDROID_VR", {"videoId": "abcdefghijk", "racyCheckOk": True},
            [{"ok": 1}])
        self.assertEqual(data, {"ok": 1})
        _url, headers, payload = seen[0]
        client = payload["context"]["client"]
        self.assertNotIn("visitorData", client)
        self.assertEqual(client["platform"], "MOBILE")
        lowered = {k.lower() for k in headers}
        self.assertNotIn("x-origin", lowered)
        self.assertNotIn("x-goog-visitor-id", lowered)
        self.assertNotIn("referer", lowered)

    def test_http400_retries_minimal_payload(self):
        body = {"videoId": "abcdefghijk", "racyCheckOk": True,
                "playbackContext": {"contentPlaybackContext":
                                    {"html5Preference": "HTML5_PREF_WANTS"}}}
        data, seen = self._capture_post(
            "WEB", body, [_http_error(400), {"ok": 2}])
        self.assertEqual(data, {"ok": 2})
        self.assertEqual(len(seen), 2)
        minimal = seen[1][2]
        self.assertNotIn("playbackContext", minimal)
        self.assertNotIn("visitorData", minimal["context"]["client"])
        self.assertEqual(minimal["videoId"], "abcdefghijk")

    def test_account_400_never_masks_anonymous_failure(self):
        blocked = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                         "reason": "Sign in to confirm you're not a bot"}}
        with patch.object(innertube, "_player", return_value=blocked), \
                patch.object(innertube, "_account_player",
                             side_effect=innertube.InnerTubeError(
                                 "InnerTube HTTP 400: Request contains an invalid argument.",
                                 "INNERTUBE_PROVIDER_BLOCKED")), \
                patch.object(innertube._auth, "access_token", return_value="tok"), \
                patch.object(innertube._auth, "has_cookie", return_value=False):
            with self.assertRaises(innertube.InnerTubeError) as ctx:
                innertube.get_stream("abcdefghijk", "audio")
        # The anonymous failure is the antibot block; the account
        # 400 must not replace it.
        self.assertEqual(ctx.exception.code, "INNERTUBE_PROVIDER_BLOCKED")

    def test_secondary_auth_never_masks_principal_error(self):
        # IOS/ANDROID demand sign-in routinely; their AUTH_REQUIRED
        # must not mask why VISIONOS/ANDROID_VR refused.
        bot = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                     "reason": "Sign in to confirm you're not a bot"}}
        sign_in = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                         "reason": "Sign in to confirm your age"}}
        by_client = {"VISIONOS": bot, "IOS_PRODUCER": bot,
                     "ANDROID_VR": bot,
                     "IOS": sign_in, "ANDROID": sign_in}
        with patch.object(innertube, "_player",
                          side_effect=lambda _id, client, **_kw: by_client[client]), \
                patch.object(innertube._auth, "access_token",
                             return_value=""):
            with self.assertRaises(innertube.InnerTubeError) as ctx:
                innertube.get_stream("abcdefghijk", "audio")
            with self.assertRaises(innertube.InnerTubeError) as by_format:
                innertube.get_stream_by_format("abcdefghijk", "140")
        self.assertEqual(ctx.exception.code, "INNERTUBE_PROVIDER_BLOCKED")
        self.assertEqual(by_format.exception.code,
                         "INNERTUBE_PROVIDER_BLOCKED")
        outcomes = [(a["client"], a["outcome"], a["reasonCategory"])
                    for a in ctx.exception.attempts]
        # Pass 1, then the second anonymous pass (rotated order)
        # before any account: same refusals, fresh identity.
        self.assertEqual(outcomes, [
            ("visionos", "INNERTUBE_PROVIDER_BLOCKED", "bot"),
            ("ios_producer", "INNERTUBE_PROVIDER_BLOCKED", "bot"),
            ("android_vr", "INNERTUBE_PROVIDER_BLOCKED", "bot"),
            ("ios", "INNERTUBE_AUTH_REQUIRED", "auth"),
            ("android", "INNERTUBE_AUTH_REQUIRED", "auth"),
            ("ios_producer", "INNERTUBE_PROVIDER_BLOCKED", "bot"),
            ("visionos", "INNERTUBE_PROVIDER_BLOCKED", "bot"),
            ("android_vr", "INNERTUBE_PROVIDER_BLOCKED", "bot"),
            ("ios", "INNERTUBE_AUTH_REQUIRED", "auth"),
            ("android", "INNERTUBE_AUTH_REQUIRED", "auth"),
            ("account", "account-skipped", "account")])

    def test_auth_reported_when_principals_also_demand_it(self):
        sign_in = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                         "reason": "Sign in to confirm your age"}}
        with patch.object(innertube, "_player", return_value=sign_in), \
                patch.object(innertube._auth, "access_token",
                             return_value=""):
            with self.assertRaises(innertube.InnerTubeError) as ctx:
                innertube.get_stream("abcdefghijk", "audio")
        self.assertEqual(ctx.exception.code, "INNERTUBE_AUTH_REQUIRED")

    def test_pick_extraction_error_secondary_auth_only(self):
        def error(code):
            return innertube.InnerTubeError(code, code)
        # Only secondary AUTH errors exist: AUTH is reported.
        picked = innertube._pick_extraction_error([
            (error("INNERTUBE_AUTH_REQUIRED"), "IOS", False),
            (error("INNERTUBE_AUTH_REQUIRED"), "ANDROID", False)])
        self.assertEqual(picked.code, "INNERTUBE_AUTH_REQUIRED")
        # Principal format error + secondary AUTH: format stands.
        picked = innertube._pick_extraction_error([
            (error("INNERTUBE_FORMAT_NOT_FOUND"), "VISIONOS", False),
            (error("INNERTUBE_AUTH_REQUIRED"), "IOS", False)])
        self.assertEqual(picked.code, "INNERTUBE_FORMAT_NOT_FOUND")
        # Account error alone still surfaces.
        picked = innertube._pick_extraction_error([
            (error("INNERTUBE_PROVIDER_BLOCKED"), "TVHTML5", True)])
        self.assertEqual(picked.code, "INNERTUBE_PROVIDER_BLOCKED")

    def test_second_anonymous_pass_before_account(self):
        # Bot refusal on pass 1: a fresh-identity anonymous pass
        # runs before the account reserve is spent, and its success
        # means the account never runs at all.
        blocked = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                         "reason": "Sign in to confirm you're not a bot"}}
        calls = []

        def fake_player(_id, client, fresh_identity=False, **_kwargs):
            calls.append((client, fresh_identity))
            return PLAYER if fresh_identity else blocked

        with patch.object(innertube, "_player", side_effect=fake_player), \
                patch.object(innertube, "_account_player") as account, \
                patch.object(innertube, "_url_status", return_value=(True, 200)), \
                patch.object(innertube._auth, "access_token",
                             return_value="tok"), \
                patch.object(innertube._auth, "web_session_snapshot",
                             return_value={"state": "connected"}):
            result = innertube.get_stream("abcdefghijk", "audio", "high")
        self.assertEqual(result["format_id"], "140")
        account.assert_not_called()
        self.assertEqual([fresh for _c, fresh in calls],
                         [False] * 5 + [True])
        self.assertEqual(calls[5][0], "IOS_PRODUCER")

    def test_network_refusal_also_gets_second_pass(self):
        calls = []

        def fake_player(_id, client, fresh_identity=False, **_kwargs):
            calls.append(fresh_identity)
            if not fresh_identity:
                raise innertube.InnerTubeError(
                    "InnerTube network error: URLError", "NETWORK_ERROR")
            return PLAYER

        with patch.object(innertube, "_player", side_effect=fake_player), \
                patch.object(innertube, "_url_status", return_value=(True, 200)), \
                patch.object(innertube._auth, "access_token",
                             return_value=""), \
                patch.object(innertube._auth, "web_session_snapshot",
                             return_value={"state": "disconnected"}):
            result = innertube.get_stream("abcdefghijk", "audio", "high")
        self.assertEqual(result["format_id"], "140")
        self.assertIn(True, calls)

    def test_prefetch_second_anonymous_pass_no_account(self):
        # Prefetch never spends the account, even with a connected
        # account available, but does get the second anonymous
        # pass inside its deadline.
        blocked = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                         "reason": "Sign in to confirm you're not a bot"}}
        calls = []

        def fake_player(_id, client, fresh_identity=False, **_kwargs):
            calls.append((client, fresh_identity))
            return blocked

        with patch.object(innertube, "_player", side_effect=fake_player), \
                patch.object(innertube, "_account_player") as account, \
                patch.object(innertube._auth, "access_token") as token, \
                patch.object(innertube._auth,
                             "web_session_snapshot") as snapshot:
            with self.assertRaises(innertube.InnerTubeError):
                innertube.get_stream("abcdefghijk", "audio", "high",
                                     purpose="prefetch")
        self.assertEqual(len(calls), 10)
        self.assertEqual([fresh for _c, fresh in calls],
                         [False] * 5 + [True] * 5)
        account.assert_not_called()
        token.assert_not_called()
        snapshot.assert_not_called()

    def test_expired_web_session_skipped_connected_used(self):
        blocked = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                         "reason": "Sign in to confirm your age"}}
        for state, account_calls in (("expired", 0), ("connected", 1)):
            with patch.object(innertube, "_player",
                              return_value=blocked), \
                    patch.object(innertube, "_account_player",
                                 return_value=PLAYER) as account, \
                    patch.object(innertube, "_url_status", return_value=(True, 200)), \
                    patch.object(innertube._auth, "access_token",
                                 return_value=""), \
                    patch.object(innertube._auth, "web_session_snapshot",
                                 return_value={"state": state}):
                if account_calls:
                    result = innertube.get_stream(
                        "abcdefghijk", "audio", "high")
                    self.assertEqual(result["format_id"], "140")
                    account.assert_called_once_with(
                        "abcdefghijk", "WEB", timeout=12.0)
                else:
                    with self.assertRaises(innertube.InnerTubeError):
                        innertube.get_stream("abcdefghijk", "audio",
                                             "high")
                    account.assert_not_called()

    def test_deferred_anonymous_candidate_never_spends_account(self):
        hls_only = {"playabilityStatus": {"status": "OK"},
                    "videoDetails": {"title": "Song",
                                     "lengthSeconds": "200"},
                    "streamingData": {"formats": [],
                                      "adaptiveFormats": [],
                                      "hlsManifestUrl":
                                          "https://rr1---sn-test.googlevideo.com/h.m3u8"}}
        blocked = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                         "reason": "Sign in to confirm you're not a bot"}}
        calls = []

        def fake_player(_id, client, fresh_identity=False, **_kwargs):
            calls.append(client)
            return hls_only if client == "VISIONOS" else blocked

        with patch.object(innertube, "_player", side_effect=fake_player), \
                patch.object(innertube, "_account_player") as account, \
                patch.object(innertube, "_url_status", return_value=(True, 200)), \
                patch.object(innertube._auth, "access_token",
                             return_value="tok"), \
                patch.object(innertube._auth, "web_session_snapshot",
                             return_value={"state": "connected"}):
            result = innertube.get_stream("abcdefghijk", "video",
                                          "1080p")
        self.assertEqual(result["format_id"], "hls")
        account.assert_not_called()
        self.assertEqual(calls, ["VISIONOS", "IOS_PRODUCER",
                                 "ANDROID_VR", "IOS", "ANDROID"])

    def test_final_error_has_no_raw_login_required_text(self):
        sign_in = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                         "reason": "Sign in to confirm your age"}}
        error = innertube._playability_error(sign_in)
        self.assertEqual(error.code, "INNERTUBE_AUTH_REQUIRED")
        self.assertNotIn("LOGIN_REQUIRED", str(error))
        self.assertNotIn("Sign in", str(error))
        with patch.object(innertube, "_player", return_value=sign_in), \
                patch.object(innertube._auth, "access_token",
                             return_value=""), \
                patch.object(innertube._auth, "web_session_snapshot",
                             return_value={"state": "disconnected"}):
            with self.assertRaises(innertube.InnerTubeError) as ctx:
                innertube.get_stream("abcdefghijk", "audio")
        self.assertNotIn("LOGIN_REQUIRED", str(ctx.exception))
        wrapped = stream._error(str(ctx.exception), ctx.exception)
        for field in ("error", "message", "originalError",
                      "providerError", "exceptionMessage"):
            self.assertNotIn("LOGIN_REQUIRED", wrapped[field])
        # Even a foreign message carrying the token is scrubbed.
        self.assertNotIn(
            "LOGIN_REQUIRED",
            stream._error("playability LOGIN_REQUIRED: sign in")["error"])

    def test_fresh_identity_mints_visitor_cpn_and_falls_back_host(self):
        # Second-pass mobile shape: minted visitor + cpn on the
        # alternate host first; a refusal there falls back to www.
        refused = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                         "reason": "Sign in"}}
        seen = []

        def fake_post(host, endpoint, client, body, **kwargs):
            seen.append((host, endpoint, dict(body),
                         kwargs.get("visitor_data", "")))
            if endpoint == "visitor_id":
                return {"responseContext": {
                    "visitorData": "Cgt" + "v" * 40}}
            return refused if host == "youtubei.googleapis.com" else PLAYER

        with patch.object(innertube, "_post", side_effect=fake_post):
            data = innertube._player("abcdefghijk", "ANDROID_VR",
                                     fresh_identity=True)
        self.assertEqual(data["videoDetails"]["title"], "Song")
        player_calls = [call for call in seen if call[1] == "player"]
        self.assertEqual([call[0] for call in player_calls],
                         ["youtubei.googleapis.com", "www.youtube.com"])
        for _host, _endpoint, body, visitor in player_calls:
            self.assertTrue(body["cpn"])
            self.assertTrue(visitor.startswith("Cgt"))
        self.assertTrue(data["_cpn"])

    def test_fresh_identity_network_fallback_host(self):
        def fake_post(host, endpoint, client, body, **kwargs):
            if endpoint == "visitor_id":
                raise innertube.InnerTubeError("net", "NETWORK_ERROR")
            if host == "youtubei.googleapis.com":
                raise innertube.InnerTubeError("net", "NETWORK_ERROR")
            return PLAYER

        with patch.object(innertube, "_post", side_effect=fake_post):
            data = innertube._player("abcdefghijk", "IOS",
                                     fresh_identity=True)
        self.assertEqual(data["videoDetails"]["title"], "Song")

    def test_music_videos_shelf_carries_omv_pairing(self):
        item = {"musicResponsiveListItemRenderer": {
            "overlay": {"musicItemThumbnailOverlayRenderer": {"content": {
                "musicPlayButtonRenderer": {"playNavigationEndpoint": {
                    "watchEndpoint": {
                        "videoId": "Dab4EENTW5I",
                        "watchEndpointMusicSupportedConfigs": {
                            "watchEndpointMusicConfig": {
                                "musicVideoType": "MUSIC_VIDEO_TYPE_OMV"}}}}}}}},
            "flexColumns": [
                {"musicResponsiveListItemFlexColumnRenderer":
                    {"text": {"runs": [{"text": "MIROH"}]}}},
                {"musicResponsiveListItemFlexColumnRenderer":
                    {"text": {"runs": [{"text": "Stray Kids \u2022 205 mi \u2022 4:18"}]}}},
            ],
            "thumbnail": {"musicThumbnailRenderer": {"thumbnail": {"thumbnails": []}}},
        }}
        with patch.object(innertube, "_post", return_value={"contents": [item]}), \
                patch.object(innertube, "_search_video_web", return_value=[]):
            tracks = innertube.search_video("Stray Kids MIROH official music video")
        self.assertEqual(tracks[0]["id"], "Dab4EENTW5I")
        self.assertEqual(tracks[0]["videoType"], "MUSIC_VIDEO_TYPE_OMV")
        self.assertEqual(tracks[0]["duration"], 258)
        self.assertEqual(tracks[0]["channel"], "Stray Kids")


class AccountRecommendationsTest(unittest.TestCase):
    """Connected-account recommendations: a TV/limited-input OAuth
    token is only accepted as TVHTML5 -- asking WEB_REMIX with it
    (the old home call) answers HTTP 400, so the section never
    appeared even though the account was connected."""

    def test_oauth_home_uses_tvhtml5_and_parses_tiles(self):
        tile = {"tileRenderer": {
            "onSelectCommand": {"watchEndpoint": {"videoId": "abcdefghijk"}},
            "title": {"runs": [{"text": "Song"}]},
            "subtitle": {"runs": [{"text": "Artist \u2022 1 mi"}]},
            "header": {"tileHeaderRenderer": {"thumbnail": {"thumbnails": [
                {"url": "https://img.example/x.jpg", "width": 320, "height": 180}]}}},
        }}
        calls = []
        def fake_post(host, endpoint, client, body, timeout=12, account_required=False, **kwargs):
            calls.append((host, client, body.get("browseId"), account_required))
            return {"contents": [tile]}
        def fake_meta(host, endpoint, client, body, timeout=12, account_required=False, **kwargs):
            return fake_post(host, endpoint, client, body, timeout, account_required), {"httpStatus": 200}
        with patch.object(innertube, "_post_with_metadata", side_effect=fake_meta), \
                patch.object(innertube._auth, "oauth_signed_in", return_value=True), \
                patch.object(innertube._auth, "web_session_snapshot", return_value={"state": "disconnected", "signedIn": False, "accountName": "", "avatarUrl": "", "connectedAt": 0, "lastValidatedAt": 0, "code": ""}), \
                patch.object(innertube._auth, "access_token", return_value="tok"):
            tracks = innertube.home_recommendations(30)
        self.assertEqual(calls[0][1], "TVHTML5")
        self.assertTrue(calls[0][3])
        self.assertEqual(tracks[0]["videoId"], "abcdefghijk")
        self.assertEqual(tracks[0]["artist"], "Artist")

    def test_oauth_home_falls_back_to_tv_feed(self):
        calls = []
        def fake_post(host, endpoint, client, body, timeout=12, account_required=False, **kwargs):
            calls.append(body.get("browseId"))
            if body.get("browseId") == "never":
                raise innertube.InnerTubeError("InnerTube HTTP 400", "INNERTUBE_PROVIDER_BLOCKED")
            return {"contents": [{"videoRenderer": {
                "videoId": "abcdefghijk",
                "title": {"runs": [{"text": "Song"}]},
                "shortBylineText": {"runs": [{"text": "Artist"}]},
                "lengthText": {"simpleText": "3:00"},
                "thumbnail": {"thumbnails": []}}}]}
        def fake_meta(host, endpoint, client, body, timeout=12, account_required=False, **kwargs):
            return fake_post(host, endpoint, client, body, timeout, account_required), {"httpStatus": 200}
        with patch.object(innertube, "_post_with_metadata", side_effect=fake_meta), \
                patch.object(innertube._auth, "oauth_signed_in", return_value=True), \
                patch.object(innertube._auth, "web_session_snapshot", return_value={"state": "disconnected", "signedIn": False, "accountName": "", "avatarUrl": "", "connectedAt": 0, "lastValidatedAt": 0, "code": ""}), \
                patch.object(innertube._auth, "access_token", return_value="tok"):
            tracks = innertube.home_recommendations(30)
        self.assertEqual(calls, ["FEwhat_to_watch"])
        self.assertEqual(tracks[0]["duration"], 180)

    def test_bearer_only_sent_as_tvhtml5(self):
        with patch.object(auth, "_access_token", return_value="tok"), \
                patch.object(auth, "cookie_headers", return_value={}):
            self.assertEqual(auth.auth_headers("https://www.youtube.com", "TVHTML5"),
                             {"Authorization": "Bearer tok"})
            self.assertEqual(auth.auth_headers("https://music.youtube.com", "WEB_REMIX"), {})
            self.assertEqual(auth.auth_headers("https://www.youtube.com", "WEB"), {})


class HistoryTest(unittest.TestCase):
    def test_watchtime_rt_covers_segment_after_recapture(self):
        innertube._TRACKING.clear()
        innertube._capture_tracking("abcdefghijk", {"playbackTracking": {
            "videostatsPlaybackUrl": {"baseUrl": "https://s.example/playback"},
            "videostatsWatchtimeUrl": {"baseUrl": "https://s.example/watchtime"}}},
            authenticated=True)
        sent = []
        with patch.object(innertube._auth, "access_token", return_value="tok"), \
                patch.object(innertube, "_tracking_get",
                             side_effect=lambda url, params: sent.append((url, params))):
            result = innertube.report_history("abcdefghijk", 60, 200, "paused")
        self.assertTrue(result["recorded"])
        watchtime = [params for url, params in sent if "watchtime" in url][0]
        self.assertEqual(watchtime["st"], "0.000")
        self.assertEqual(watchtime["et"], "60.000")
        self.assertGreaterEqual(float(watchtime["rt"]), 60.0)


class ProfileSessionTest(unittest.TestCase):
    """Google session files are per local profile: a new profile
    starts signed out even when the first one is connected."""

    def test_sessions_isolated_per_profile(self):
        import os
        import tempfile
        def fake_protect(raw, purpose):
            return b"TEST1" + bytes(b ^ 0x5A for b in raw)
        def fake_unprotect(stored, purpose):
            assert stored.startswith(b"TEST1")
            return bytes(b ^ 0x5A for b in stored[5:])
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"LOCALAPPDATA": tmp}), \
                    patch.object(auth, "_protect_bytes", side_effect=fake_protect), \
                    patch.object(auth, "_unprotect_bytes", side_effect=fake_unprotect):
                try:
                    auth.set_profile("principal")
                    auth._save_tokens({"access_token": "tok-a",
                                       "refresh_token": "ref-a",
                                       "expires_at": 9999999999})
                    self.assertTrue(auth.has_oauth_session())
                    # Legacy file name for the default profile.
                    self.assertTrue(auth._token_path().endswith("youtube-oauth.bin"))

                    auth.set_profile("p123abc")
                    self.assertFalse(auth.has_oauth_session())
                    self.assertEqual(auth.access_token(), "")
                    self.assertTrue(
                        auth._token_path().endswith("youtube-oauth-p123abc.bin"))

                    auth._save_tokens({"access_token": "tok-b",
                                       "refresh_token": "ref-b",
                                       "expires_at": 9999999999})
                    auth.set_profile("principal")
                    self.assertEqual(auth.access_token(), "tok-a")
                    auth.set_profile("p123abc")
                    self.assertEqual(auth.access_token(), "tok-b")
                    # Logout only clears the active profile.
                    auth.clear_all()
                    self.assertFalse(auth.has_oauth_session())
                    auth.set_profile("principal")
                    self.assertTrue(auth.has_oauth_session())
                finally:
                    auth.set_profile("principal")
                    auth._TOKENS = None
                    auth._WEB_SESSION = None


class AccountPlaylistsTest(unittest.TestCase):
    def test_oauth_library_playlists_tvhtml5(self):
        item = {"musicTwoRowItemRenderer": {
            "navigationEndpoint": {"browseEndpoint": {"browseId": "VLPLabc123"}},
            "title": {"runs": [{"text": "Minhas músicas"}]},
            "subtitle": {"runs": [{"text": "Playlist • 30 músicas"}]},
            "thumbnailRenderer": {"musicThumbnailRenderer": {"thumbnail": {"thumbnails": [
                {"url": "https://img.example/p.jpg", "width": 320, "height": 320}]}}}}}
        album = {"musicTwoRowItemRenderer": {
            "navigationEndpoint": {"browseEndpoint": {"browseId": "MPREb_album"}},
            "title": {"runs": [{"text": "Álbum"}]}, "subtitle": {"runs": [{"text": "Álbum"}]}}}
        calls = []
        def fake_post(host, endpoint, client, body, timeout=12, account_required=False, **kwargs):
            calls.append((client, body.get("browseId"), account_required))
            return {"contents": [item, album]}
        with patch.object(innertube, "_post", side_effect=fake_post), \
                patch.object(innertube._auth, "oauth_signed_in", return_value=True), \
                patch.object(innertube._auth, "has_cookie", return_value=False), \
                patch.object(innertube._auth, "access_token", return_value="tok"):
            playlists = innertube.account_playlists()
        self.assertEqual(calls[0], ("TVHTML5", "FEplaylist_aggregation", True))
        self.assertEqual(len(playlists), 1)
        self.assertEqual(playlists[0]["youtubePlaylistId"], "PLabc123")
        self.assertEqual(playlists[0]["trackCount"], 30)

    def test_signed_out_no_account_playlists(self):
        with patch.object(innertube._auth, "oauth_signed_in", return_value=False):
            self.assertEqual(innertube.account_playlists(), [])


class TokenAuditTest(unittest.TestCase):
    """Theoretical audit: the Google token must actually be used for
    recommendations/name/photo/history (not music search), and account surfaces must not
    silently degrade to anonymous shapes."""

    TILE = {"tileRenderer": {
        "onSelectCommand": {"watchEndpoint": {"videoId": "abcdefghijk"}},
        "title": {"runs": [{"text": "Song"}]},
        "subtitle": {"runs": [{"text": "Artist • 1 mi"}]},
        "header": {"tileHeaderRenderer": {"thumbnail": {"thumbnails": [
            {"url": "https://img.example/x.jpg", "width": 320, "height": 180}]}}},
    }}

    def test_oauth_music_search_never_runs_as_account_tvhtml5(self):
        # The token is for Home/playlists/name/photo/history and clip
        # search; music search stays YouTube Music WEB_REMIX even
        # with a token, and a generic TV tile is not a song.
        calls = []
        def fake_post(host, endpoint, client, body, timeout=12, account_required=False, **kwargs):
            calls.append((host, client, account_required,
                          kwargs.get("auth_mode")))
            return {"contents": [_music_item("abcdefghijk", "Song",
                                             "Artist \u2022 3:00")]}, \
                {"authenticated": False, "authProof": ""}
        with patch.object(innertube, "_post_with_metadata", side_effect=fake_post), \
                patch.object(innertube._auth, "access_token", return_value="tok"), \
                patch.object(innertube._auth, "has_cookie", return_value=False):
            tracks = innertube.search_music("song")
        self.assertEqual(calls, [("music.youtube.com", "WEB_REMIX",
                                  False, "none")])
        self.assertEqual(tracks[0]["resultType"], "song")
        self.assertFalse(innertube.last_search_info()["account"])

    def test_account_status_merges_partial_name_and_avatar(self):
        with patch.object(innertube._auth, "access_token", return_value="tok"), \
                patch.object(innertube._auth, "has_oauth_session", return_value=True), \
                patch.object(innertube, "_tv_account_profile",
                             return_value=("Real Channel", "")), \
                patch.object(innertube, "_oauth_profile",
                             return_value=("", "https://img.example/a.jpg")), \
                patch.object(innertube._auth, "has_cookie", return_value=False):
            status = innertube.account_status()
        self.assertEqual(status["accountName"], "Real Channel")
        self.assertEqual(status["avatarUrl"], "https://img.example/a.jpg")

    def test_get_stream_by_format_no_undefined_names(self):
        with patch.object(innertube, "_player", return_value=PLAYER), \
                patch.object(innertube, "_url_status", return_value=(True, 200)), \
                patch.object(innertube._auth, "access_token", return_value=""), \
                patch.object(innertube._auth, "has_cookie", return_value=False):
            result = innertube.get_stream_by_format("abcdefghijk", 140)
        self.assertEqual(result["format_id"], "140")

    def test_account_playlist_parses_tv_tiles(self):
        def fake_post(host, endpoint, client, body, timeout=12, account_required=False, **kwargs):
            return {"contents": [self.TILE]}
        with patch.object(innertube, "_post", side_effect=fake_post), \
                patch.object(innertube._auth, "oauth_signed_in", return_value=True), \
                patch.object(innertube._auth, "has_cookie", return_value=False), \
                patch.object(innertube._auth, "access_token", return_value="tok"):
            result = innertube.account_playlist("youtube:PLabc123")
        self.assertEqual(result["tracks"][0]["videoId"], "abcdefghijk")

    def test_history_recapture_only_matching_session_client(self):
        innertube._TRACKING.clear()
        clients = []
        def fake_account_player(video_id, client):
            clients.append(client)
            return {"playabilityStatus": {"status": "OK"},
                    "playbackTracking": {
                        "videostatsPlaybackUrl": {"baseUrl": "https://s.example/playback"},
                        "videostatsWatchtimeUrl": {"baseUrl": "https://s.example/watchtime"}}}
        with patch.object(innertube._auth, "oauth_signed_in", return_value=True), \
                patch.object(innertube._auth, "access_token", return_value="tok"), \
                patch.object(innertube, "_account_player",
                             side_effect=fake_account_player), \
                patch.object(innertube, "_tracking_get", return_value=None):
            result = innertube.report_history("abcdefghijk", 30, 200, "paused")
        self.assertEqual(clients, ["TVHTML5"])
        self.assertTrue(result["recorded"])

    LOCKUP = {"lockupViewModel": {
        "contentId": "abcdefghijk",
        "contentType": "LOCKUP_CONTENT_TYPE_MUSIC",
        "metadata": {"lockupMetadataViewModel": {
            "title": {"content": "Song"},
            "metadata": {"contentMetadataViewModel": {"metadataRows": [
                {"metadataParts": [{"text": {"content": "Artist"}}]}]}}}},
        "contentImage": {"thumbnailViewModel": {"image": {"sources": [
            {"url": "https://i.example/t.jpg", "width": 320, "height": 180}]}}}}}

    def test_home_parses_tv_lockups_and_skips_shorts(self):
        short = {"lockupViewModel": dict(self.LOCKUP["lockupViewModel"],
                 contentId="12345678901",
                 contentType="LOCKUP_CONTENT_TYPE_SHORTS")}
        tracks = innertube._home_tracks({"contents": [self.LOCKUP, short]}, 30)
        self.assertEqual([t["videoId"] for t in tracks], ["abcdefghijk"])
        self.assertEqual(tracks[0]["artist"], "Artist")

    def test_home_oauth_browses_tv_home_not_music_host(self):
        calls = []
        def fake_post(host, endpoint, client, body, timeout=12, account_required=False, **kwargs):
            calls.append((host, client, body.get("browseId")))
            return {"contents": [self.LOCKUP]}
        def fake_meta(host, endpoint, client, body, timeout=12, account_required=False, **kwargs):
            return fake_post(host, endpoint, client, body, timeout, account_required), {"httpStatus": 200}
        with patch.object(innertube, "_post_with_metadata", side_effect=fake_meta), \
                patch.object(innertube._auth, "oauth_signed_in", return_value=True), \
                patch.object(innertube._auth, "web_session_snapshot", return_value={"state": "disconnected", "signedIn": False, "accountName": "", "avatarUrl": "", "connectedAt": 0, "lastValidatedAt": 0, "code": ""}), \
                patch.object(innertube._auth, "access_token", return_value="tok"):
            tracks = innertube.home_recommendations(30)
        self.assertEqual(calls, [("www.youtube.com", "TVHTML5", "FEwhat_to_watch")])
        self.assertEqual(len(tracks), 1)

    def test_account_history_music_only(self):
        video = {"lockupViewModel": dict(self.LOCKUP["lockupViewModel"],
                 contentId="12345678901",
                 contentType="LOCKUP_CONTENT_TYPE_VIDEO")}
        def fake_post(host, endpoint, client, body, timeout=12, account_required=False, **kwargs):
            self.assertEqual(body.get("browseId"), "FEhistory")
            return {"contents": [self.LOCKUP, video, self.TILE]}
        with patch.object(innertube, "_post", side_effect=fake_post), \
                patch.object(innertube._auth, "oauth_signed_in", return_value=True), \
                patch.object(innertube._auth, "has_cookie", return_value=False), \
                patch.object(innertube._auth, "access_token", return_value="tok"):
            tracks = innertube.account_history(50)
        self.assertEqual([t["videoId"] for t in tracks], ["abcdefghijk"])



class HomeShelvesTest(unittest.TestCase):
    """Whole Home shelf by shelf: titles/order as delivered."""

    @staticmethod
    def _song(video_id, title):
        return {"musicTwoRowItemRenderer": {
            "title": {"runs": [{"text": title}]},
            "subtitle": {"runs": [{"text": "Música • Artist"}]},
            "navigationEndpoint": {"watchEndpoint": {
                "videoId": video_id,
                "watchEndpointMusicSupportedConfigs": {
                    "watchEndpointMusicConfig": {
                        "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"}}}},
            "thumbnailRenderer": {"musicThumbnailRenderer": {
                "thumbnail": {"thumbnails": []}}},
        }}

    @staticmethod
    def _shelf(title, contents):
        return {"musicCarouselShelfRenderer": {
            "header": {"musicCarouselShelfBasicHeaderRenderer": {
                "title": {"runs": [{"text": title}]}}},
            "contents": contents,
        }}

    def _home(self):
        album = {"musicTwoRowItemRenderer": {
            "title": {"runs": [{"text": "Album X"}]},
            "subtitle": {"runs": [{"text": "Álbum • Artist • 2024"}]},
            "navigationEndpoint": {"browseEndpoint": {
                "browseId": "MPREb_album"}},
            "overlay": {"musicItemThumbnailOverlayRenderer": {
                "content": {"musicPlayButtonRenderer": {
                    "playNavigationEndpoint": {"watchEndpoint": {
                        "videoId": "12345678901",
                        "playlistId": "OLAK5uy_album"}}}}}},
            "thumbnailRenderer": {"musicThumbnailRenderer": {
                "thumbnail": {"thumbnails": []}}},
        }}
        artist = {"musicTwoRowItemRenderer": {
            "title": {"runs": [{"text": "Artist"}]},
            "subtitle": {"runs": [{"text": "Artista"}]},
            "navigationEndpoint": {"browseEndpoint": {
                "browseId": "UCartistchannel"}},
            "thumbnailRenderer": {"musicThumbnailRenderer": {
                "thumbnail": {"thumbnails": []}}},
        }}
        dead = {"musicTwoRowItemRenderer": {
            "title": {"runs": [{"text": "Podcast"}]},
            "subtitle": {"runs": [{"text": "Podcast"}]},
            "navigationEndpoint": {"browseEndpoint": {
                "browseId": "MPSPpodcast"}},
        }}
        return {"contents": {"sectionListRenderer": {"contents": [
            self._shelf("Favoritos antigos",
                        [self._song("aaaaaaaaaaa", "Old")]),
            self._shelf("Ouvir de novo",
                        [self._song("bbbbbbbbbbb", "Again")]),
            self._shelf("Álbuns para você", [album, artist, dead]),
            self._shelf("Vazia", [dead]),
        ], "continuations": [{"nextContinuationData": {
            "continuation": "tok2"}}]}}}

    def test_shelves_keep_titles_order_and_tappable_kinds(self):
        shelves = innertube._home_shelves(self._home(), 30)
        self.assertEqual([s["title"] for s in shelves],
                         ["Favoritos antigos", "Ouvir de novo",
                          "Álbuns para você"])
        self.assertEqual(shelves[1]["items"][0]["kind"], "song")
        self.assertEqual(shelves[1]["items"][0]["videoId"],
                         "bbbbbbbbbbb")
        kinds = [(i["kind"], i.get("playlistId") or i["id"])
                 for i in shelves[2]["items"]]
        self.assertEqual(kinds, [("playlist", "OLAK5uy_album"),
                                 ("artist", "UCartistchannel")])

    def test_shelf_cards_carry_artwork_aspect(self):
        # Video thumbnails are 16:9, album art square: the UI sizes
        # each shelf from this instead of letterboxing video covers
        # in a square box (grey band, Davi 0.6.1 photo).
        video = self._song("ccccccccccc", "Clip")
        renderer = video["musicTwoRowItemRenderer"]
        renderer["navigationEndpoint"]["watchEndpoint"][
            "watchEndpointMusicSupportedConfigs"][
            "watchEndpointMusicConfig"]["musicVideoType"] = \
            "MUSIC_VIDEO_TYPE_OMV"
        renderer["thumbnailRenderer"]["musicThumbnailRenderer"][
            "thumbnail"]["thumbnails"] = [
                {"url": "https://i.ytimg.com/vi/x/hq.jpg",
                 "width": 480, "height": 270}]
        home = {"contents": {"sectionListRenderer": {"contents": [
            self._shelf("Favoritos antigos", [video]),
            self._shelf("Ouvir de novo",
                        [self._song("bbbbbbbbbbb", "Again")]),
        ]}}}
        shelves = innertube._home_shelves(home, 30)
        self.assertAlmostEqual(
            shelves[0]["items"][0]["artworkAspect"], 16 / 9, places=3)
        self.assertEqual(shelves[1]["items"][0]["artworkAspect"], 0)

    def test_flat_tracks_prefer_listen_again_over_first_shelf(self):
        tracks, kind = innertube._home_tracks_with_shelf(
            self._home(), 30)
        self.assertEqual(kind, "listen-again")
        self.assertEqual([t["videoId"] for t in tracks],
                         ["bbbbbbbbbbb"])

    def test_no_listen_again_falls_back_document_order(self):
        data = {"contents": [self._shelf(
            "Favoritos antigos", [self._song("aaaaaaaaaaa", "Old")])]}
        tracks, kind = innertube._home_tracks_with_shelf(data, 30)
        self.assertEqual(kind, "document-order")
        self.assertEqual([t["videoId"] for t in tracks],
                         ["aaaaaaaaaaa"])

    def _home_result_counting_collections(self, data):
        """home_recommendations_result + whole-response collects.

        Shelf cards collect single entries (limit 1); a
        document-order/listen-again collection over a page or
        shelf carries the page limit (30). Counting the latter
        pins the duplicate-collection CPU fix.
        """
        real_collect = innertube._collect_home_tracks
        page_collects = []

        def counting_collect(node, limit):
            if limit == 30:
                page_collects.append(node)
            return real_collect(node, limit)

        snap = {"state": "connected", "signedIn": True,
                "accountName": "Davi", "avatarUrl": "",
                "connectedAt": 0, "lastValidatedAt": 0, "code": ""}
        with patch.object(innertube, "_post_with_metadata",
                          return_value=(data, {"httpStatus": 200})), \
                patch.object(innertube, "_collect_home_tracks",
                             side_effect=counting_collect), \
                patch.object(innertube._auth, "web_session_snapshot",
                             return_value=snap), \
                patch.object(innertube._auth, "access_token",
                             return_value=""):
            result = innertube.home_recommendations_result(30)
        return result, page_collects

    def test_shelf_songs_skip_document_order_collection(self):
        # No Listen again, but shelves carry songs: probing for
        # Listen again must not collect the page in document
        # order only to discard it for the shelf songs.
        data = {"contents": {"sectionListRenderer": {"contents": [
            self._shelf("Favoritos antigos",
                        [self._song("aaaaaaaaaaa", "Old")]),
        ]}}}
        result, page_collects = \
            self._home_result_counting_collections(data)
        self.assertEqual([t["videoId"] for t in result["tracks"]],
                         ["aaaaaaaaaaa"])
        self.assertEqual(result["diagnostics"]["shelf"], "shelves")
        self.assertEqual(page_collects, [])

    def test_document_order_fallback_collects_each_page_once(self):
        # No shelves at all (TV shape): the document-order
        # fallback runs exactly once per page, not once in the
        # Listen again probe and again in the fallback.
        data = {"contents": [self._song("aaaaaaaaaaa", "Old")]}
        result, page_collects = \
            self._home_result_counting_collections(data)
        self.assertEqual([t["videoId"] for t in result["tracks"]],
                         ["aaaaaaaaaaa"])
        self.assertEqual(result["diagnostics"]["shelf"],
                         "document-order")
        self.assertEqual(len(page_collects), 1)

    def test_home_result_follows_shelf_continuation(self):
        page2 = {"continuationContents": {
            "sectionListContinuation": {"contents": [
                self._shelf("Descobrir",
                            [self._song("ccccccccccc", "New")])]}}}
        calls = []

        def fake_meta(host, endpoint, client, body, **kwargs):
            calls.append(body)
            if body.get("continuation"):
                return page2, {"httpStatus": 200}
            return self._home(), {"httpStatus": 200}

        snap = {"state": "connected", "signedIn": True,
                "accountName": "Davi", "avatarUrl": "",
                "connectedAt": 0, "lastValidatedAt": 0, "code": ""}
        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta), \
                patch.object(innertube._auth, "web_session_snapshot",
                             return_value=snap), \
                patch.object(innertube._auth, "access_token",
                             return_value=""):
            result = innertube.home_recommendations_result(30)
        self.assertEqual([s["title"] for s in result["shelves"]],
                         ["Favoritos antigos", "Ouvir de novo",
                          "Álbuns para você", "Descobrir"])
        self.assertEqual(result["diagnostics"]["shelf"],
                         "listen-again")
        self.assertEqual(result["diagnostics"]["shelfCount"], 4)
        self.assertEqual(
            result["diagnostics"]["attempts"][0]["pages"], 2)
        self.assertEqual([t["videoId"] for t in result["tracks"]],
                         ["bbbbbbbbbbb"])

    @staticmethod
    def _playlist_card(playlist_id, title):
        return {"musicTwoRowItemRenderer": {
            "title": {"runs": [{"text": title}]},
            "subtitle": {"runs": [{"text": "Playlist • YouTube Music"}]},
            "navigationEndpoint": {"browseEndpoint": {
                "browseId": playlist_id}},
            "overlay": {"musicItemThumbnailOverlayRenderer": {
                "content": {"musicPlayButtonRenderer": {
                    "playNavigationEndpoint": {"watchEndpoint": {
                        "videoId": "12345678901",
                        "playlistId": playlist_id}}}}}},
            "thumbnailRenderer": {"musicThumbnailRenderer": {
                "thumbnail": {"thumbnails": []}}},
        }}

    def _anonymous_home(self, page1, page2):
        calls = []

        def fake_meta(host, endpoint, client, body, **kwargs):
            calls.append((body, kwargs))
            if body.get("continuation"):
                return page2, {"httpStatus": 200}
            return page1, {"httpStatus": 200}

        snap = {"state": "disconnected", "signedIn": False,
                "accountName": "", "avatarUrl": "",
                "connectedAt": 0, "lastValidatedAt": 0, "code": ""}
        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta), \
                patch.object(innertube._auth, "web_session_snapshot",
                             return_value=snap), \
                patch.object(innertube._auth, "access_token",
                             return_value=""):
            result = innertube.home_recommendations_result(30)
        return result, calls

    def test_anonymous_playlist_only_first_page_songs_in_continuation(self):
        # The anonymous home can open with playlist cards only; the
        # songs arrive in continuation shelves. Flat tracks must
        # come from those shelves (deduped, server order), not stay
        # at zero from the first page alone.
        page1 = {"contents": {"sectionListRenderer": {"contents": [
            self._shelf("Playlists para você", [
                self._playlist_card("PLaaaaaaaaaaaa", "Mix A"),
                self._playlist_card("PLbbbbbbbbbbbb", "Mix B")]),
        ], "continuations": [{"nextContinuationData": {
            "continuation": "tok2"}}]}}}
        page2 = {"continuationContents": {
            "sectionListContinuation": {"contents": [
                self._shelf("Músicas em alta", [
                    self._song("ccccccccccc", "New"),
                    self._song("ddddddddddd", "Hot")]),
                self._shelf("Descobrir", [
                    self._song("ccccccccccc", "New again"),
                    self._song("eeeeeeeeeee", "Fresh")]),
            ]}}}
        result, calls = self._anonymous_home(page1, page2)
        self.assertEqual([t["videoId"] for t in result["tracks"]],
                         ["ccccccccccc", "ddddddddddd", "eeeeeeeeeee"])
        self.assertEqual([s["title"] for s in result["shelves"]],
                         ["Playlists para você", "Músicas em alta",
                          "Descobrir"])
        diag = result["diagnostics"]
        self.assertEqual(diag["source"], "anonymous-music")
        self.assertEqual(diag["shelf"], "shelves")
        self.assertEqual(diag["shelfCount"], 3)
        self.assertEqual(diag["shelfItemCount"], 6)
        self.assertEqual(diag["shelfSongCount"], 4)
        self.assertEqual(diag["attempts"][0]["pages"], 2)
        # Anonymous stays anonymous on both pages: no account
        # required, no auth mode, so nothing lands in any history.
        for _body, kwargs in calls:
            self.assertFalse(kwargs.get("account_required"))
            self.assertEqual(kwargs.get("auth_mode"), "none")

    def test_listen_again_in_continuation_still_wins(self):
        page1 = {"contents": {"sectionListRenderer": {"contents": [
            self._shelf("Playlists para você", [
                self._playlist_card("PLaaaaaaaaaaaa", "Mix A")]),
        ], "continuations": [{"nextContinuationData": {
            "continuation": "tok2"}}]}}}
        page2 = {"continuationContents": {
            "sectionListContinuation": {"contents": [
                self._shelf("Músicas em alta", [
                    self._song("ccccccccccc", "New")]),
                self._shelf("Ouvir de novo", [
                    self._song("bbbbbbbbbbb", "Again")]),
            ]}}}
        result, _calls = self._anonymous_home(page1, page2)
        self.assertEqual([t["videoId"] for t in result["tracks"]],
                         ["bbbbbbbbbbb"])
        self.assertEqual(result["diagnostics"]["shelf"],
                         "listen-again")


class VisionosPlayerHostTest(unittest.TestCase):
    """The clip depends on VISIONOS HLS: other anonymous clients answer
    adaptive-only/ciphered/LOGIN_REQUIRED. Its large player body can
    arrive truncated from youtubei.googleapis.com via urllib, so www
    is tried first and a truncated/refused host falls through."""

    VISITOR = {"responseContext": {"visitorData": "Cgt" + "x" * 40}}
    OK_HLS = {"playabilityStatus": {"status": "OK"},
              "streamingData": {"adaptiveFormats": [],
                                "hlsManifestUrl": "https://rr1---sn-test.googlevideo.com/h.m3u8"}}
    REFUSED = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                     "reason": "Sign in to confirm"}}

    def _run(self, player_side_effect):
        urls = []
        def fake_urlopen(request, timeout=None):
            url = request.full_url
            urls.append(url)
            if "visitor_id" in url:
                return _FakeResponse(self.VISITOR)
            result = player_side_effect.pop(0)
            if isinstance(result, Exception):
                raise result
            return _FakeResponse(result)
        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            data = innertube._visionos_player("abcdefghijk")
        return data, urls

    def test_www_first_and_hls_returned(self):
        data, urls = self._run([self.OK_HLS])
        self.assertTrue(data["streamingData"]["hlsManifestUrl"])
        player_urls = [u for u in urls if "/player" in u]
        self.assertEqual(len(player_urls), 1)
        self.assertIn("www.youtube.com", player_urls[0])

    def test_truncated_www_falls_through_to_googleapis(self):
        import http.client
        data, urls = self._run([http.client.IncompleteRead(b"x" * 10),
                                self.OK_HLS])
        self.assertTrue(data["streamingData"]["hlsManifestUrl"])
        player_urls = [u for u in urls if "/player" in u]
        self.assertIn("www.youtube.com", player_urls[0])
        self.assertIn("youtubei.googleapis.com", player_urls[1])

    def test_refused_www_falls_through_to_googleapis(self):
        data, _ = self._run([self.REFUSED, self.OK_HLS])
        self.assertTrue(data["streamingData"]["hlsManifestUrl"])

    def test_gzip_body_is_decompressed(self):
        import gzip as gzip_module
        class GzipResponse(_FakeResponse):
            def __init__(self, payload):
                self._body = gzip_module.compress(json.dumps(payload).encode())
                self.headers = {"Content-Encoding": "gzip"}
        self.assertEqual(innertube._read_json(GzipResponse({"a": 1})), {"a": 1})

    def test_extraction_attempts_are_reported(self):
        hls_only = {"playabilityStatus": {"status": "OK"},
                    "videoDetails": {"title": "Song", "lengthSeconds": "200"},
                    "streamingData": {"formats": [], "adaptiveFormats": [],
                                      "hlsManifestUrl": "https://rr1---sn-test.googlevideo.com/h.m3u8"}}
        blocked = {"playabilityStatus": {"status": "LOGIN_REQUIRED",
                                         "reason": "Sign in"}}
        with patch.object(innertube, "_player",
                          side_effect=[hls_only, blocked, blocked, blocked, blocked]), \
                patch.object(innertube, "_url_status", return_value=(True, 200)), \
                patch.object(innertube._auth, "access_token", return_value=""), \
                patch.object(innertube._auth, "has_cookie", return_value=False):
            result = innertube.get_stream("abcdefghijk", "video", "1080p")
        self.assertEqual(result["format_id"], "hls")
        outcomes = [(a["client"], a["outcome"])
                    for a in result["extraction_attempts"]]
        self.assertEqual(outcomes[0], ("visionos", "deferred"))
        self.assertEqual(outcomes[-1], ("visionos", "deferred-used"))



class YouTubeRecommendationSourceTests(unittest.TestCase):
    def _next_data(self):
        def compact(video_id, title, artist):
            return {"compactVideoRenderer": {
                "videoId": video_id,
                "title": {"runs": [{"text": title}]},
                "longBylineText": {"runs": [{"text": artist}]},
                "lengthText": {"runs": [{"text": "3:00"}]},
                "thumbnail": {"thumbnails": [
                    {"url": "https://i.ytimg.com/x.jpg",
                     "width": 336, "height": 188}]},
                "navigationEndpoint": {"watchEndpoint": {
                    "videoId": video_id}}}}
        return {"contents": {"twoColumnWatchNextResults": {
            "secondaryResults": {"secondaryResults": {"results": [
                compact("AAAAAAAAAAA", "Song One", "Artist A"),
                compact("BBBBBBBBBBB", "Song Two", "Artist B"),
                {"continuationItemRenderer": {
                    "continuationEndpoint": {
                        "continuationCommand": {"token": "tok123"}}}},
            ]}}}}}

    def test_parse_preserves_order_and_continuation(self):
        tracks, token = innertube._youtube_next_tracks(self._next_data())
        self.assertEqual([t["videoId"] for t in tracks],
                         ["AAAAAAAAAAA", "BBBBBBBBBBB"])
        self.assertEqual(tracks[0]["artist"], "Artist A")
        self.assertEqual(token, "tok123")

    def test_context_choice_validated(self):
        ctx = innertube._validate_queue_context(
            {"recommendationSource": "youtube"})
        self.assertEqual(ctx["recommendationSource"], "youtube")
        ctx = innertube._validate_queue_context(
            {"recommendationSource": "spotify"})
        self.assertNotIn("recommendationSource", ctx)

    def test_radio_queue_youtube_uses_web_client_and_label(self):
        meta = {"httpStatus": 200, "authProof": "sapisid",
                "authenticated": True}
        with patch.object(innertube._auth, "web_session_snapshot",
                          return_value={"state": "connected"}), \
             patch.object(innertube, "_post_with_metadata",
                          return_value=(self._next_data(), dict(meta))) as post:
            result = innertube.radio_queue(
                "CCCCCCCCCCC", limit=2, reset=True,
                context={"recommendationSource": "youtube"})
        host, endpoint, client = post.call_args.args[:3]
        self.assertEqual((host, endpoint, client),
                         ("www.youtube.com", "next", "WEB"))
        self.assertEqual(post.call_args.args[3]["playlistId"],
                         "RDCCCCCCCCCCC")
        self.assertEqual(result["diagnostics"]["source"], "web-youtube")
        self.assertEqual([t["videoId"] for t in result["tracks"]],
                         ["AAAAAAAAAAA", "BBBBBBBBBBB"])

    def test_artist_hero_thumbnail_survives_shelf_parsing(self):
        # Regression (Davi 2026-12-26): shelf parsing reused the
        # header `thumbs` name, so the banner vanished / showed the
        # last album cover instead of the artist hero photo.
        def thumb(url, width):
            return {"musicThumbnailRenderer": {"thumbnail": {
                "thumbnails": [{"url": url, "width": width}]}}}
        payload = {"contents": [
            {"musicImmersiveHeaderRenderer": {
                "title": {"runs": [{"text": "Stray Kids"}]},
                "thumbnail": thumb("https://img/hero.jpg", 1920),
            }},
            {"musicCarouselShelfRenderer": {
                "header": {"musicCarouselShelfBasicHeaderRenderer": {
                    "title": {"runs": [{"text": "Álbuns"}]}}},
                "contents": [{"musicTwoRowItemRenderer": {
                    "title": {"runs": [{"text": "ATE"}]},
                    "navigationEndpoint": {"browseEndpoint": {
                        "browseId": "MPREb_album"}},
                    "thumbnailRenderer": thumb(
                        "https://img/album.jpg", 544),
                }}],
            }},
        ]}
        with patch.object(innertube, "_post", return_value=payload):
            result = innertube.artist_page(
                "Stray Kids", "UCxxxxxxxxxxxxxxxxxxxxxx")
        self.assertTrue(result["success"])
        self.assertEqual(result["artist"]["thumbnail"],
                         "https://img/hero.jpg")
        self.assertEqual(result["albums"][0]["thumbnail"],
                         "https://img/album.jpg")

    def test_artist_banner_prefers_wide_photo_and_reports_aspect(self):
        # Davi 2026-12-27: banner incomplete / not full. A square
        # foreground avatar larger than the wide banner photo must
        # not win, and the aspect must reach the UI so the hero
        # can show the complete image instead of cropping it.
        def thumb(url, width, height):
            return {"musicThumbnailRenderer": {"thumbnail": {
                "thumbnails": [{"url": url, "width": width,
                                "height": height}]}}}
        payload = {"contents": [
            {"musicVisualHeaderRenderer": {
                "title": {"runs": [{"text": "Stray Kids"}]},
                "foregroundThumbnail": thumb(
                    "https://img/avatar.jpg", 1080, 1080),
                "backgroundThumbnail": thumb(
                    "https://img/banner.jpg", 1920, 800),
            }},
        ]}
        with patch.object(innertube, "_post", return_value=payload):
            result = innertube.artist_page(
                "Stray Kids", "UCxxxxxxxxxxxxxxxxxxxxxx")
        self.assertTrue(result["success"])
        self.assertEqual(result["artist"]["thumbnail"],
                         "https://img/banner.jpg")
        self.assertEqual(result["artist"]["thumbnailWidth"], 1920)
        self.assertEqual(result["artist"]["thumbnailHeight"], 800)
        self.assertEqual(result["artist"]["thumbnailAspect"], 2.4)

    def test_artist_banner_survives_malformed_thumbnail_dims(self):
        # Non-numeric width/height (and non-dict header shapes)
        # must not crash artist_page: the malformed wide entry
        # counts as unknown aspect, the square avatar with
        # numeric-string dims still wins and reports its size.
        def thumb(url, width, height):
            return {"musicThumbnailRenderer": {"thumbnail": {
                "thumbnails": [{"url": url, "width": width,
                                "height": height}]}}}
        payload = {"contents": [
            {"musicVisualHeaderRenderer": {
                "title": {"runs": [{"text": "Stray Kids"}]},
                "thumbnail": "not-a-dict",
                "backgroundThumbnail": {"musicThumbnailRenderer": {
                    "thumbnail": {"thumbnails": "not-a-list"}}},
                "bannerThumbnail": thumb(
                    "https://img/banner.jpg", "1920px", []),
                "foregroundThumbnail": thumb(
                    "https://img/avatar.jpg", "1080", 1080.0),
            }},
        ]}
        with patch.object(innertube, "_post", return_value=payload):
            result = innertube.artist_page(
                "Stray Kids", "UCxxxxxxxxxxxxxxxxxxxxxx")
        self.assertTrue(result["success"])
        self.assertEqual(result["artist"]["thumbnail"],
                         "https://img/avatar.jpg")
        self.assertEqual(result["artist"]["thumbnailWidth"], 1080)
        self.assertEqual(result["artist"]["thumbnailHeight"], 1080)
        self.assertEqual(result["artist"]["thumbnailAspect"], 1.0)

    def test_artist_top_tracks_are_studio_audio_only(self):
        # Davi 2026-12-31: artist page mixed videoclip + audio of
        # the same song. Principais faixas keeps proven ATV only;
        # the OMV belongs to the Vídeos shelf.
        payload = {"contents": [
            {"musicImmersiveHeaderRenderer": {
                "title": {"runs": [{"text": "BTS"}]}}},
            _music_item("aaaaaaaaaaa", "Dynamite",
                        "Música • BTS • 3:19", "MUSIC_VIDEO_TYPE_ATV"),
            _music_item("bbbbbbbbbbb", "Dynamite (Official MV)",
                        "Vídeo • BTS • 3:44", "MUSIC_VIDEO_TYPE_OMV"),
            _music_item("ccccccccccc", "Butter",
                        "Música • BTS • 2:44", None),
        ]}
        with patch.object(innertube, "_post", return_value=payload):
            result = innertube.artist_page(
                "BTS", "UCxxxxxxxxxxxxxxxxxxxxxx")
        self.assertTrue(result["success"])
        self.assertEqual([t["videoId"] for t in result["tracks"]],
                         ["aaaaaaaaaaa"])


class AlternateAndDeadlineTest(unittest.TestCase):
    def test_alternate_is_truly_different_from_previous(self):
        # First alternate extraction lands on IOS_PRODUCER; the next
        # alternate (recovery) must not re-mint that exact
        # client+format when another client can serve it.
        calls = []

        def fake_player(_id, client, **_kwargs):
            calls.append(client)
            return PLAYER

        with patch.object(innertube, "_player", side_effect=fake_player), \
                patch.object(innertube, "_url_status",
                             return_value=(True, 200)), \
                patch.object(innertube._auth, "access_token",
                             return_value=""):
            first = innertube.get_stream(
                "alt12345678", "audio", "high", alternate_first=True)
            second = innertube.get_stream(
                "alt12345678", "audio", "high", alternate_first=True)
        self.assertEqual(first["player_client"], "ios_producer")
        # The refused format is excluded, so the recovery is a
        # genuinely different route (opus instead of the AAC that
        # took the 403), never the same client+format re-minted.
        self.assertNotEqual(second["format_id"], first["format_id"])

    def test_cancelled_extraction_is_specific(self):
        with patch.object(innertube, "_player", return_value=PLAYER):
            with self.assertRaises(innertube.InnerTubeError) as ctx:
                innertube.get_stream(
                    "abcdefghijk", "audio", cancelled=lambda: True)
        self.assertEqual(ctx.exception.code, "CANCELLED")
        result = stream._error(str(ctx.exception), ctx.exception)
        self.assertTrue(result["cancelled"])

    def test_recovery_error_keeps_http_status(self):
        # Status only in the message text still surfaces.
        wrapped = stream._error(
            "CDN recusou o download do áudio (HTTP 429)")
        self.assertEqual(wrapped["httpStatus"], 429)
        self.assertEqual(wrapped["code"], "INNERTUBE_PROVIDER_BLOCKED")
        failure = innertube.InnerTubeError(
            "InnerTube network error: URLError", "NETWORK_ERROR",
            http_status=403)
        with patch.object(stream, "get_audio_stream_url",
                          side_effect=failure):
            result = main.request("audio_stream", json.dumps(
                {"url": "https://youtu.be/abcdefghijk"}))
        self.assertEqual(result["httpStatus"], 403)

if __name__ == "__main__":
    unittest.main()
