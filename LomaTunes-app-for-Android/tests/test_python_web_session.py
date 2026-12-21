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
sys.path.insert(0, str(ROOT / "shared/python"))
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

    def test_web_session_only_for_home_queue_search_purpose(self):
        # purpose="web" is the only door (Home, queue, music search);
        # default/oauth purposes and TVHTML5 never get the session.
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
        # Automix/radio continuations use nextRadioContinuationData.
        panel["continuations"] = [{"nextRadioContinuationData": {
            "continuation": continuation}}]
    return {"contents": [{"playlistPanelRenderer": panel}]}


def chip(label, playlist_id, params="ggU", selected=False):
    return {"chipCloudChipRenderer": {
        "text": {"runs": [{"text": label}]},
        "uniqueId": label, "isSelected": selected,
        "navigationEndpoint": {"queueUpdateCommand": {
            "fetchContentsCommand": {"watchEndpoint": {
                "playlistId": playlist_id, "params": params}}}}}}


def proven_radio_data(ids, continuation="", chips=None, markers=True):
    """Queue-tab page that can prove account recognition: seed
    selected, ATV rows, account markers, optional tuner chips."""
    contents = []
    for index, video_id in enumerate(ids):
        item = panel_item(video_id)
        renderer = item["playlistPanelVideoRenderer"]
        if index == 0:
            renderer["selected"] = True
        if markers:
            renderer["likeStatus"] = "INDIFFERENT"
            renderer["feedbackTokens"] = {"add": "x"}
        contents.append(item)
    panel = {"contents": contents}
    if continuation:
        panel["continuations"] = [{"nextRadioContinuationData": {
            "continuation": continuation}}]
    queue = {"content": {"playlistPanelRenderer": panel}}
    if chips is not None:
        queue["subHeaderChipCloud"] = {"chipCloudRenderer": {
            "chips": chips}}
    return {"contents": {
        "singleColumnMusicWatchNextResultsRenderer": {
            "tabbedRenderer": {"watchNextTabbedResultsRenderer": {
                "tabs": [{"tabRenderer": {"content": {
                    "musicQueueRenderer": queue}}}]}}}}}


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


def counterpart_wrapper(primary_id, counterpart_id, segments=None,
                        counterpart_type="MUSIC_VIDEO_TYPE_OMV"):
    """Synthetic queue slot with the real counterpart shape."""
    alt = panel_item(counterpart_id)
    alt["playlistPanelVideoRenderer"]["navigationEndpoint"][
        "watchEndpoint"]["watchEndpointMusicSupportedConfigs"][
        "watchEndpointMusicConfig"]["musicVideoType"] = counterpart_type
    alt["playlistPanelVideoRenderer"]["lengthText"] = {
        "runs": [{"text": "3:01"}]}
    entry = {"counterpartRenderer": alt}
    if segments is not None:
        entry["segmentMap"] = {"segment": segments}
    return {"playlistPanelVideoWrapperRenderer": {
        "primaryRenderer": panel_item(primary_id),
        "counterpart": [entry]}}



class RadioTest(WebSessionBase):
    def test_radio_tracks_scoped_to_panel_contents(self):
        tracks, stats = innertube._radio_tracks_with_stats(
            scoped_radio_data())
        # continuationContents wins over the walk even with a
        # contents tree present: ONLY the continuation panel is
        # the queue. Splicing every panel the walk found is how a
        # Familiar first page became a generic 50 (0.5.3).
        self.assertEqual([t["videoId"] for t in tracks],
                         ["ddddddddddd"])
        self.assertEqual(stats["panelItems"], 1)
        self.assertEqual(stats["counterpartDiscarded"], 0)
        self.assertEqual(stats["outsidePanelDiscarded"], 7)
        self.assertEqual(stats["panelSource"], "continuation")
        self.assertEqual(
            [t["videoId"] for t in
             innertube._radio_tracks(scoped_radio_data())],
            [t["videoId"] for t in tracks])

    def test_walk_fallback_takes_one_panel_only(self):
        data = {"contents": [
            {"playlistPanelRenderer": {"contents": [
                panel_item("aaaaaaaaaaa")]}},
            {"playlistPanelRenderer": {"contents": [
                panel_item("bbbbbbbbbbb")]}}]}
        tracks, stats = innertube._radio_tracks_with_stats(data)
        self.assertEqual([t["videoId"] for t in tracks],
                         ["aaaaaaaaaaa"])
        self.assertEqual(stats["panelSource"], "walk")
        self.assertEqual(stats["outsidePanelDiscarded"], 1)

    def test_wrapper_count_and_nested_markers(self):
        item = panel_item("aaaaaaaaaaa")
        renderer = item["playlistPanelVideoRenderer"]
        # Markers nested under menu/badges, not at the top level.
        renderer["menu"] = {"menuRenderer": {"items": [
            {"menuServiceItemRenderer": {
                "feedbackTokens": {"add": "x"}}}]}}
        renderer["badges"] = [{"musicInlineBadgeRenderer": {
            "likeStatus": "LIKE", "inLibrary": True}}]
        data = {"contents": [{"playlistPanelRenderer": {"contents": [
            {"playlistPanelVideoWrapperRenderer": {
                "primaryRenderer": item,
                "counterpart": [panel_item("bbbbbbbbbbb")]}},
            panel_item("ccccccccccc")]}}]}
        tracks, stats = innertube._radio_tracks_with_stats(data)
        self.assertEqual([t["videoId"] for t in tracks],
                         ["aaaaaaaaaaa", "ccccccccccc"])
        self.assertEqual(stats["wrapperCount"], 1)
        self.assertEqual(stats["counterpartDiscarded"], 1)
        self.assertEqual(stats["likeStatusCount"], 1)
        self.assertEqual(stats["feedbackTokenCount"], 1)
        self.assertEqual(stats["inLibraryCount"], 1)

    def test_counterpart_and_segment_map_kept_as_slot_metadata(self):
        # Synthetic shape of the captured next response: audio
        # 0-45.106s -> clip 6.394-51.500s, then an extra scene,
        # audio 45.107-152.074s -> clip 58.033-165.000s.
        segments = [
            {"primaryVideoStartTimeMilliseconds": "0",
             "counterpartVideoStartTimeMilliseconds": "6394",
             "durationMilliseconds": "45106"},
            {"primaryVideoStartTimeMilliseconds": "45107",
             "counterpartVideoStartTimeMilliseconds": "58033",
             "durationMilliseconds": "106967"}]
        data = {"contents": [{"playlistPanelRenderer": {"contents": [
            counterpart_wrapper("aaaaaaaaaaa", "bbbbbbbbbbb", segments),
            panel_item("ccccccccccc")]}}]}
        tracks, stats = innertube._radio_tracks_with_stats(data)
        # The counterpart never becomes a queue entry or reorders it.
        self.assertEqual([t["videoId"] for t in tracks],
                         ["aaaaaaaaaaa", "ccccccccccc"])
        counterpart = tracks[0]["counterpart"]
        self.assertEqual(counterpart["videoId"], "bbbbbbbbbbb")
        self.assertEqual(counterpart["musicVideoType"],
                         "MUSIC_VIDEO_TYPE_OMV")
        self.assertEqual(counterpart["durationMs"], 181000)
        self.assertEqual(counterpart["segmentMap"], [
            {"primaryStartMs": 0, "counterpartStartMs": 6394,
             "durationMs": 45106},
            {"primaryStartMs": 45107, "counterpartStartMs": 58033,
             "durationMs": 106967}])
        self.assertNotIn("counterpart", tracks[1])
        self.assertTrue(tracks[1]["counterpartAbsent"])
        self.assertEqual(stats["counterpartCount"], 1)
        self.assertEqual(stats["segmentMapCount"], 1)
        self.assertEqual(stats["counterpartDiscarded"], 1)

    def test_invalid_segment_map_dropped_but_counterpart_kept(self):
        overlapping = [
            {"primaryVideoStartTimeMilliseconds": "0",
             "counterpartVideoStartTimeMilliseconds": "0",
             "durationMilliseconds": "60000"},
            {"primaryVideoStartTimeMilliseconds": "30000",
             "counterpartVideoStartTimeMilliseconds": "60000",
             "durationMilliseconds": "60000"}]
        data = {"contents": [{"playlistPanelRenderer": {"contents": [
            counterpart_wrapper("aaaaaaaaaaa", "bbbbbbbbbbb",
                                overlapping)]}}]}
        tracks, stats = innertube._radio_tracks_with_stats(data)
        self.assertEqual(tracks[0]["counterpart"]["videoId"],
                         "bbbbbbbbbbb")
        self.assertIsNone(tracks[0]["counterpart"]["segmentMap"])
        self.assertEqual(stats["counterpartCount"], 1)
        self.assertEqual(stats["segmentMapCount"], 0)

    def test_anonymous_next_counterpart_preserved_and_counted(self):
        # No session: if an anonymous next answer carries the pair
        # it is preserved and counted; nothing requires login.
        segments = [{"primaryVideoStartTimeMilliseconds": "0",
                     "counterpartVideoStartTimeMilliseconds": "5000",
                     "durationMilliseconds": "180000"}]
        data = {"contents": [{"playlistPanelRenderer": {"contents": [
            counterpart_wrapper("seedseedsee", "bbbbbbbbbbb",
                                segments),
            panel_item("ccccccccccc")]}}]}

        def fake_meta(host, endpoint, client, body, **kwargs):
            self.assertEqual(kwargs.get("auth_mode"), "none")
            return data, {"httpStatus": 200}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue("seedseedsee", 2, reset=True)
        self.assertEqual(result["diagnostics"]["source"],
                         "anonymous-radio")
        self.assertEqual(result["tracks"][0]["counterpart"]["videoId"],
                         "bbbbbbbbbbb")
        attempt = result["diagnostics"]["attempts"][0]
        self.assertEqual(attempt["counterpartCount"], 1)
        self.assertEqual(attempt["segmentMapCount"], 1)


    def test_radio_page_meta_carries_counts_and_proof(self):
        def fake_meta(host, endpoint, client, body, **kwargs):
            return scoped_radio_data(), {
                "httpStatus": 200, "authenticated": True,
                "authProof": "sapisid"}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            tracks, _continuation, meta = innertube._radio_page(
                "seedseedsee", "", "web", innertube._radio_request_spec(
                    "seedseedsee",
                    {"musicVideoType": "MUSIC_VIDEO_TYPE_ATV"}),
                "MUSIC_VIDEO_TYPE_ATV")
        self.assertEqual(len(tracks), 1)
        self.assertEqual(meta["authProof"], "sapisid")
        self.assertEqual(meta["counterpartDiscarded"], 0)
        self.assertEqual(meta["outsidePanelDiscarded"], 7)
        self.assertEqual(meta["panelItems"], 1)
        self.assertEqual(meta["panelSource"], "continuation")
        self.assertEqual(meta["headerKind"], "other")
        self.assertFalse(meta["chipParamsPresent"])
        self.assertEqual(meta["chipParamsLen"], 0)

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
                         "web-unproven")
        self.assertEqual(auth.web_session_snapshot()["state"], "expired")

    def test_web_radio_uses_account_session_and_order(self):
        self.connect()
        seen = {}

        def fake_meta(host, endpoint, client, body, **kwargs):
            seen.update(host=host, endpoint=endpoint, body=body, **kwargs)
            return proven_radio_data(
                ["seedseedsee", "bbbbbbbbbbb", "aaaaaaaaaaa"]), {
                "httpStatus": 200, "authenticated": True,
                "authProof": "sapisid"}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue(
                "seedseedsee", 5, reset=True,
                context={"originKind": "search",
                         "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"})
        attempt = result["diagnostics"]["attempts"][0]
        self.assertEqual(attempt["authProof"], "sapisid")
        self.assertEqual(attempt["panelItems"], 3)
        self.assertEqual(attempt["proofState"], "proven")
        self.assertEqual(attempt["panelSourceFirst"], "queue-tab")
        self.assertNotIn(SECRET, json.dumps(result["diagnostics"]))
        self.assertEqual(seen["auth_mode"], "web")
        self.assertTrue(seen["account_required"])
        self.assertEqual(seen["body"]["playlistId"], "RDAMVMseedseedsee")
        self.assertEqual(seen["body"]["tunerSettingValue"],
                         "AUTOMIX_SETTING_NORMAL")
        self.assertNotIn("tuneInSettingValue", seen["body"])
        # Song watch queue, not generic video radio: ATV config,
        # no radio params, no www-watch fields.
        config = seen["body"]["watchEndpointMusicSupportedConfigs"][
            "watchEndpointMusicConfig"]
        self.assertEqual(config["musicVideoType"],
                         "MUSIC_VIDEO_TYPE_ATV")
        self.assertTrue(config["hasPersistentPlaylistPanel"])
        self.assertNotIn("params", seen["body"])
        self.assertNotIn("racyCheckOk", seen["body"])
        self.assertNotIn("contentCheckOk", seen["body"])
        self.assertTrue(seen["body"]["isAudioOnly"])
        # Safe proof in diagnostics, no seed id / secret.
        self.assertEqual(attempt["endpoint"], "next")
        self.assertEqual(attempt["playlistKind"], "RDAMVM")
        self.assertEqual(attempt["paramsKind"], "atv-watch")
        self.assertEqual(attempt["seedIdHash"],
                         innertube._fnv_id_hash("seedseedsee"))
        self.assertNotIn("seedseedsee", json.dumps(result["diagnostics"]))
        self.assertEqual([t["videoId"] for t in result["tracks"]],
                         ["seedseedsee", "bbbbbbbbbbb", "aaaaaaaaaaa"])
        self.assertEqual(result["diagnostics"]["source"], "web-account")
        self.assertEqual(result["diagnostics"]["accountState"], "ok")

    def test_web_radio_exhausted_after_serving_never_falls_back(self):
        # Davi 0.4.5: account page served, then exhausted -> empty
        # web-account (JS reseeds), never anonymous spliced in.
        self.connect()
        modes = []

        def fake_meta(host, endpoint, client, body, **kwargs):
            modes.append(kwargs.get("auth_mode"))
            return proven_radio_data(
                ["seedseedsee", "aaaaaaaaaaa"]), {
                "httpStatus": 200, "authenticated": True,
                "authProof": "sapisid"}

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

    def test_radio_continuation_prefers_radio_token_panel_scoped(self):
        data = radio_data(["aaaaaaaaaaa"], "radio-token")
        panel = data["contents"][0]["playlistPanelRenderer"]
        panel["continuations"].append(
            {"nextContinuationData": {"continuation": "plain-token"}})
        # Foreign continuation outside the panel must never be used.
        data["related"] = {"continuationItemRenderer": {
            "continuationEndpoint": {"continuationCommand": {
                "token": "related-token"}}}}
        self.assertEqual(innertube._radio_continuation(data),
                         ("radio-token", "radio"))
        plain = radio_data(["aaaaaaaaaaa"])
        plain["contents"][0]["playlistPanelRenderer"]["continuations"] = [
            {"nextContinuationData": {"continuation": "plain-token"}}]
        self.assertEqual(innertube._radio_continuation(plain),
                         ("plain-token", "next"))
        self.assertEqual(
            innertube._radio_continuation({"related": data["related"]}),
            ("", ""))

    def test_radio_continuation_resends_watch_body_with_query(self):
        seen = {}

        def fake_meta(host, endpoint, client, body, **kwargs):
            seen.update(body=body, query=kwargs.get("query", ""))
            return radio_data(["aaaaaaaaaaa"]), {"httpStatus": 200}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            _tracks, _token, meta = innertube._radio_page(
                "seedseedsee", "tok/en+=", "none", innertube._radio_request_spec(
                    "seedseedsee",
                    {"musicVideoType": "MUSIC_VIDEO_TYPE_ATV"}),
                "MUSIC_VIDEO_TYPE_ATV")
        self.assertEqual(seen["body"]["playlistId"], "RDAMVMseedseedsee")
        self.assertIn("watchEndpointMusicSupportedConfigs", seen["body"])
        self.assertIn("ctoken=tok%2Fen%2B%3D", seen["query"])
        self.assertIn("continuation=tok%2Fen%2B%3D", seen["query"])
        self.assertEqual(meta["paramsKind"], "atv-watch+continuation")
        self.assertNotIn("tok/en+=", json.dumps(meta))

    def test_personalized_vs_generic_panel_proof(self):
        def item(video_id, video_type, **extra):
            renderer = panel_item(video_id)["playlistPanelVideoRenderer"]
            renderer["navigationEndpoint"]["watchEndpoint"][
                "watchEndpointMusicSupportedConfigs"][
                "watchEndpointMusicConfig"]["musicVideoType"] = video_type
            renderer.update(extra)
            return {"playlistPanelVideoRenderer": renderer}

        def tabbed(panel_contents, related_contents):
            def tab(contents):
                return {"tabRenderer": {"content": {
                    "musicQueueRenderer": {"content": {
                        "playlistPanelRenderer": {
                            "contents": contents}}}}}}
            return {"contents": {
                "singleColumnMusicWatchNextResultsRenderer": {
                    "tabbedRenderer": {
                        "watchNextTabbedResultsRenderer": {
                            "tabs": [tab(panel_contents),
                                     tab(related_contents)]}}}}}

        personalized = tabbed(
            [item("seedseedsee", "MUSIC_VIDEO_TYPE_ATV", selected=True,
                  likeStatus="LIKE", inLibrary=True,
                  feedbackTokens={"add": "x"}),
             item("aaaaaaaaaaa", "MUSIC_VIDEO_TYPE_ATV",
                  likeStatus="INDIFFERENT", feedbackTokens={"add": "y"})],
            [item("rrrrrrrrrrr", "MUSIC_VIDEO_TYPE_OMV")])
        tracks, stats = innertube._radio_tracks_with_stats(
            personalized, "seedseedsee")
        # Related tab panel is not the queue.
        self.assertEqual([t["videoId"] for t in tracks],
                         ["seedseedsee", "aaaaaaaaaaa"])
        self.assertEqual(stats["panelSource"], "queue-tab")
        self.assertEqual(stats["seedPosition"], 0)
        self.assertTrue(stats["seedSelected"])
        self.assertEqual(stats["atvCount"], 2)
        self.assertEqual(stats["omvCount"], 0)
        self.assertEqual(stats["likeStatusCount"], 2)
        self.assertEqual(stats["feedbackTokenCount"], 2)
        self.assertEqual(stats["inLibraryCount"], 1)
        self.assertEqual(stats["outsidePanelDiscarded"], 1)

        generic = tabbed(
            [item("seedseedsee", "MUSIC_VIDEO_TYPE_OMV"),
             item("bbbbbbbbbbb", "MUSIC_VIDEO_TYPE_OMV"),
             item("ccccccccccc", "MUSIC_VIDEO_TYPE_UGC")],
            [])
        _tracks, gstats = innertube._radio_tracks_with_stats(
            generic, "seedseedsee")
        self.assertFalse(gstats["seedSelected"])
        self.assertEqual(gstats["selectedCount"], 0)
        self.assertEqual(gstats["atvCount"], 0)
        self.assertEqual(gstats["omvCount"], 2)
        self.assertEqual(gstats["likeStatusCount"], 0)
        self.assertEqual(gstats["feedbackTokenCount"], 0)
        self.assertEqual(gstats["inLibraryCount"], 0)

    def test_web_next_headers_and_context_shape(self):
        self.connect()
        captured = {}

        class FakeResponse:
            headers = {}
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self):
                return b"{}"

        def fake_urlopen(request, timeout=0):
            captured["headers"] = dict(request.header_items())
            captured["body"] = json.loads(request.data.decode())
            captured["url"] = request.full_url
            return FakeResponse()

        with patch.object(innertube.urllib.request, "urlopen",
                          side_effect=fake_urlopen):
            innertube._radio_page("seedseedsee", "", "web", innertube._radio_request_spec(
                    "seedseedsee",
                    {"musicVideoType": "MUSIC_VIDEO_TYPE_ATV"}),
                "MUSIC_VIDEO_TYPE_ATV")
        headers = {k.lower(): v for k, v in captured["headers"].items()}
        self.assertEqual(headers["origin"], "https://music.youtube.com")
        self.assertEqual(headers["x-origin"], "https://music.youtube.com")
        self.assertEqual(headers["x-goog-authuser"], "0")
        self.assertIn("SAPISIDHASH", headers["authorization"])
        context = captured["body"]["context"]
        self.assertEqual(context["user"], {"lockedSafetyMode": False})
        self.assertEqual(context["client"]["clientName"], "WEB_REMIX")
        self.assertIn("utcOffsetMinutes", context["client"])
        self.assertNotIn(SECRET, json.dumps(captured["body"]))

    def test_radio_fills_limit_through_continuation(self):
        # 50 first page incl. seed, JS filters seed and asks 1 more:
        # the continuation must supply it (kept 49 -> 50), same source.
        self.connect()
        first_ids = ["seedseedsee"] + [
            f"{index:011d}" for index in range(49)]
        pages = [proven_radio_data(first_ids, "cont-1"),
                 proven_radio_data(["zzzzzzzzzzz"])]

        def fake_meta(host, endpoint, client, body, **kwargs):
            self.assertEqual(kwargs.get("auth_mode"), "web")
            return pages.pop(0), {"httpStatus": 200,
                                  "authenticated": True,
                                  "authProof": "sapisid"}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            ctx = {"originKind": "search",
                   "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"}
            first = innertube.radio_queue(
                "seedseedsee", 50, reset=True, context=ctx)
            second = innertube.radio_queue(
                "seedseedsee", 1, context=ctx)
        self.assertEqual(len(first["tracks"]), 50)
        self.assertFalse(first["diagnostics"]["exhausted"])
        self.assertEqual([t["videoId"] for t in second["tracks"]],
                         ["zzzzzzzzzzz"])
        self.assertEqual(second["diagnostics"]["source"], "web-account")
        attempt = second["diagnostics"]["attempts"][0]
        self.assertEqual(attempt["paramsKind"], "atv-watch+continuation")
        self.assertNotIn("cont-1", json.dumps(second["diagnostics"]))


    def test_familiar_chip_applied_and_proves_account(self):
        self.connect()
        bodies = []
        pages = [
            proven_radio_data(
                ["seedseedsee", "aaaaaaaaaaa"], markers=False,
                chips=[chip("Tudo", "RDAMVMseedseedsee", selected=True),
                       chip("Familiares", "RDATfamseedseedsee",
                            params="ggUFamiliarParams")]),
            proven_radio_data(
                ["seedseedsee", "ffffffffff1"], markers=False),
        ]

        def fake_meta(host, endpoint, client, body, **kwargs):
            bodies.append(body)
            return pages.pop(0), {"httpStatus": 200,
                                  "authenticated": True,
                                  "authProof": "sapisid"}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue(
                "seedseedsee", 5, reset=True,
                context={"originKind": "search",
                         "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"})
        self.assertEqual(len(bodies), 2)
        self.assertEqual(bodies[1]["playlistId"], "RDATfamseedseedsee")
        self.assertEqual(bodies[1]["params"], "ggUFamiliarParams")
        self.assertEqual([t["videoId"] for t in result["tracks"]],
                         ["seedseedsee", "ffffffffff1"])
        self.assertEqual(result["diagnostics"]["source"], "web-account")
        attempt = result["diagnostics"]["attempts"][0]
        self.assertTrue(attempt["familiarPresent"])
        self.assertTrue(attempt["familiarSelected"])
        self.assertEqual(attempt["selectedChipKind"], "familiar")
        self.assertEqual(attempt["paramsKind"], "familiar-watch")
        self.assertEqual(attempt["proofState"], "proven")

    def test_no_familiar_no_markers_is_web_unproven(self):
        self.connect()

        def fake_meta(host, endpoint, client, body, **kwargs):
            return proven_radio_data(
                ["seedseedsee", "aaaaaaaaaaa"], markers=False,
                chips=[chip("Tudo", "RDAMVMseedseedsee", selected=True),
                       chip("Descobrir", "RDATdiscseedseed")]), {
                "httpStatus": 200, "authenticated": True,
                "authProof": "sapisid"}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue("seedseedsee", 5, reset=True)
        self.assertEqual(result["diagnostics"]["source"], "web-unproven")
        self.assertEqual(result["diagnostics"]["accountState"], "unproven")
        attempt = result["diagnostics"]["attempts"][0]
        self.assertFalse(attempt["familiarPresent"])
        self.assertEqual(attempt["proofState"], "unproven")

    def test_empty_chip_params_fails_apply_and_proof(self):
        self.connect()
        bodies = []

        def fake_meta(host, endpoint, client, body, **kwargs):
            bodies.append(body)
            return proven_radio_data(
                ["seedseedsee", "aaaaaaaaaaa"], markers=True,
                chips=[chip("Tudo", "RDAMVMseedseedsee",
                            selected=True),
                       chip("Conhecidas", "RDATfamseedseedsee",
                            params="")]), {
                "httpStatus": 200, "authenticated": True,
                "authProof": "sapisid"}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue(
                "seedseedsee", 5, reset=True,
                context={"originKind": "search",
                         "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"})
        # No tuned request issued, selected never forced, and
        # markers do not rescue the All page's proof.
        self.assertEqual(len(bodies), 1)
        self.assertEqual(result["diagnostics"]["source"],
                         "web-unproven")
        attempt = result["diagnostics"]["attempts"][0]
        self.assertTrue(attempt["familiarPresent"])
        self.assertFalse(attempt["familiarSelected"])
        self.assertTrue(attempt["familiarApplyFailed"])
        self.assertFalse(attempt["chipParamsPresent"])
        self.assertEqual(attempt["chipParamsLen"], 0)
        self.assertEqual(attempt["proofState"], "unproven")
        self.assertEqual(attempt["overlapAllFamiliar"], -1)
        self.assertEqual(len(attempt["pagesDetail"]), 1)
        self.assertIn("gate=-", attempt["pagesDetail"][0])

    def test_familiar_overlap_and_header_kind_diag(self):
        self.connect()
        pages = [
            proven_radio_data(
                ["seedseedsee", "aaaaaaaaaaa", "bbbbbbbbbbb"],
                markers=False,
                chips=[chip("Tudo", "RDAMVMseedseedsee",
                            selected=True),
                       chip("Conhecidas", "RDATfamseedseedsee",
                            params="ggUFamiliarParams")]),
            proven_radio_data(
                ["seedseedsee", "aaaaaaaaaaa", "ffffffffff1"],
                markers=False),
        ]

        def fake_meta(host, endpoint, client, body, **kwargs):
            return pages.pop(0), {"httpStatus": 200,
                                  "authenticated": True,
                                  "authProof": "sapisid"}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue(
                "seedseedsee", 5, reset=True,
                context={"originKind": "search",
                         "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"})
        attempt = result["diagnostics"]["attempts"][0]
        self.assertEqual(attempt["overlapAllFamiliar"], 2)
        self.assertTrue(attempt["chipParamsPresent"])
        self.assertEqual(attempt["chipParamsLen"],
                         len("ggUFamiliarParams"))
        self.assertEqual(attempt["headerKind"], "familiar")
        self.assertNotIn("ggUFamiliarParams",
                         json.dumps(result["diagnostics"]))

    def test_continuation_gate_rejects_walk_without_splicing(self):
        self.connect()
        first_ids = ["seedseedsee"] + [
            f"{index:011d}" for index in range(23)]
        pages = [proven_radio_data(first_ids, "cont-1"),
                 radio_data(["zzzzzzzzzzz", "yyyyyyyyyyy"])]

        def fake_meta(host, endpoint, client, body, **kwargs):
            return pages.pop(0), {"httpStatus": 200,
                                  "authenticated": True,
                                  "authProof": "sapisid"}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue(
                "seedseedsee", 50, reset=True,
                context={"originKind": "search",
                         "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"})
        # Short Familiar page serves as-is, exhausted + labelled;
        # the walk continuation is never spliced onto it.
        self.assertEqual(len(result["tracks"]), 24)
        self.assertEqual(result["diagnostics"]["source"],
                         "web-account")
        self.assertTrue(result["diagnostics"]["exhausted"])
        attempt = result["diagnostics"]["attempts"][0]
        self.assertEqual(attempt["continuationGate"],
                         "rejected-walk")
        self.assertEqual(attempt["received"], 24)
        self.assertEqual(len(attempt["pagesDetail"]), 2)
        self.assertIn("p2:walk", attempt["pagesDetail"][1])
        self.assertIn("gate=rejected-walk",
                      attempt["pagesDetail"][1])

    def test_continuation_gate_rejects_non_atv_majority(self):
        self.connect()
        omv_page = proven_radio_data(["zzzzzzzzzzz", "yyyyyyyyyyy"])
        queue = omv_page["contents"][
            "singleColumnMusicWatchNextResultsRenderer"][
            "tabbedRenderer"]["watchNextTabbedResultsRenderer"][
            "tabs"][0]["tabRenderer"]["content"]["musicQueueRenderer"]
        for item in queue["content"]["playlistPanelRenderer"][
                "contents"]:
            config = item["playlistPanelVideoRenderer"][
                "navigationEndpoint"]["watchEndpoint"][
                "watchEndpointMusicSupportedConfigs"][
                "watchEndpointMusicConfig"]
            config["musicVideoType"] = "MUSIC_VIDEO_TYPE_OMV"
        pages = [proven_radio_data(
                     ["seedseedsee", "aaaaaaaaaaa"], "cont-1"),
                 omv_page]

        def fake_meta(host, endpoint, client, body, **kwargs):
            return pages.pop(0), {"httpStatus": 200,
                                  "authenticated": True,
                                  "authProof": "sapisid"}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue(
                "seedseedsee", 50, reset=True,
                context={"originKind": "search",
                         "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"})
        self.assertEqual(
            [t["videoId"] for t in result["tracks"]],
            ["seedseedsee", "aaaaaaaaaaa"])
        attempt = result["diagnostics"]["attempts"][0]
        self.assertEqual(attempt["continuationGate"],
                         "rejected-type")
        self.assertTrue(result["diagnostics"]["exhausted"])

    def test_continuation_gate_accepts_queue_tab_atv(self):
        self.connect()
        pages = [proven_radio_data(
                     ["seedseedsee", "aaaaaaaaaaa"], "cont-1"),
                 proven_radio_data(["bbbbbbbbbbb"])]

        def fake_meta(host, endpoint, client, body, **kwargs):
            return pages.pop(0), {"httpStatus": 200,
                                  "authenticated": True,
                                  "authProof": "sapisid"}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue(
                "seedseedsee", 50, reset=True,
                context={"originKind": "search",
                         "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"})
        self.assertEqual(len(result["tracks"]), 3)
        attempt = result["diagnostics"]["attempts"][0]
        self.assertEqual(attempt["continuationGate"], "ok")
        self.assertIn("gate=ok", attempt["pagesDetail"][1])

    def test_familiar_continuation_without_markers_rejected(self):
        # Davi 0.6.0: Familiar page ~25 forced to 50 by gate=ok
        # continuations; next songs were same-style, not his
        # artists. A continuation with no account markers of its
        # own is generic radio extension: never spliced. The
        # short Familiar page serves exhausted; JS reseeds.
        self.connect()
        familiar_ids = ["seedseedsee"] + [
            f"{index:011d}" for index in range(24)]
        pages = [
            proven_radio_data(
                ["seedseedsee", "aaaaaaaaaaa"], markers=False,
                chips=[chip("Tudo", "RDAMVMseedseedsee",
                            selected=True),
                       chip("Conhecidas", "RDATfamseedseedsee",
                            params="ggUFamiliarParams")]),
            proven_radio_data(familiar_ids, "cont-1",
                              markers=False),
            proven_radio_data(
                [f"g{index:010d}" for index in range(24)],
                markers=False),
        ]

        def fake_meta(host, endpoint, client, body, **kwargs):
            return pages.pop(0), {"httpStatus": 200,
                                  "authenticated": True,
                                  "authProof": "sapisid"}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue(
                "seedseedsee", 50, reset=True,
                context={"originKind": "home",
                         "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"})
        self.assertEqual(
            [t["videoId"] for t in result["tracks"]], familiar_ids)
        self.assertEqual(result["diagnostics"]["source"],
                         "web-account")
        self.assertTrue(result["diagnostics"]["exhausted"])
        attempt = result["diagnostics"]["attempts"][0]
        self.assertEqual(attempt["continuationGate"],
                         "rejected-unproven")
        self.assertIn("mk=0", attempt["pagesDetail"][1])
        self.assertIn("gate=rejected-unproven",
                      attempt["pagesDetail"][1])

    def test_walk_panel_never_proves_account(self):
        self.connect()

        def fake_meta(host, endpoint, client, body, **kwargs):
            return radio_data(["seedseedsee", "aaaaaaaaaaa"]), {
                "httpStatus": 200, "authenticated": True,
                "authProof": "sapisid"}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue("seedseedsee", 5, reset=True)
        self.assertEqual(result["diagnostics"]["source"], "web-unproven")
        self.assertEqual(
            result["diagnostics"]["attempts"][0]["panelSourceFirst"],
            "walk")

    def test_omv_seed_with_counterpart_reseeds_atv(self):
        self.connect()
        bodies = []

        def fake_meta(host, endpoint, client, body, **kwargs):
            bodies.append(body)
            return proven_radio_data([body["videoId"], "aaaaaaaaaaa"]), {
                "httpStatus": 200, "authenticated": True,
                "authProof": "sapisid"}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue(
                "seedseedsee", 5, reset=True,
                context={"originKind": "search",
                         "musicVideoType": "MUSIC_VIDEO_TYPE_OMV",
                         "counterpartVideoId": "atvatvatvat"})
        self.assertEqual(bodies[0]["videoId"], "atvatvatvat")
        self.assertEqual(bodies[0]["playlistId"], "RDAMVM" + "atvatvatvat")
        config = bodies[0]["watchEndpointMusicSupportedConfigs"][
            "watchEndpointMusicConfig"]
        self.assertEqual(config["musicVideoType"], "MUSIC_VIDEO_TYPE_ATV")
        self.assertTrue(
            result["diagnostics"]["attempts"][0]["counterpartSeed"])
        self.assertEqual(result["diagnostics"]["source"], "web-account")

    def test_origin_context_and_playlist_exception(self):
        self.connect()
        bodies = []

        def fake_meta(host, endpoint, client, body, **kwargs):
            bodies.append(body)
            return proven_radio_data(["seedseedsee", "aaaaaaaaaaa"]), {
                "httpStatus": 200, "authenticated": True,
                "authProof": "sapisid"}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue(
                "seedseedsee", 5, reset=True,
                context={"originKind": "home",
                         "musicVideoType": "MUSIC_VIDEO_TYPE_ATV",
                         "playlistId": "RDCLAK5uy_home",
                         "params": "wAEB", "index": 3})
            playlist = innertube.radio_queue(
                "seedseedsee", 5, reset=True,
                context={"originKind": "playlist",
                         "musicVideoType": "MUSIC_VIDEO_TYPE_ATV",
                         "playlistId": "PL123"})
        self.assertEqual(bodies[0]["playlistId"], "RDCLAK5uy_home")
        self.assertEqual(bodies[0]["params"], "wAEB")
        self.assertEqual(bodies[0]["index"], 3)
        self.assertEqual(
            result["diagnostics"]["attempts"][0]["paramsKind"],
            "origin-watch")
        self.assertEqual(len(bodies), 1)
        self.assertEqual(playlist["diagnostics"]["source"],
                         "playlist-context")
        self.assertEqual(playlist["tracks"], [])

    def test_unknown_seed_type_not_stamped_atv(self):
        bodies = []

        def fake_meta(host, endpoint, client, body, **kwargs):
            bodies.append(body)
            return radio_data(["seedseedsee"]), {"httpStatus": 200}

        with patch.object(innertube, "_post_with_metadata",
                          side_effect=fake_meta):
            result = innertube.radio_queue("seedseedsee", 5, reset=True)
        config = bodies[0]["watchEndpointMusicSupportedConfigs"][
            "watchEndpointMusicConfig"]
        self.assertNotIn("musicVideoType", config)
        self.assertEqual(
            result["diagnostics"]["attempts"][0]["paramsKind"],
            "unknown-watch")


if __name__ == "__main__":
    unittest.main()
