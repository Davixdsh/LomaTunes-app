"""Web-session contract: jar, protected storage, OAuth separation,
home/radio scope, expiry layers and log redaction. Synthetic only;
real login/home/queue can only be proven on Davi's account."""
import json
import os
import pathlib
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "LomaTunes-app-for-Windows/python"))
from ytdlp import auth, innertube, main

SECRET = "synthetic-session-value-12345"
COOKIES = [
    {"name": "SAPISID", "value": SECRET, "domain": ".youtube.com",
     "path": "/", "secure": True, "httpOnly": True},
    {"name": "__Secure-3PAPISID", "value": SECRET + "-3p",
     "domain": ".youtube.com", "path": "/", "secure": True,
     "httpOnly": True},
    {"name": "SID", "value": SECRET + "-sid", "domain": ".google.com",
     "path": "/", "secure": True, "httpOnly": True},
    {"name": "EVIL", "value": "x", "domain": ".example.com", "path": "/"},
]


def fake_protect(raw, purpose):
    return b"TEST1" + bytes(b ^ 0x5A for b in raw)


def fake_unprotect(stored, purpose):
    assert stored.startswith(b"TEST1")
    return bytes(b ^ 0x5A for b in stored[5:])


class WebSessionBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {"LOCALAPPDATA": self.tmp.name})
        self.env.start()
        self.protect = patch.object(auth, "_protect_bytes",
                                    side_effect=fake_protect)
        self.unprotect = patch.object(auth, "_unprotect_bytes",
                                      side_effect=fake_unprotect)
        self.protect.start()
        self.unprotect.start()
        auth.set_profile("principal")
        innertube._RADIO_BUFFERS.clear()

    def tearDown(self):
        auth.set_profile("principal")
        auth._WEB_SESSION = None
        auth._TOKENS = None
        self.unprotect.stop()
        self.protect.stop()
        self.env.stop()
        self.tmp.cleanup()

    def connect(self, profile="principal", name="Conta Teste"):
        begin = auth.begin_web_capture(profile)
        self.assertTrue(begin["success"], begin)
        result = auth.commit_web_session(
            COOKIES, {"name": name, "avatarUrl": "https://img.example/a.jpg"},
            profile, begin["generation"])
        self.assertTrue(result["success"], result)
        return result


class JarAndStorageTest(WebSessionBase):
    def test_stored_file_never_contains_session_values(self):
        self.connect()
        stored = pathlib.Path(auth._path()).read_bytes()
        self.assertNotIn(SECRET.encode(), stored)
        self.assertNotIn(b"SAPISID", stored)
        snapshot = auth.web_session_snapshot()
        self.assertTrue(snapshot["signedIn"])
        self.assertNotIn(SECRET, json.dumps(snapshot))

    def test_jar_scoped_by_domain_and_rejects_foreign(self):
        self.connect()
        headers = auth.cookie_headers("https://music.youtube.com",
                                      "music.youtube.com")
        self.assertIn("SAPISID=", headers["Cookie"])
        self.assertIn("SAPISIDHASH", headers["Authorization"])
        self.assertNotIn("EVIL", headers["Cookie"])
        google = auth.cookie_headers("https://accounts.google.com",
                                     "accounts.google.com")
        self.assertIn("SID=", google["Cookie"])
        self.assertNotIn("SAPISID=", google["Cookie"])

    def test_web_session_only_for_home_queue_purpose(self):
        self.connect()
        self.assertEqual(
            auth.auth_headers("https://music.youtube.com", "WEB_REMIX"), {})
        web = auth.auth_headers("https://music.youtube.com", "WEB_REMIX",
                                purpose="web")
        self.assertIn("Cookie", web)
        self.assertEqual(
            auth.auth_headers("https://www.youtube.com", "TVHTML5",
                              purpose="web"), {})

    def test_authenticated_requires_sapisid_proof(self):
        # A Cookie header alone is not authentication: visitor-only
        # cookies match the Music host without proving an account.
        visitor = [{"name": "VISITOR_INFO1_LIVE", "value": "visitor",
                    "domain": ".youtube.com", "path": "/",
                    "secure": True, "httpOnly": True}]
        headers = auth.cookie_headers("https://music.youtube.com",
                                      "music.youtube.com",
                                      cookies=visitor)
        self.assertIn("Cookie", headers)
        self.assertNotIn("Authorization", headers)
        self.assertEqual(auth.auth_proof(headers), "")
        self.assertEqual(auth.auth_proof(
            {"Authorization": "Bearer tok"}), "oauth")
        self.connect()
        headers, proof = auth.auth_headers_with_proof(
            "https://music.youtube.com", "WEB_REMIX", purpose="web")
        self.assertEqual(proof, "sapisid")
        self.assertNotIn(SECRET, proof)

        class FakeResponse:
            headers = {}
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self):
                return b"{}"

        def post_meta(cookies):
            with patch.object(auth, "web_session_cookies",
                              return_value=cookies), \
                    patch.object(innertube, "_visitor_data",
                                 return_value=""), \
                    patch("urllib.request.urlopen",
                          return_value=FakeResponse()):
                _data, meta = innertube._post_with_metadata(
                    "music.youtube.com", "next", "WEB_REMIX", {},
                    account_required=True, auth_mode="web")
            return meta

        meta = post_meta(visitor)
        self.assertFalse(meta["authenticated"])
        self.assertEqual(meta["authProof"], "")
        meta = post_meta(COOKIES)
        self.assertTrue(meta["authenticated"])
        self.assertEqual(meta["authProof"], "sapisid")
        self.assertNotIn(SECRET, json.dumps(
            {k: v for k, v in meta.items() if k != "setCookie"}))

    def test_capture_barrier_profile_switch(self):
        begin = auth.begin_web_capture("principal")
        auth.set_profile("outro")
        result = auth.commit_web_session(
            COOKIES, {"name": "X"}, "principal", begin["generation"])
        self.assertFalse(result["success"])
        self.assertEqual(auth.web_session_snapshot()["state"], "disconnected")

    def test_clear_split_oauth_and_web(self):
        self.connect()
        auth._save_tokens({"access_token": "tok",
                           "refresh_token": "ref",
                           "expires_at": 9999999999})
        auth.clear_oauth()
        self.assertFalse(auth.has_oauth_session())
        self.assertTrue(auth.web_session_snapshot()["signedIn"])
        auth._save_tokens({"access_token": "tok",
                           "refresh_token": "ref",
                           "expires_at": 9999999999})
        auth.clear_web_session()
        self.assertTrue(auth.has_oauth_session())
        self.assertEqual(auth.web_session_snapshot()["state"], "disconnected")

    def test_set_cookie_rotation_and_late_generation(self):
        self.connect()
        generation = auth.web_generation()
        auth.apply_set_cookie(
            ["SAPISID=rotated-value; Domain=.youtube.com; Path=/; Secure; HttpOnly"],
            "music.youtube.com", "principal", generation)
        headers = auth.cookie_headers("https://music.youtube.com",
                                      "music.youtube.com")
        self.assertIn("SAPISID=rotated-value", headers["Cookie"])
        # Late response from another generation must not overwrite.
        auth.apply_set_cookie(
            ["SAPISID=stale-value; Domain=.youtube.com; Path=/; Secure"],
            "music.youtube.com", "principal", generation + 99)
        headers = auth.cookie_headers("https://music.youtube.com",
                                      "music.youtube.com")
        self.assertNotIn("stale-value", headers["Cookie"])
        # Deletion via Max-Age=0 removes the cookie.
        auth.apply_set_cookie(
            ["SID=; Domain=.google.com; Path=/; Max-Age=0"],
            "accounts.google.com", "principal", auth.web_generation())
        google = auth.cookie_headers("https://accounts.google.com",
                                     "accounts.google.com")
        self.assertNotIn("SID=", google.get("Cookie", ""))

    def test_new_profile_starts_disconnected(self):
        self.connect()
        auth.set_profile("novo-perfil")
        self.assertEqual(auth.web_session_snapshot()["state"], "disconnected")
        auth.set_profile("principal")
        self.assertTrue(auth.web_session_snapshot()["signedIn"])


class ValidateAndExpiryTest(WebSessionBase):
    def test_validate_candidate_before_save(self):
        begin = auth.begin_web_capture("principal")
        payload = {"profileId": "principal",
                   "generation": begin["generation"], "cookies": COOKIES}
        with patch.object(innertube, "_account_menu_profile",
                          return_value=("Conta Teste", "https://img.example/a.jpg", {})):
            detected = innertube.validate_web_session_candidate(payload)
            self.assertTrue(detected["success"])
            self.assertEqual(detected["web"]["accountName"], "Conta Teste")
            self.assertNotIn(SECRET, json.dumps(detected))
            # Nothing saved before confirmation.
            self.assertEqual(auth.web_session_snapshot()["state"],
                             "disconnected")
            committed = innertube.commit_web_session_candidate(
                dict(payload, expectedName="Conta Teste"))
        self.assertTrue(committed["success"])
        self.assertTrue(auth.web_session_snapshot()["signedIn"])

    def test_transient_error_keeps_credential_401_expires(self):
        self.connect()
        error = innertube.InnerTubeError("http 429", "X", http_status=429)
        with patch.object(innertube, "_account_menu_profile",
                          side_effect=error):
            status = innertube.web_session_status(validate=True)
        self.assertEqual(status["web"]["state"], "error")
        self.assertTrue(auth.has_web_session())
        error = innertube.InnerTubeError("http 401", "X", http_status=401)
        with patch.object(innertube, "_account_menu_profile",
                          side_effect=error):
            status = innertube.web_session_status(validate=True)
        self.assertEqual(status["web"]["state"], "expired")

    def test_js_bridge_cannot_set_cookie(self):
        result = main.request("youtube_auth_set_cookie", "{}")
        self.assertFalse(result.get("success"))
        native = main.native_request("youtube_web_session_cancel", "{}")
        self.assertTrue(native["success"])


def home_data(video_id="abcdefghijk", title="Song"):
    return {"contents": [{"musicResponsiveListItemRenderer": {
        "overlay": {"musicItemThumbnailOverlayRenderer": {"content": {
            "musicPlayButtonRenderer": {"playNavigationEndpoint": {
                "watchEndpoint": {"videoId": video_id}}}}}},
        "flexColumns": [
            {"musicResponsiveListItemFlexColumnRenderer":
                {"text": {"runs": [{"text": title}]}}},
            {"musicResponsiveListItemFlexColumnRenderer":
                {"text": {"runs": [{"text": "Song • Artist • 3:00"}]}}},
        ],
        "thumbnail": {"musicThumbnailRenderer": {"thumbnail": {
            "thumbnails": []}}},
    }}]}


class HomeTest(WebSessionBase):
    def test_web_home_first_with_diagnostics(self):
        self.connect()
        calls = []

        def fake_meta(host, endpoint, client, body, **kwargs):
            calls.append((host, client, body.get("browseId"),
                          kwargs.get("auth_mode")))
            return home_data(), {"httpStatus": 200}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.home_recommendations_result(30)
        self.assertEqual(calls, [("music.youtube.com", "WEB_REMIX",
                                  "FEmusic_home", "web")])
        self.assertEqual(result["diagnostics"]["source"], "web-music")
        self.assertEqual(result["tracks"][0]["videoId"], "abcdefghijk")
        self.assertNotIn(SECRET, json.dumps(result))

    def test_no_account_home_starter_anonymous(self):
        def fake_meta(host, endpoint, client, body, **kwargs):
            self.assertEqual(kwargs.get("auth_mode"), "none")
            return home_data(), {"httpStatus": 200}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta), \
                patch.object(auth, "oauth_signed_in", return_value=False):
            result = innertube.home_recommendations_result(30)
        self.assertEqual(result["diagnostics"]["source"], "anonymous-music")
        self.assertEqual(len(result["tracks"]), 1)

    def test_expired_web_falls_back_with_account_state(self):
        self.connect()

        def fake_meta(host, endpoint, client, body, **kwargs):
            if kwargs.get("auth_mode") == "web":
                raise innertube.InnerTubeError("http 401", "X",
                                               http_status=401)
            return home_data(), {"httpStatus": 200}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta), \
                patch.object(auth, "oauth_signed_in", return_value=False):
            result = innertube.home_recommendations_result(30)
        self.assertEqual(result["diagnostics"]["source"], "anonymous-music")
        self.assertEqual(result["diagnostics"]["accountState"], "expired")
        self.assertEqual(auth.web_session_snapshot()["state"], "expired")


def panel_item(video_id):
    return {"playlistPanelVideoRenderer": {
        "videoId": video_id,
        "title": {"runs": [{"text": f"Song {video_id}"}]},
        "longBylineText": {"runs": [{"text": "Artist • Song"}]},
        "lengthText": {"runs": [{"text": "3:00"}]},
        "thumbnail": {"thumbnails": []},
        "navigationEndpoint": {"watchEndpoint": {
            "videoId": video_id,
            "watchEndpointMusicSupportedConfigs": {
                "watchEndpointMusicConfig": {
                    "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"}}}},
    }}


def radio_data(ids, continuation=""):
    panel = {"contents": [panel_item(video_id) for video_id in ids]}
    if continuation:
        panel["continuations"] = [{"nextContinuationData": {
            "continuation": continuation}}]
    return {"contents": [{"playlistPanelRenderer": panel}]}


def lockup_item(video_id):
    return {"lockupViewModel": {
        "contentId": video_id,
        "contentType": "LOCKUP_CONTENT_TYPE_MUSIC",
        "metadata": {"lockupMetadataViewModel": {
            "title": {"content": f"Song {video_id}"}}}}}


def scoped_radio_data():
    """Panel + continuation panel, with decoys outside the panel."""
    return {
        "contents": [
            {"playlistPanelRenderer": {"contents": [
                {"playlistPanelVideoWrapperRenderer": {
                    "primaryRenderer": panel_item("aaaaaaaaaaa"),
                    "counterpart": [panel_item("bbbbbbbbbbb")]}},
                panel_item("ccccccccccc"),
                home_data("hhhhhhhhhhh")["contents"][0],
                lockup_item("iiiiiiiiiii"),
            ]}},
            # Decoys: same renderer shapes, but outside the panel.
            home_data("eeeeeeeeeee")["contents"][0],
            lockup_item("fffffffffff"),
            panel_item("ggggggggggg"),
        ],
        "continuationContents": {"playlistPanelContinuation": {
            "contents": [panel_item("ddddddddddd")]}},
    }


class RadioTest(WebSessionBase):
    def test_radio_tracks_scoped_to_panel_contents(self):
        tracks, stats = innertube._radio_tracks_with_stats(
            scoped_radio_data())
        # Panel order, then the continuation panel. The wrapper
        # contributes only its primaryRenderer; responsive/lockup
        # items inside the panel stay, the ones outside do not.
        self.assertEqual([t["videoId"] for t in tracks], [
            "aaaaaaaaaaa", "ccccccccccc", "hhhhhhhhhhh",
            "iiiiiiiiiii", "ddddddddddd"])
        self.assertEqual(stats, {"panelItems": 5,
                                 "counterpartDiscarded": 1,
                                 "outsidePanelDiscarded": 3})
        self.assertEqual(
            [t["videoId"] for t in
             innertube._radio_tracks(scoped_radio_data())],
            [t["videoId"] for t in tracks])

    def test_radio_page_meta_carries_counts_and_proof(self):
        def fake_meta(host, endpoint, client, body, **kwargs):
            return scoped_radio_data(), {
                "httpStatus": 200, "authenticated": True,
                "authProof": "sapisid"}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            tracks, _continuation, meta = innertube._radio_page(
                "seedseedsee", "", "web")
        self.assertEqual(len(tracks), 5)
        self.assertEqual(meta["authProof"], "sapisid")
        self.assertEqual(meta["counterpartDiscarded"], 1)
        self.assertEqual(meta["outsidePanelDiscarded"], 3)
        self.assertEqual(meta["panelItems"], 5)

    def test_anonymous_radio_order_and_continuation_buffer(self):
        pages = [radio_data(["aaaaaaaaaaa", "bbbbbbbbbbb"], "cont-1"),
                 radio_data(["ccccccccccc"])]

        def fake_meta(host, endpoint, client, body, **kwargs):
            self.assertEqual(endpoint, "next")
            self.assertEqual(kwargs.get("auth_mode"), "none")
            return pages.pop(0), {"httpStatus": 200}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            first = innertube.radio_queue("seedseedsee", 2, reset=True)
            second = innertube.radio_queue("seedseedsee", 2)
        self.assertEqual([t["videoId"] for t in first["tracks"]],
                         ["aaaaaaaaaaa", "bbbbbbbbbbb"])
        self.assertEqual(first["diagnostics"]["source"], "anonymous-radio")
        self.assertEqual([t["videoId"] for t in second["tracks"]],
                         ["ccccccccccc"])
        self.assertTrue(second["diagnostics"]["exhausted"])
        self.assertNotIn("cont-1", json.dumps(first))

    def test_web_radio_first_then_anonymous_fallback(self):
        self.connect()
        modes = []

        def fake_meta(host, endpoint, client, body, **kwargs):
            modes.append(kwargs.get("auth_mode"))
            if kwargs.get("auth_mode") == "web":
                raise innertube.InnerTubeError("http 401", "X",
                                               http_status=401)
            return radio_data(["aaaaaaaaaaa"]), {"httpStatus": 200}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue("seedseedsee", 5, reset=True)
        self.assertEqual(modes, ["web", "none"])
        self.assertEqual(result["diagnostics"]["source"], "anonymous-radio")
        # Connected account that failed: fallback is labelled.
        self.assertEqual(result["diagnostics"]["state"], "fallback")
        self.assertEqual(result["diagnostics"]["accountState"], "expired")
        self.assertEqual(result["diagnostics"]["attempts"][0]["source"],
                         "web-account")
        self.assertEqual(auth.web_session_snapshot()["state"], "expired")

    def test_web_radio_uses_account_session_and_order(self):
        self.connect()
        seen = {}

        def fake_meta(host, endpoint, client, body, **kwargs):
            seen.update(host=host, endpoint=endpoint, body=body, **kwargs)
            return radio_data(["bbbbbbbbbbb", "aaaaaaaaaaa"]), {
                "httpStatus": 200, "authenticated": True,
                "authProof": "sapisid", "panelItems": 2,
                "counterpartDiscarded": 0, "outsidePanelDiscarded": 0}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue("seedseedsee", 5, reset=True)
        attempt = result["diagnostics"]["attempts"][0]
        self.assertEqual(attempt["authProof"], "sapisid")
        self.assertEqual(attempt["panelItems"], 2)
        self.assertNotIn(SECRET, json.dumps(result["diagnostics"]))
        self.assertEqual(seen["auth_mode"], "web")
        self.assertTrue(seen["account_required"])
        self.assertEqual(seen["body"]["playlistId"], "RDAMVMseedseedsee")
        self.assertEqual(seen["body"]["tunerSettingValue"],
                         "AUTOMIX_SETTING_NORMAL")
        self.assertNotIn("tuneInSettingValue", seen["body"])
        self.assertEqual([t["videoId"] for t in result["tracks"]],
                         ["bbbbbbbbbbb", "aaaaaaaaaaa"])
        self.assertEqual(result["diagnostics"]["source"], "web-account")
        self.assertEqual(result["diagnostics"]["accountState"], "ok")

    def test_web_radio_exhausted_after_serving_never_falls_back(self):
        # Davi 0.4.5: account page served, then exhausted -> empty
        # web-account (JS reseeds), never anonymous spliced in.
        self.connect()
        modes = []

        def fake_meta(host, endpoint, client, body, **kwargs):
            modes.append(kwargs.get("auth_mode"))
            return radio_data(["aaaaaaaaaaa", "bbbbbbbbbbb"]), {
                "httpStatus": 200, "authenticated": True}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            first = innertube.radio_queue("seedseedsee", 2, reset=True)
            second = innertube.radio_queue("seedseedsee", 2)
        self.assertEqual(len(first["tracks"]), 2)
        self.assertEqual(second["tracks"], [])
        self.assertEqual(second["diagnostics"]["source"], "web-account")
        self.assertTrue(second["diagnostics"]["exhausted"])
        self.assertNotIn("none", modes)

    def test_web_radio_without_cookies_is_labelled_fallback(self):
        self.connect()
        modes = []

        def fake_meta(host, endpoint, client, body, **kwargs):
            modes.append(kwargs.get("auth_mode"))
            if kwargs.get("auth_mode") == "web":
                return radio_data(["aaaaaaaaaaa"]), {
                    "httpStatus": 200, "authenticated": False}
            return radio_data(["ccccccccccc"]), {"httpStatus": 200}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue("seedseedsee", 5, reset=True)
        self.assertEqual(modes, ["web", "none"])
        self.assertEqual(result["diagnostics"]["source"], "anonymous-radio")
        self.assertEqual(result["diagnostics"]["state"], "fallback")
        self.assertEqual(result["diagnostics"]["attempts"][0]["code"],
                         "WEB_SESSION_NO_COOKIES")


if __name__ == "__main__":
    unittest.main()
