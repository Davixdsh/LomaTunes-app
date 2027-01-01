"""LomaTunes' own InnerTube provider.

Written from the protocol behaviour of YouTube's internal client API
(the same surface the official web/music clients talk to); no third-party
client code is copied here. It sits behind the existing request_json
contract: same result shapes and the same INNERTUBE_* error codes the player
retry ladder already understands, so no screen changes.

Ads: this provider never requests or renders ad placements; playback uses
the direct CDN stream URL, exactly like the previous extractor did.

Only formats whose URL is delivered ready to play are used. Ciphered
formats (signatureCipher) are skipped instead of executing player JS;
client rotation (PO-token-exempt VISIONOS/IOS_PRODUCER first)
is what supplies direct URLs.
"""

import gzip
import json
import unicodedata
import threading as _threading
import re
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional

from . import auth as _auth
from . import abuse_limiter as _abuse
from . import dash_manifest as _dash
from . import po_token as _po

_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")

# Client identities understood by the internal API. The numeric name is
# sent as X-YouTube-Client-Name; the string name goes in the JSON context.
_CLIENTS = {
    # PO-token-exempt (research 2026-12-29: yt-dlp defaults and
    # live probes treat visionos as exempt; the guide wiki lags the
    # code). Identity must be one coherent form -- context, UA and
    # visitor from the same shape. The previous mix (1.02 context,
    # RealityDevice14,1, native-app UA) delivered fewer formats
    # (19 vs 27 measured) and its URLs took googlevideo 403 on the
    # user's session while the coherent form opened; the same UA
    # rides the googlevideo requests, as the signed URL is bound
    # to this client identity.
    "VISIONOS": {
        "id": "101",
        "version": "1.02",
        "user_agent": (
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) "
            "AppleWebKit/605.1.15 (KHTML, like Gecko) "
            "Version/26.0 Safari/605.1.15"
        ),
        "context": {
            "clientName": "VISIONOS",
            "clientVersion": "1.02",
            "deviceMake": "Apple",
            "deviceModel": "RealityDevice17,1",
            "osName": "visionOS",
            "osVersion": "26.0.23M336",
            "hl": "pt",
            "gl": "BR",
        },
    },
    # PO-token-exempt producer client (2026-11): only H.264+AAC
    # adaptive formats, direct URLs, up to 1080p60 -- exactly the
    # Windows clip profile. No muxed format; pairs remux locally.
    "IOS_PRODUCER": {
        "id": "92", "version": "0.147.945",
        "user_agent": "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
        "context": {"clientName": "IOS_PRODUCER",
                    "clientVersion": "0.147.945",
                    "deviceMake": "Apple", "deviceModel": "iPhone16,2",
                    "osName": "iPhone", "osVersion": "18.3.2.22D82",
                    "hl": "pt", "gl": "BR"},
    },
    "ANDROID_VR": {
        "id": "28",
        "version": "1.65.10",
        "user_agent": (
            "com.google.android.apps.youtube.vr.oculus/1.65.10 "
            "(Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"
        ),
        "context": {
            "clientName": "ANDROID_VR",
            "clientVersion": "1.65.10",
            "deviceMake": "Oculus",
            "deviceModel": "Quest 3",
            "osName": "Android",
            "osVersion": "12L",
            "androidSdkVersion": 32,
            "hl": "pt",
            "gl": "BR",
        },
    },
    "IOS": {
        "id": "5", "version": "20.49.6",
        "user_agent": "com.google.ios.youtube/20.49.6 (iPhone16,2; U; CPU iOS 18_5 like Mac OS X;)",
        "context": {"clientName": "IOS", "clientVersion": "20.49.6",
                    "deviceMake": "Apple", "deviceModel": "iPhone16,2",
                    "osName": "iPhone", "osVersion": "18.5.22F76", "hl": "pt", "gl": "BR"},
    },
    "ANDROID": {
        "id": "3", "version": "21.02.35",
        "user_agent": "com.google.android.youtube/21.02.35 (Linux; U; Android 14) gzip",
        "context": {"clientName": "ANDROID", "clientVersion": "21.02.35",
                    "osName": "Android", "osVersion": "14", "androidSdkVersion": 34,
                    "hl": "pt", "gl": "BR"},
    },
    "WEB": {
        "id": "1",
        "version": "2.20250101.00.00",
        "user_agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
        ),
        "context": {
            "clientName": "WEB",
            "clientVersion": "2.20250101.00.00",
            "hl": "pt",
            "gl": "BR",
        },
    },
    "WEB_REMIX": {
        "id": "67",
        "version": "1.20250101.00.00",
        "user_agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
        ),
        "context": {
            "clientName": "WEB_REMIX",
            "clientVersion": "1.20250101.00.00",
            "hl": "pt",
            "gl": "BR",
        },
    },
    "TVHTML5": {
        "id": "7",
        "version": "7.20250101.00.00",
        "user_agent": (
            "Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Cobalt/24.lts.13.1032720-gold "
            "v8/8.8.278.8-jit gles Starboard/14, "
            "Tizen_TV_Samsung_2021_Tizen_6.0 (Samsung, UN50AU8000, Wired)"
        ),
        "context": {
            "clientName": "TVHTML5",
            "clientVersion": "7.20250101.00.00",
            "deviceMake": "Samsung",
            "deviceModel": "UN50AU8000",
            "osName": "Tizen",
            "osVersion": "6.0",
            "hl": "pt",
            "gl": "BR",
        },
    },
}

# Search filter token for the "songs" shelf on YouTube Music.
_MUSIC_SONGS_PARAMS = "EgWKAQIIAWoMEA4QChADEAQQCRAF"
# Search filter token for the "videos" shelf on YouTube Music: results
# carry the official musicVideoType (OMV = official music video), which
# is the pairing evidence clip identification needs without any login.
_MUSIC_VIDEOS_PARAMS = "EgWKAQIQAWoMEA4QChADEAQQCRAF"
# Search filter token for the "artists" shelf: the unfiltered search
# omits the official artist channel for big names (Stray Kids came
# back as a 5.68k homonym, Davi 2026-12-26); the artists filter
# returns the official channel first with monthly listeners.
_MUSIC_ARTISTS_PARAMS = "EgWKAQIgAWoMEA4QChADEAQQCRAF"


class InnerTubeError(Exception):
    def __init__(self, message: str, code: str = "INNERTUBE_EXTRACTION_ERROR",
                 http_status: int = 0):
        super().__init__(message)
        self.code = code
        self.http_status = int(http_status or 0)


# Safe failure category for diagnostics/logs: a short label derived
# from the error code (or the playability reason category), never the
# raw provider text, a URL, a token or a cookie.
_ERROR_CATEGORIES = {
    "INNERTUBE_PROVIDER_BLOCKED": "bot",
    "INNERTUBE_AUTH_REQUIRED": "auth",
    "INNERTUBE_VIDEO_UNAVAILABLE": "unavailable",
    "INNERTUBE_FORMAT_NOT_FOUND": "format",
    "INNERTUBE_TIMEOUT": "timeout",
    "NETWORK_ERROR": "network",
    "PYTHON_ERROR": "python",
    "INNERTUBE_EXTRACTION_ERROR": "extraction",
    "WINDOWS_MP4_NOT_FOUND": "format",
    "WINDOWS_VIDEO_STREAM_UNAVAILABLE": "format",
    "WINDOWS_AUDIO_STREAM_UNAVAILABLE": "format",
    "FFMPEG_UNAVAILABLE": "ffmpeg",
    "FFMPEG_REMUX_FAILED": "ffmpeg",
    "FFMPEG_TIMEOUT": "ffmpeg",
    "CANCELLED": "cancelled",
    "DISK_FULL": "storage",
    "OFFLINE_WRITE_ERROR": "storage",
    "IDENTITY_MISMATCH": "identity",
    "WINDOWS_MP4_INVALID_OUTPUT": "format",
    "WINDOWS_MP4_CACHE_LOCKED": "storage",
}


def error_category(code: str = "", exception=None) -> str:
    category = str(getattr(exception, "reason_category", "") or "")
    if category:
        return re.sub(r"[^A-Za-z0-9_-]", "", category)[:40]
    return _ERROR_CATEGORIES.get(
        str(code or getattr(exception, "code", "") or ""), "other")


def scrub_provider_text(text: str) -> str:
    """Provider text fit for a final error message/log.

    The raw playability status token must never surface as the
    user-facing error: it reads as "you must log in" even when it
    was the antibot refusing one anonymous client, and playback is
    required to work with no account at all. The structured code
    and category carry the diagnosis instead.
    """
    return re.sub(r"LOGIN_REQUIRED", "auth-required", str(text or ""))


def _normalize_purpose(purpose) -> str:
    return "prefetch" if str(purpose or "") == "prefetch" else "playback"


# Anonymous refusals a second anonymous pass (fresh visitor/cpn,
# other host, rotated client order) can plausibly overturn: the
# antibot, an auth demand aimed at that client identity, or a
# network failure. Format/unavailable answers describe the video
# itself, so re-asking anonymously only burns the antibot surface.
_RETRYABLE_ANONYMOUS_CODES = frozenset({
    "INNERTUBE_PROVIDER_BLOCKED", "INNERTUBE_AUTH_REQUIRED",
    "NETWORK_ERROR", "INNERTUBE_TIMEOUT",
})


def _retryable_anonymous(errors) -> bool:
    return any(not use_account
               and error.code in _RETRYABLE_ANONYMOUS_CODES
               for error, _client, use_account in errors)


def _account_attempts(purpose: str):
    """Account-reserve clients, or [] when the account must not run.

    Prefetch is anonymous-only: background preparation of the next
    tracks never spends the connected account (and never risks
    account history/activity for a track that may not play); the
    account is only the reserve for a track actually playing. An
    expired web session is skipped outright -- sending it only
    earns another refusal and can mask the anonymous diagnosis;
    only a connected session rides along, plus the OAuth TV token.
    """
    if _normalize_purpose(purpose) == "prefetch":
        return []
    attempts = []
    if _auth.web_session_snapshot()["state"] == "connected":
        attempts.append(("WEB", True))
    if _auth.access_token():
        attempts.append(("TVHTML5", True))
    return attempts


def _account_skip_reason(purpose: str) -> str:
    """Why the account reserve cannot run (diagnostics only)."""
    if _normalize_purpose(purpose) == "prefetch":
        return "prefetch"
    state = _auth.web_session_snapshot()["state"]
    if state == "expired" and not _auth.access_token():
        return "expired-session"
    if state != "connected" and not _auth.access_token():
        return "no-credential"
    return ""


def clip_logged_in() -> bool:
    """True when the active profile has its own usable account.

    Davi (2026-12-29): a logged-in profile's videoclip goes through
    that person's account route and never generates an anonymous PO
    token; a logged-out profile generates its own isolated token.
    Prefetch never spends the account (history/activity), so callers
    combine this with purpose.
    """
    return bool(_account_attempts("playback"))


def _clip_acquire(kind):
    """Count one clip-path network call on Davi's abuse limiter.

    50/minute per profile; the 51st blocks the clip path for 1 hour
    (audio already playing is not on this path). Raises InnerTubeError
    with code CLIP_ABUSE_BLOCKED so the JS ladder falls back to the
    studio audio and the session breaker keeps the next tracks there.
    """
    try:
        _abuse.acquire(_auth.profile_id(), kind=kind)
    except _abuse.AbuseBlocked as exc:
        error = InnerTubeError(str(exc), "CLIP_ABUSE_BLOCKED")
        error.retry_after_seconds = exc.retry_after_seconds
        raise error


def _read_json(response) -> Dict[str, Any]:
    """Read a JSON response, honouring gzip when the server sends it.

    Large player responses are the ones that matter here: without an
    explicit gzip offer the VISIONOS player body can arrive truncated
    (IncompleteRead) on some networks/hosts, which silently removed the
    only client that offers a playable videoclip (HLS) while audio kept
    working from adaptive formats on other clients.
    """
    raw = response.read()
    encoding = ""
    try:
        encoding = str(response.headers.get("Content-Encoding") or "")
    except Exception:
        encoding = ""
    if "gzip" in encoding.lower() or raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return json.loads(raw.decode("utf-8", "replace"))


def video_id_from_url(url: str) -> str:
    text = str(url or "").strip()
    if _VIDEO_ID_RE.match(text):
        return text
    match = re.search(r"(?:v=|youtu\.be/|shorts/|embed/|live/)([A-Za-z0-9_-]{11})", text)
    return match.group(1) if match else ""


def is_googlevideo_url(url: str) -> bool:
    """True only for an https URL on a googlevideo.com host.

    Signed stream URLs are bearer-like: following one (or a redirect
    from one) to an arbitrary host would hand the signature and the
    client identity headers to that host. Every route that fetches
    a stream URL -- probe, progressive download, remux sides --
    validates the initial URL and every redirect target with this.
    """
    try:
        parsed = urllib.parse.urlsplit(str(url or ""))
    except ValueError:
        return False
    host = (parsed.hostname or "").lower()
    return (parsed.scheme == "https"
            and (host == "googlevideo.com"
                 or host.endswith(".googlevideo.com"))
            and not parsed.username and not parsed.password)


class _GoogleVideoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Redirects stay on googlevideo.com, bounded in count."""

    max_redirections = 5

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not is_googlevideo_url(newurl):
            raise urllib.error.HTTPError(
                req.full_url, code,
                "Redirect fora do googlevideo recusado", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers,
                                        newurl)


_GOOGLEVIDEO_OPENER = urllib.request.build_opener(
    _GoogleVideoRedirectHandler())


def googlevideo_urlopen(request, timeout=None):
    """urlopen for signed stream URLs: host + redirects validated.

    The final URL is checked too, in case a handler chain ever
    lands somewhere the redirect check did not see.
    """
    url = request.full_url if hasattr(request, "full_url") else str(request)
    if not is_googlevideo_url(url):
        raise urllib.error.URLError("stream URL host recusado")
    response = _GOOGLEVIDEO_OPENER.open(request, timeout=timeout)
    final = ""
    try:
        final = response.geturl() or ""
    except Exception:
        final = ""
    if final and not is_googlevideo_url(final):
        try:
            response.close()
        except Exception:
            pass
        raise urllib.error.URLError("stream redirect host recusado")
    return response


def stream_url_expiry(url: str) -> int:
    """Unix expiry declared by a signed URL (``expire``), or 0."""
    try:
        query = urllib.parse.parse_qs(
            urllib.parse.urlsplit(str(url or "")).query)
        return int((query.get("expire") or ["0"])[0])
    except (TypeError, ValueError):
        return 0


def _expected_video_id(url: str, expected: str = "") -> str:
    """The identity an extraction must prove, or raise.

    The caller (bridge) passes the track's own video id; the URL is
    only a carrier. If they disagree the extraction would silently
    play a different version (the audio ATV instead of the clip
    OMV), so that is an error before any client is spent.
    """
    from_url = video_id_from_url(url)
    wanted = str(expected or "").strip()
    if wanted and not _VIDEO_ID_RE.match(wanted):
        raise InnerTubeError("Identidade de vídeo inválida",
                             "IDENTITY_MISMATCH")
    if wanted and from_url and wanted != from_url:
        raise InnerTubeError(
            "A URL não corresponde ao vídeo esperado",
            "IDENTITY_MISMATCH")
    return wanted or from_url


def _response_video_id(data: Dict[str, Any]) -> str:
    details = data.get("videoDetails") or {}
    return str(details.get("videoId") or "")


def _identity_error(data: Dict[str, Any], video_id: str):
    """InnerTubeError when a player response is another video.

    Responses without videoDetails.videoId cannot prove identity
    either way and are not rejected on that alone; a present,
    different id is proof the wrong version was extracted.
    """
    actual = _response_video_id(data)
    if actual and video_id and actual != video_id:
        error = InnerTubeError(
            "O provedor devolveu outro vídeo", "IDENTITY_MISMATCH")
        error.reason_category = "identity"
        return error
    return None


_VISITOR_CACHE = {}


def _extract_visitor_data(node):
    """Find the visitor token in a sw.js_data / responseContext payload."""
    if isinstance(node, dict):
        value = node.get("visitorData")
        if isinstance(value, str) and len(value) > 20:
            return value
        for item in node.values():
            found = _extract_visitor_data(item)
            if found:
                return found
    elif isinstance(node, list):
        for item in node:
            found = _extract_visitor_data(item)
            if found:
                return found
    elif isinstance(node, str) and node.startswith("Cgt") and len(node) > 40:
        return node
    return ""


def _visitor_data(force=False, key="anonymous"):
    """Visitor session for one auth context, cached per key.

    Anonymous web calls fetch sw.js_data. A web-session context starts
    empty and only learns its visitor id from authenticated responses,
    so identities never mix between profiles or with anonymous use.
    """
    entry = _VISITOR_CACHE.setdefault(
        key, {"data": "", "fetched_at": 0.0, "failed_at": 0.0})
    if entry["data"] and not force and time.monotonic() - entry["fetched_at"] < 3600:
        return entry["data"]
    if key != "anonymous":
        return entry["data"]
    if not force and not entry["data"] and time.monotonic() - entry["failed_at"] < 60:
        return ""
    try:
        request = urllib.request.Request(
            "https://music.youtube.com/sw.js_data",
            headers={"User-Agent": _CLIENTS["WEB_REMIX"]["user_agent"],
                     "Referer": "https://music.youtube.com/"})
        with urllib.request.urlopen(request, timeout=2.5) as response:
            raw = response.read().decode("utf-8", "replace")
        if raw.startswith(")]}'"):
            raw = raw[4:]
        found = _extract_visitor_data(json.loads(raw))
        if found:
            entry["data"], entry["fetched_at"] = found, time.monotonic()
        else:
            entry["failed_at"] = time.monotonic()
    except Exception:
        entry["failed_at"] = time.monotonic()
    return entry["data"]


def _remember_visitor(key, value):
    if value:
        entry = _VISITOR_CACHE.setdefault(
            key, {"data": "", "fetched_at": 0.0, "failed_at": 0.0})
        entry["data"], entry["fetched_at"] = value, time.monotonic()


_LAST_POST_DEGRADED = False
_LAST_POST_AUTHENTICATED = False
# Per-thread: catalog searches run on worker threads, and one
# search's source label must never be read as another's (the JS
# cache scope is keyed by it).
_SEARCH_INFO_LOCAL = _threading.local()


def _set_search_info(info: Dict[str, Any]) -> None:
    _SEARCH_INFO_LOCAL.info = dict(info)


def last_search_info() -> Dict[str, Any]:
    """Whether the last search on this thread ran as the account."""
    return dict(getattr(_SEARCH_INFO_LOCAL, "info", {}) or {})


def _set_cookie_headers(headers):
    if headers is None:
        return []
    try:
        values = headers.get_all("Set-Cookie")
        if values:
            return list(values)
    except Exception:
        pass
    try:
        value = headers.get("Set-Cookie")
        return [value] if value else []
    except Exception:
        return []


def _request_context(client_name, context_client):
    context = {"client": context_client}
    if client_name == "WEB_REMIX":
        context["user"] = {"lockedSafetyMode": False}
    return context


def _post_with_metadata(host: str, endpoint: str, client_name: str,
                        body: Dict[str, Any], timeout: float = 12.0,
                        account_required: bool = False,
                        auth_mode: str = "oauth",
                        auth_override=None, query: str = "",
                        visitor_data: str = ""):
    """One InnerTube POST. Returns (data, metadata).

    auth_mode decides which credential may ride along:
    - "oauth": TVHTML5 Bearer only; web clients go anonymous;
    - "web": the YouTube Music web session (home/radio/menu and the
      user-facing music search only -- never extraction, downloads,
      history or library);
    - "none": anonymous.
    Metadata carries status and Set-Cookie headers (values stay in
    Python; they are persisted to the jar or discarded, never logged
    or returned to JS). "authenticated" means real proof rode along
    (SAPISID hash for the web session, Bearer for OAuth) -- a Cookie
    header with only visitor/preference cookies is not an account --
    and "authProof" is the safe label of that proof ("sapisid",
    "oauth" or ""), fit for diagnostics/logs.
    """
    client = _CLIENTS[client_name]
    web_client = client_name in ("WEB", "WEB_REMIX", "TVHTML5")
    profile = _auth.profile_id()
    generation = _auth.web_generation()
    visitor_key = (f"{profile}:web:{generation}" if auth_mode == "web"
                   else "anonymous")
    context_client = dict(client["context"])
    # An explicitly minted anonymous visitor (second extraction
    # pass) rides in the context exactly like a native client's;
    # otherwise only the web clients carry a visitor session.
    visitor = str(visitor_data or "") or (
        _visitor_data(key=visitor_key) if client_name in (
            "WEB", "WEB_REMIX") else "")
    if visitor:
        context_client["visitorData"] = visitor
    if not web_client:
        context_client.setdefault("clientScreen", "WATCH")
        context_client.setdefault("platform", "MOBILE")
    if client_name == "WEB_REMIX":
        # The official Music web client always carries these; without
        # context.user / utcOffsetMinutes the request shape is not the
        # signed-in web client the account queue is personalized for.
        offset = getattr(time.localtime(), "tm_gmtoff", None)
        if offset is not None:
            context_client.setdefault("utcOffsetMinutes", int(offset // 60))
    payload = {"context": _request_context(client_name, context_client)}
    payload.update(body)
    if auth_override is not None:
        auth = dict(auth_override)
        proof = _auth.auth_proof(auth)
    elif auth_mode == "web":
        auth, proof = _auth.auth_headers_with_proof(
            f"https://{host}", client_name, purpose="web")
    elif auth_mode == "oauth" and client_name == "TVHTML5":
        auth, proof = _auth.auth_headers_with_proof(
            f"https://{host}", client_name)
    else:
        auth, proof = {}, ""

    meta = {"httpStatus": 0, "setCookie": [],
            "authenticated": bool(proof), "authProof": proof,
            "degraded": False}

    def _send(headers_auth, send_payload=None):
        headers = {
            "Content-Type": "application/json",
            "User-Agent": client["user_agent"],
            "X-YouTube-Client-Name": client["id"],
            "X-YouTube-Client-Version": client["version"],
            "Accept-Encoding": "gzip",
            **headers_auth,
        }
        if web_client:
            # SAPISIDHASH is computed over this exact origin; the
            # official client sends it as Origin as well as X-Origin.
            # Without Origin the proof can be ignored and the answer
            # silently degrades to a generic, unpersonalized one.
            headers["Origin"] = f"https://{host}"
            headers["X-Origin"] = f"https://{host}"
            if auth_mode == "web" or auth_override is not None:
                # First (only) account of the captured browser profile.
                headers["X-Goog-AuthUser"] = "0"
            headers["Referer"] = ("https://www.youtube.com/tv"
                                  if client_name == "TVHTML5"
                                  else f"https://{host}/")
            if visitor:
                headers["X-Goog-Visitor-Id"] = visitor
        request = urllib.request.Request(
            f"https://{host}/youtubei/v1/{endpoint}?prettyPrint=false{query}",
            data=json.dumps(
                send_payload if send_payload is not None else payload
            ).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=timeout) as response:
            meta["httpStatus"] = int(getattr(response, "status", 200) or 200)
            meta["setCookie"] = _set_cookie_headers(getattr(response, "headers", None))
            return _read_json(response)

    def _minimal_payload():
        keep = ("videoId", "query", "params", "browseId", "continuation",
                "playlistId", "isAudioOnly",
                "enablePersistentPlaylistPanel", "tunerSettingValue", "index",
                "watchEndpointMusicSupportedConfigs",
                "racyCheckOk", "contentCheckOk")
        minimal = {"context": _request_context(
            client_name, dict(client["context"]))}
        minimal.update({key: body[key] for key in keep if key in body})
        return minimal

    def _persist_rotation():
        # Cookie rotation belongs to the stored jar only when this
        # request really authenticated with it (SAPISID proof, not a
        # candidate override, not an anonymous retry) and the
        # profile/generation did not move.
        if (auth_mode == "web" and auth_override is None
                and meta["authProof"] == "sapisid"
                and meta["setCookie"]):
            _auth.apply_set_cookie(meta["setCookie"], host,
                                   profile, generation)

    global _LAST_POST_DEGRADED, _LAST_POST_AUTHENTICATED
    _LAST_POST_DEGRADED = False
    _LAST_POST_AUTHENTICATED = bool(proof)
    try:
        try:
            try:
                data = _send(auth)
            except urllib.error.HTTPError as first_exc:
                meta["httpStatus"] = first_exc.code
                meta["setCookie"] = _set_cookie_headers(getattr(first_exc, "headers", None))
                if first_exc.code != 400:
                    raise
                data = _send(auth, _minimal_payload())
        except urllib.error.HTTPError as exc:
            meta["httpStatus"] = exc.code
            meta["setCookie"] = _set_cookie_headers(getattr(exc, "headers", None))
            recovered = None
            # OAuth recovery: a Bearer rejected before its stored
            # expiry gets one forced refresh, as TVHTML5 only. The web
            # session never falls back to anonymous on account
            # surfaces, and never substitutes for a dead Bearer.
            if (auth_mode == "oauth" and client_name == "TVHTML5" and auth
                    and exc.code in (401, 403) and _auth.force_refresh()):
                refreshed, refreshed_proof = \
                    _auth.auth_headers_with_proof(f"https://{host}",
                                                  client_name)
                if refreshed and refreshed != auth:
                    try:
                        recovered = _send(refreshed)
                        auth = refreshed
                        meta["authenticated"] = bool(refreshed_proof)
                        meta["authProof"] = refreshed_proof
                        _LAST_POST_AUTHENTICATED = bool(refreshed_proof)
                    except urllib.error.HTTPError as retry_exc:
                        exc = retry_exc
                        meta["httpStatus"] = exc.code
                        meta["setCookie"] = _set_cookie_headers(getattr(exc, "headers", None))
            if recovered is not None:
                data = recovered
            elif auth and exc.code in (400, 401, 403) \
                    and not account_required and auth_mode != "web":
                print(f"[InnerTube] account auth rejected http={exc.code} "
                      f"endpoint={endpoint} anonymous retry", flush=True)
                meta["degraded"] = True
                meta["authenticated"] = False
                meta["authProof"] = ""
                _LAST_POST_DEGRADED = True
                _LAST_POST_AUTHENTICATED = False
                _visitor_data(force=True)
                data = _send({})
            else:
                raise
        found = _extract_visitor_data((data.get("responseContext") or {}))
        if found and not visitor_data:
            # A one-shot minted visitor stays one-shot: remembering
            # it as the shared anonymous web visitor would mix the
            # extraction identity into search/home surfaces.
            _remember_visitor(visitor_key, found)
        _persist_rotation()
        return data, meta
    except urllib.error.HTTPError as exc:
        meta["httpStatus"] = exc.code
        meta["setCookie"] = _set_cookie_headers(getattr(exc, "headers", None))
        _persist_rotation()
        detail = ""
        try:
            body = json.loads(exc.read().decode("utf-8", "replace"))
            detail = scrub_provider_text(str(((body.get("error") or {}).get("message")) or ""))[:160]
        except Exception:
            pass
        error = InnerTubeError(
            f"InnerTube HTTP {exc.code}" + (f": {detail}" if detail else ""),
            "INNERTUBE_PROVIDER_BLOCKED" if exc.code in (400, 401, 403, 429)
            else "NETWORK_ERROR",
            http_status=exc.code)
        error.meta = meta
        raise error
    except InnerTubeError:
        raise
    except Exception as exc:
        # A recovery attempt (minimal payload, OAuth refresh or the
        # anonymous retry) can fail on the network after the first
        # answer already carried an HTTP status: keep that status on
        # the final error instead of reporting httpStatus=0 for a
        # recovery that started from a real 401/403/429.
        recovered_status = int(meta.get("httpStatus") or 0)
        error = InnerTubeError(
            f"InnerTube network error: {type(exc).__name__}", "NETWORK_ERROR",
            http_status=recovered_status if recovered_status >= 400 else 0)
        error.meta = meta
        raise error


def _post(host: str, endpoint: str, client_name: str, body: Dict[str, Any],
          timeout: float = 12.0, account_required: bool = False,
          auth_mode: str = "oauth", auth_override=None,
          visitor_data: str = "") -> Dict[str, Any]:
    data, _meta = _post_with_metadata(
        host, endpoint, client_name, body, timeout=timeout,
        account_required=account_required, auth_mode=auth_mode,
        auth_override=auth_override, visitor_data=visitor_data)
    return data


def _runs_text(node: Any) -> str:
    if isinstance(node, dict):
        if isinstance(node.get("simpleText"), str):
            return node["simpleText"]
        runs = node.get("runs")
        if isinstance(runs, list):
            return "".join(str(run.get("text", "")) for run in runs if isinstance(run, dict))
    return ""


def _walk(node: Any):
    if isinstance(node, dict):
        yield node
        for value in node.values():
            yield from _walk(value)
    elif isinstance(node, list):
        for value in node:
            yield from _walk(value)


def _duration_seconds(text: str) -> int:
    parts = [part for part in str(text or "").split(":") if part.strip().isdigit()]
    seconds = 0
    for part in parts:
        seconds = seconds * 60 + int(part)
    return seconds


def _best_thumbnail(thumbnails: Any) -> str:
    best, best_area = "", -1
    for thumb in thumbnails or []:
        if not isinstance(thumb, dict) or not thumb.get("url"):
            continue
        area = int(thumb.get("width") or 0) * int(thumb.get("height") or 0)
        if area >= best_area:
            best, best_area = str(thumb["url"]), area
    return best


def _thumbnail_aspect(thumbnails: Any) -> float:
    """Width/height of the largest thumbnail (0 when unknown).

    Home shelves mix square album/playlist art with 16:9 video
    thumbnails; the UI sizes each shelf's artwork box from this so
    a video cover is shown 16:9 instead of letterboxed in a square
    (the grey band over Favoritos antigos in Davi's 0.6.1 photo).
    """
    best_aspect, best_area = 0.0, -1
    for thumb in thumbnails or []:
        if not isinstance(thumb, dict):
            continue
        width = int(thumb.get("width") or 0)
        height = int(thumb.get("height") or 0)
        if width > 0 and height > 0 and width * height >= best_area:
            best_area = width * height
            best_aspect = round(width / height, 4)
    return best_aspect


# ---------------------------------------------------------------------------
# Search
# ---------------------------------------------------------------------------

# Category labels YouTube prefixes to the artist line ("Song \u2022 Artist",
# localized). They are shelf metadata, never part of the artist name:
# a contaminated artist ("M\u00fasica \u2022 Stray Kids", the whole subtitle,
# or "M\u00fasica" alone) breaks lyrics lookup and the audio/clip flip
# search built from it. Only the music search used to strip it; every
# parser below now cleans through this single helper (mirrors
# cleanArtistName in the shared JS artistService).
#
# Rules: a category label alone is not an artist (""); with a bullet /
# middot / pipe separator the artist is the first non-category segment
# (the rest of a subtitle is album/year/duration/views metadata);
# without a separator the name is kept verbatim, so a real artist
# called "Music ..." / "Single ..." / "Album ..." is never erased.
_CATEGORY_LABELS = {
    "song", "songs", "music", "musica", "musicas", "cancion",
    "canciones", "chanson", "chansons", "video", "videos", "clip",
    "clips", "clipe", "clipes", "single", "singles", "album", "albums",
    "ep", "eps", "playlist", "playlists", "audio", "track", "faixa",
    "tema", "titre", "titel", "lied", "musik", "canzone", "brano",
    "nummer", "videoclipe", "official video", "video oficial",
    "official audio", "audio oficial", "music video",
    "official music video", "clipe oficial",
}
_CATEGORY_SEPARATOR_RE = re.compile(r"[\u2022\u00b7|]")


def _fold_label(text: str) -> str:
    plain = unicodedata.normalize("NFKD", str(text or "").casefold())
    plain = "".join(c for c in plain if not unicodedata.combining(c))
    return " ".join(re.findall(r"[^\W_]+", plain, flags=re.UNICODE))


def _is_category_label(text) -> bool:
    return _fold_label(text) in _CATEGORY_LABELS


def _is_subtitle_metadata(segment) -> bool:
    text = str(segment or "").strip()
    return (_is_category_label(text)
            or re.fullmatch(r"\d{4}", text) is not None
            or re.fullmatch(r"\d+(:\d{2})+", text) is not None
            or re.fullmatch(
                r"[\d.,]+\s*(?:mi|mil|k|m|b)?\s*(?:de\s+)?"
                r"(?:visualiza\w*|views?|reprodu\w*|plays?)",
                text, re.IGNORECASE) is not None)


def _clean_artist_name(artist) -> str:
    """The real artist from a possibly contaminated value, or ""."""
    if isinstance(artist, dict):
        artist = artist.get("name") or artist.get("title") or artist.get("text") or ""
    text = str(artist or "").strip()
    if not text:
        return ""
    if not _CATEGORY_SEPARATOR_RE.search(text):
        return "" if _is_category_label(text) else text
    for segment in _CATEGORY_SEPARATOR_RE.split(text):
        segment = segment.strip()
        if segment and not _is_subtitle_metadata(segment):
            return segment
    return ""


def _artist_from_subtitle(text) -> str:
    """Artist from a whole shelf subtitle/byline string."""
    return _clean_artist_name(text)


def _artist_from_parts(parts):
    """(artist, remaining parts) from subtitle segments.

    Category/metadata segments are skipped wherever they lead, so
    ["M\u00fasica", "Stray Kids", "Album"] and ["Stray Kids", "Album"]
    both yield the artist, and ["M\u00fasica"] alone yields "" instead of
    the category posing as the artist.
    """
    segments = [str(part or "").strip() for part in (parts or [])]
    for index, segment in enumerate(segments):
        if not segment or _is_subtitle_metadata(segment):
            continue
        artist = _clean_artist_name(segment)
        if artist:
            return artist, [part for part in segments[index + 1:] if part]
    return "", []


def _clean_track_artist_fields(track):
    """Copy of a track dict with artist-shaped fields cleaned."""
    if not isinstance(track, dict):
        return track
    cleaned = dict(track)
    artists = []
    for entry in track.get("artists") or []:
        name = _clean_artist_name(entry)
        if name and name not in artists:
            artists.append({"name": name} if isinstance(entry, dict) else name)
    if "artists" in track:
        cleaned["artists"] = artists
    for field in ("channel", "channelTitle", "uploader", "author"):
        if field in track:
            cleaned[field] = _clean_artist_name(track.get(field))
    names = [_clean_artist_name(entry) for entry in artists]
    cleaned["artist"] = (_clean_artist_name(track.get("artist"))
                         or " feat. ".join(name for name in names if name))
    return cleaned


def _endpoint_music_video_type(endpoint: Any) -> str:
    """The item's real musicVideoType, or "" when it carries none."""
    if not isinstance(endpoint, dict):
        return ""
    return str((((endpoint.get("watchEndpointMusicSupportedConfigs") or {})
                  .get("watchEndpointMusicConfig") or {})
                 .get("musicVideoType") or ""))


_QUEUE_CONTEXT_ORIGINS = ("search", "home", "album", "artist",
                          "playlist", "queue", "unknown")
_PLAYLIST_ID_RE = re.compile(r"^[A-Za-z0-9_-]{2,128}$")
_WATCH_PARAMS_RE = re.compile(r"^[A-Za-z0-9_\-=%+]{1,512}$")


def _queue_context(endpoint, origin_kind="unknown"):
    """Watch context the site would carry from this click, if any.

    Only the fields a next request needs: origin kind, the real
    musicVideoType, and the endpoint's own playlistId/params/index.
    Values are validated here and never logged (kinds/hash only).
    A bare search song carries only videoId+type, which is exactly
    the site's entry too: its queue is the RDAMVM automix.
    """
    if not isinstance(endpoint, dict):
        endpoint = {}
    context = {"originKind": origin_kind
               if origin_kind in _QUEUE_CONTEXT_ORIGINS else "unknown",
               "musicVideoType": _endpoint_music_video_type(endpoint)}
    playlist_id = str(endpoint.get("playlistId") or "")
    if _PLAYLIST_ID_RE.match(playlist_id):
        context["playlistId"] = playlist_id
    params = str(endpoint.get("params") or "")
    if _WATCH_PARAMS_RE.match(params):
        context["params"] = params
    index = endpoint.get("index")
    if isinstance(index, int) and 0 <= index <= 100000:
        context["index"] = index
    return context


def _watch_endpoint_for(item, video_id):
    """The watchEndpoint for this item's own video, wherever the
    renderer shape hides it (navigationEndpoint, onSelectCommand,
    lockup onTap innertubeCommand...). An endpoint for a different
    video (a menu/related target) is never this track's identity.
    """
    best = {}
    for node in _walk(item):
        endpoint = node.get("watchEndpoint")
        if not isinstance(endpoint, dict):
            continue
        if str(endpoint.get("videoId") or "") != video_id:
            continue
        if _endpoint_music_video_type(endpoint):
            return endpoint
        best = best or endpoint
    return best


def _track_identity_fields(item, video_id, origin_kind="unknown"):
    """Type/counterpart identity a history/home track must keep.

    The TV history path used to emit id/title/artist only: no
    musicVideoType, no counterpart, no queue context, so a clip
    from account history could never flip or even prove it was
    the OMV. Whatever the item actually carries is preserved;
    absence stays absence (no invented type, no claimed
    counterpartAbsent).
    """
    endpoint = _watch_endpoint_for(item, video_id)
    video_type = _endpoint_music_video_type(endpoint)
    fields = {
        "videoType": video_type,
        "musicVideoType": video_type,
        "queueContext": _queue_context(endpoint, origin_kind),
    }
    content_type = str(item.get("contentType") or "") \
        if isinstance(item, dict) else ""
    if content_type:
        fields["contentType"] = content_type
    wrapper = None
    if isinstance(item, dict):
        if isinstance(item.get("playlistPanelVideoWrapperRenderer"), dict):
            wrapper = item["playlistPanelVideoWrapperRenderer"]
        elif isinstance(item.get("counterpart"), list):
            wrapper = item
    if wrapper is not None:
        counterpart = _counterpart_metadata(wrapper, video_id)
        if counterpart:
            fields["counterpart"] = counterpart
            context = dict(fields["queueContext"])
            context["counterpartVideoId"] = counterpart["videoId"]
            fields["queueContext"] = context
    badges = json.dumps(item.get("badges") or []) \
        if isinstance(item, dict) else ""
    if "LIVE" in badges.upper():
        fields["isLive"] = True
        fields["is_live"] = True
    return fields


def _tv_account_search(query: str, max_results: int):
    """Regular-YouTube clip search as the connected account.

    Only the Clips mode uses this: clips search regular YouTube, and
    TVHTML5 is the OAuth token's own client there. Music search never
    comes here (see search_music). Returns [] on any failure so the
    caller falls back to the regular web search unchanged.
    """
    if not _auth.access_token():
        return []
    try:
        data = _post("www.youtube.com", "search", "TVHTML5",
                     {"query": query}, timeout=8, account_required=True)
    except InnerTubeError:
        return []
    tracks = _home_tracks(data, max_results)
    if tracks:
        _set_search_info({"account": True, "degraded": False})
    return tracks


def _parse_music_search(data, max_results: int) -> List[Dict[str, Any]]:
    """Songs from a WEB_REMIX Songs-filter response, ATV-proven only."""
    tracks: List[Dict[str, Any]] = []
    seen = set()
    for node in _walk(data):
        item = node.get("musicResponsiveListItemRenderer")
        if not isinstance(item, dict):
            continue
        overlay = (((item.get("overlay") or {}).get("musicItemThumbnailOverlayRenderer") or {})
                   .get("content") or {}).get("musicPlayButtonRenderer") or {}
        endpoint = (overlay.get("playNavigationEndpoint") or {}).get("watchEndpoint") or {}
        video_id = endpoint.get("videoId", "")
        video_type = _endpoint_music_video_type(endpoint)
        columns = item.get("flexColumns") or []
        texts = []
        for column in columns:
            renderer = (column or {}).get("musicResponsiveListItemFlexColumnRenderer") or {}
            texts.append(_runs_text(renderer.get("text")))
        # Only a proven ATV (audio track) is a song. OMV/UGC/
        # OFFICIAL_SOURCE/generic or untyped items are rejected, never
        # stamped as songs: the type shown is the item's real type.
        if video_type != "MUSIC_VIDEO_TYPE_ATV":
            continue
        if not _VIDEO_ID_RE.match(video_id or "") or video_id in seen or not texts or not texts[0]:
            continue
        # Second column reads "Song • Artist • Album • 3:45" (parts vary).
        parts = [part.strip() for part in (texts[1] if len(texts) > 1 else "").split("•") if part.strip()]
        duration = 0
        if parts and re.fullmatch(r"\d+(:\d{2})+", parts[-1]):
            duration = _duration_seconds(parts.pop())
        artist, rest = _artist_from_parts(parts)
        artist_refs = _artist_refs_from_columns(columns)
        album = rest[0] if rest and not _is_subtitle_metadata(rest[0]) else None
        thumbs = (((item.get("thumbnail") or {}).get("musicThumbnailRenderer") or {})
                  .get("thumbnail") or {}).get("thumbnails") or []
        seen.add(video_id)
        tracks.append({
            "id": video_id,
            "videoId": video_id,
            "title": texts[0],
            "artist": artist,
            "artists": _merged_artists(artist_refs, artist),
            "artistBrowseId": _primary_artist_browse_id(
                artist_refs, artist),
            "album": {"name": album} if album else None,
            "duration": duration,
            "thumbnails": thumbs,
            "uri": f"https://www.youtube.com/watch?v={video_id}",
            "sourceName": "youtube_music",
            "resultType": "song",
            "videoType": video_type,
            "musicVideoType": video_type,
            "queueContext": _queue_context(endpoint, "search"),
        })
        if len(tracks) >= max_results:
            break
    return tracks


def _music_search_post(query: str, auth_mode: str):
    return _post_with_metadata(
        "music.youtube.com", "search", "WEB_REMIX",
        {"query": query, "params": _MUSIC_SONGS_PARAMS}, timeout=8,
        account_required=(auth_mode == "web"), auth_mode=auth_mode)


def search_music(query: str, max_results: int = 15,
                 personalized: bool = False) -> List[Dict[str, Any]]:
    # Default rule: music search always searches YouTube Music
    # (WEB_REMIX with the official Songs filter, proven ATV only) and
    # clip search always searches regular YouTube (search_video). The
    # OAuth token (TVHTML5, a non-music client whose generic videos
    # are not songs) never rides on it, signed in or out.
    #
    # Only the user-facing Músicas search opts in with
    # personalized=True: then a connected web session of the active
    # profile authenticates the very same WEB_REMIX Songs request
    # through the same SAPISID-proof mechanism as Home/queue, so the
    # ranking is the account's. Internal matching searches (flip,
    # playlist import, recommendations) stay anonymous, and with no
    # web session this is exactly the anonymous search. A failed or
    # expired session falls back to anonymous LABELLED as such
    # (source youtube-music-anonymous-fallback, degraded, safe
    # accountState/code) -- never masked as the account.
    account_state = ""
    account_code = ""
    if personalized:
        web = _auth.web_session_snapshot()
        if web["state"] in ("connected", "expired"):
            try:
                data, meta = _music_search_post(query, "web")
                if not meta.get("authenticated") \
                        or meta.get("authProof") != "sapisid":
                    # Stored session, but no SAPISID proof rode along:
                    # this answer is NOT the account's ranking.
                    error = InnerTubeError(
                        "Web session sent no SAPISID proof to Music",
                        "WEB_SESSION_NO_COOKIES", http_status=401)
                    error.meta = meta
                    raise error
                tracks = _parse_music_search(data, max_results)
                if tracks:
                    if web["state"] == "expired":
                        _auth.mark_web_session_validated(
                            web["accountName"], web["avatarUrl"])
                    _set_search_info({
                        "account": True, "degraded": False,
                        "source": "youtube-music-account",
                        "client": "WEB_REMIX", "authProof": "sapisid",
                        "accountState": "ok", "code": ""})
                    print("[InnerTube] music search "
                          "source=youtube-music-account authProof=sapisid",
                          flush=True)
                    return tracks
                account_state, account_code = "empty", ""
            except InnerTubeError as exc:
                account_code = exc.code
                if exc.http_status == 401:
                    account_state = "expired"
                    _auth.mark_web_session_expired()
                else:
                    account_state = "error"
                    _auth.mark_web_session_error(
                        exc.code or "WEB_SESSION_ERROR")
        else:
            account_state = "disconnected"
    data, _meta = _music_search_post(query, "none")
    degraded = account_state in ("expired", "error", "empty")
    _set_search_info({
        "account": False, "degraded": degraded,
        "source": ("youtube-music-anonymous-fallback" if degraded
                   else "youtube-music"),
        "client": "WEB_REMIX", "authProof": "",
        "accountState": account_state, "code": account_code})
    if degraded:
        print("[InnerTube] music search "
              "source=youtube-music-anonymous-fallback "
              f"accountState={account_state} code={account_code}",
              flush=True)
    tracks = _parse_music_search(data, max_results)
    if not tracks:
        raise InnerTubeError("InnerTube music search returned no songs", "INNERTUBE_FORMAT_NOT_FOUND")
    return tracks


def search_video(query: str, max_results: int = 15) -> List[Dict[str, Any]]:
    # Official music videos first (YouTube Music videos shelf, OMV
    # pairing evidence), then regular YouTube results for everything
    # the shelf missed. Either source failing must not sink the other:
    # without login both are anonymous and independently sufficient.
    music_videos: List[Dict[str, Any]] = []
    try:
        music_videos = search_music_videos(query, max_results)
    except InnerTubeError:
        music_videos = []
    try:
        web_tracks = _search_video_web(query, max_results)
    except InnerTubeError:
        if not music_videos:
            raise
        web_tracks = []
    merged: List[Dict[str, Any]] = []
    seen_ids = set()
    official = [t for t in music_videos
                if t.get("videoType") in ("MUSIC_VIDEO_TYPE_OMV",
                                          "MUSIC_VIDEO_TYPE_OFFICIAL_SOURCE_MUSIC")]
    for track in official + web_tracks + music_videos:
        if track["id"] in seen_ids:
            continue
        seen_ids.add(track["id"])
        merged.append(track)
    return merged[:max(max_results, len(official))]


def _search_video_web(query: str, max_results: int = 15) -> List[Dict[str, Any]]:
    # Anonymous always: an authenticated TVHTML5 search lands in
    # the account's YouTube search history (Davi 0.7.0 saw clip
    # searches he never typed). Clip search needs no account.
    data = _post("www.youtube.com", "search", "WEB", {"query": query},
                 timeout=8, auth_mode="none")
    _set_search_info({"account": False, "degraded": False})
    tracks: List[Dict[str, Any]] = []
    seen = set()
    for node in _walk(data):
        item = node.get("videoRenderer")
        if not isinstance(item, dict):
            continue
        video_id = str(item.get("videoId") or "")
        title = _runs_text(item.get("title"))
        if not _VIDEO_ID_RE.match(video_id) or video_id in seen or not title:
            continue
        channel = (_clean_artist_name(_runs_text(item.get("ownerText")))
                   or _clean_artist_name(_runs_text(item.get("longBylineText"))))
        duration = _duration_seconds(_runs_text(item.get("lengthText")))
        badges = json.dumps(item.get("ownerBadges") or [])
        seen.add(video_id)
        tracks.append({
            "id": video_id,
            "title": title,
            "artist": channel,
            "artists": [{"name": channel}] if channel else [],
            "album": None,
            "description": _runs_text(item.get("detailedMetadataSnippets", [{}])[0].get("snippetText")
                                      if item.get("detailedMetadataSnippets") else {}),
            "channel_is_verified": "BADGE_STYLE_TYPE_VERIFIED" in badges,
            "categories": [],
            "track": None,
            "is_live": duration == 0 and bool(item.get("badges")),
            "uploader": channel,
            "channel": channel,
            "channel_id": "",
            "uploader_id": "",
            "channel_url": "",
            "uploader_url": "",
            "duration": duration,
            "url": f"https://www.youtube.com/watch?v={video_id}",
            "thumbnail": _best_thumbnail((item.get("thumbnail") or {}).get("thumbnails")),
            "view_count": 0,
            "upload_date": "",
        })
        if len(tracks) >= max_results:
            break
    if not tracks:
        raise InnerTubeError("InnerTube video search returned no videos", "INNERTUBE_FORMAT_NOT_FOUND")
    return tracks



def search_music_videos(query: str, max_results: int = 15) -> List[Dict[str, Any]]:
    """YouTube Music "videos" shelf: official pairing evidence, no login.

    Unlike regular YouTube search, these results carry the official
    musicVideoType. An OMV entry is YouTube Music's own statement that
    the video is the official music video -- the counterpart pairing
    clip identification needs -- instead of guessing from titles and
    channel names alone, which is how real clips came back
    STREAM_VIDEO_NOT_FOUND. Anonymous by default; the account session
    only rides along when the user already signed in.
    """
    data = _post("music.youtube.com", "search", "WEB_REMIX",
                 {"query": query, "params": _MUSIC_VIDEOS_PARAMS}, timeout=8,
                 auth_mode="none")
    tracks: List[Dict[str, Any]] = []
    seen = set()
    for node in _walk(data):
        item = node.get("musicResponsiveListItemRenderer")
        if not isinstance(item, dict):
            continue
        overlay = (((item.get("overlay") or {}).get("musicItemThumbnailOverlayRenderer") or {})
                   .get("content") or {}).get("musicPlayButtonRenderer") or {}
        endpoint = (overlay.get("playNavigationEndpoint") or {}).get("watchEndpoint") or {}
        video_id = endpoint.get("videoId", "")
        video_type = (((endpoint.get("watchEndpointMusicSupportedConfigs") or {})
                       .get("watchEndpointMusicConfig") or {}).get("musicVideoType") or "")
        columns = item.get("flexColumns") or []
        texts = []
        for column in columns:
            renderer = (column or {}).get("musicResponsiveListItemFlexColumnRenderer") or {}
            texts.append(_runs_text(renderer.get("text")))
        if not _VIDEO_ID_RE.match(video_id or "") or video_id in seen or not texts or not texts[0]:
            continue
        # Second column reads "Vídeo • Artist • 205 mi de
        # visualizações • 4:18" (category may lead, vary, or be alone).
        parts = [part.strip() for part in (texts[1] if len(texts) > 1 else "").split("•") if part.strip()]
        duration = 0
        if parts and re.fullmatch(r"\d+(:\d{2})+", parts[-1]):
            duration = _duration_seconds(parts.pop())
        artist, _rest = _artist_from_parts(parts)
        artist_refs = _artist_refs_from_columns(columns)
        thumbs = (((item.get("thumbnail") or {}).get("musicThumbnailRenderer") or {})
                  .get("thumbnail") or {}).get("thumbnails") or []
        seen.add(video_id)
        tracks.append({
            "id": video_id,
            "videoId": video_id,
            "title": texts[0],
            "artist": artist,
            "artists": _merged_artists(artist_refs, artist),
            "artistBrowseId": _primary_artist_browse_id(
                artist_refs, artist),
            "album": None,
            "channel": artist,
            "uploader": artist,
            "channel_is_verified": video_type == "MUSIC_VIDEO_TYPE_OMV",
            "duration": duration,
            "url": f"https://www.youtube.com/watch?v={video_id}",
            "uri": f"https://www.youtube.com/watch?v={video_id}",
            "thumbnail": _best_thumbnail(thumbs),
            "thumbnails": thumbs,
            "videoType": video_type,
            "musicVideoType": video_type,
            "resultType": "video",
            "sourceName": "youtube_music",
            "is_live": False,
            "queueContext": _queue_context(endpoint, "search"),
        })
        if len(tracks) >= max_results:
            break
    return tracks




# ---------------------------------------------------------------------------
# Player / streams
# ---------------------------------------------------------------------------

def _nonce(length=16):
    import secrets as _s
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    return "".join(_s.choice(alphabet) for _ in range(length))


def _timeout_budget(timeout, default: float = 12.0) -> float:
    """A stage timeout, exactly as budgeted by the caller.

    None means the default; an explicit spent budget (<= 0, the
    caller's remaining deadline) raises instead of being renewed
    to a fresh 0.5/1/12 s -- every stage renewing itself is how
    a 230 s deadline became minutes of spinning player.
    """
    if timeout is None:
        return float(default)
    budget = float(timeout)
    if budget <= 0:
        raise InnerTubeError("Extração excedeu o tempo limite",
                             "INNERTUBE_TIMEOUT")
    return budget


def _visionos_player(video_id: str,
                     alternate_host_first: bool = False,
                     timeout: float = 12.0) -> Dict[str, Any]:
    """Anonymous VISIONOS player in the native client's own shape.

    Behaviour measured from how login-less clients extract: a fresh
    visitor id is minted per request (no account, no cookie, no
    poToken), then the player call carries the full mobile context
    (clientScreen, platform, request/user blocks) and a cpn in the
    body. Formats come back with direct URLs, so no signature/n cipher
    solving is needed.

    Host order matters and is measured, not guessed: the same native
    shape on youtubei.googleapis.com can deliver the large player body
    truncated to urllib (IncompleteRead at a round buffer size), which
    removed the only anonymous client that offers a playable
    videoclip -- VISIONOS is HLS-only, while ANDROID_VR/IOS/ANDROID
    answer adaptive-only, ciphered, or LOGIN_REQUIRED, so audio kept
    working and the clip never arrived. www.youtube.com serves the
    identical native shape complete; googleapis stays as fallback for
    networks where www is the refused one. A host that answers a
    non-OK playability with no streaming data also falls through to
    the next host instead of ending extraction.
    """
    client = _CLIENTS["VISIONOS"]
    base_context = dict(client["context"])
    base_context.update({"clientScreen": "WATCH", "platform": "MOBILE",
                         "utcOffsetMinutes": 0})
    # Second anonymous pass starts on the other host (with its own
    # freshly minted visitor and cpn below), so the retry is a
    # genuinely different anonymous identity, not a replay.
    hosts = (("youtubei.googleapis.com", "www.youtube.com")
             if alternate_host_first
             else ("www.youtube.com", "youtubei.googleapis.com"))
    # One budget for visitor + both hosts: two 12 s host timeouts in
    # series must not double the caller's extraction deadline.
    budget_deadline = time.monotonic() + _timeout_budget(timeout)

    def _remaining(cap=12.0):
        remaining = budget_deadline - time.monotonic()
        if remaining <= 0:
            raise InnerTubeError("Extração excedeu o tempo limite",
                                 "INNERTUBE_TIMEOUT")
        return min(cap, remaining)

    def _send(url, context_client, extra):
        payload = {"context": {
            "client": context_client,
            "request": {"internalExperimentFlags": [], "useSsl": True},
            "user": {"lockedSafetyMode": False},
        }}
        payload.update(extra)
        request = urllib.request.Request(
            url, data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json",
                     "User-Agent": client["user_agent"],
                     "X-Goog-Api-Format-Version": "2",
                     "Accept-Language": "pt-BR, pt;q=0.9",
                     "Accept-Encoding": "gzip"},
            method="POST")
        with urllib.request.urlopen(request, timeout=_remaining()) as response:
            return _read_json(response)

    def _visitor():
        for host in hosts:
            try:
                found = _extract_visitor_data(_send(
                    f"https://{host}/youtubei/v1/visitor_id?prettyPrint=false",
                    dict(base_context), {}).get("responseContext") or {})
            except Exception:
                found = ""
            if found:
                return found
        return ""

    last_error = None
    last_http_status = 0
    try:
        visitor = _visitor()
        context_client = dict(base_context)
        if visitor:
            context_client["visitorData"] = visitor
        for host in hosts:
            cpn = _nonce(16)
            try:
                try:
                    data = _send(
                        f"https://{host}/youtubei/v1/player"
                        f"?prettyPrint=false&t={_nonce(12)}&id={video_id}",
                        context_client,
                        {"videoId": video_id, "cpn": cpn,
                         "contentCheckOk": True, "racyCheckOk": True})
                except urllib.error.HTTPError as exc:
                    if exc.code != 400:
                        raise
                    # Invalid-argument self-heal: bare player call, no
                    # t/id params, no visitor, no cpn.
                    data = _send(
                        f"https://{host}/youtubei/v1/player?prettyPrint=false",
                        dict(base_context),
                        {"videoId": video_id,
                         "contentCheckOk": True, "racyCheckOk": True})
                    cpn = ""
            except Exception as exc:
                if isinstance(exc, urllib.error.HTTPError):
                    last_http_status = int(exc.code or 0)
                # A later host's network failure must not erase an
                # earlier host's HTTP refusal from the diagnosis.
                if last_error is None or isinstance(
                        exc, urllib.error.HTTPError):
                    last_error = exc
                print(f"[InnerTube] visionos host={host} "
                      f"error={type(exc).__name__}", flush=True)
                continue
            status = str((data.get("playabilityStatus") or {}).get("status") or "")
            streaming = data.get("streamingData") or {}
            print(f"[InnerTube] visionos host={host} status={status or 'OK'} "
                  f"hls={bool(streaming.get('hlsManifestUrl'))} "
                  f"adaptive={len(streaming.get('adaptiveFormats') or [])}",
                  flush=True)
            if cpn:
                data["_cpn"] = cpn
            if status in ("", "OK") or streaming:
                return data
            # Refused on this host with nothing playable: try the next
            # host before giving the rotation a LOGIN_REQUIRED.
            last_error = _playability_error(data) or last_error
            if host == hosts[-1]:
                return data
        if isinstance(last_error, InnerTubeError):
            raise last_error
        if last_error is not None:
            raise last_error
        raise InnerTubeError("InnerTube VISIONOS player unavailable",
                             "NETWORK_ERROR")
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            parsed = _read_json(exc)
            detail = scrub_provider_text(str(((parsed.get("error") or {}).get("message")) or ""))[:160]
        except Exception:
            pass
        raise InnerTubeError(
            f"InnerTube HTTP {exc.code}" + (f": {detail}" if detail else ""),
            "INNERTUBE_PROVIDER_BLOCKED" if exc.code in (400, 401, 403, 429)
            else "NETWORK_ERROR", http_status=exc.code)
    except InnerTubeError:
        raise
    except Exception as exc:
        raise InnerTubeError(f"InnerTube network error: {type(exc).__name__}",
                             "NETWORK_ERROR",
                             http_status=last_http_status)


def _mint_anonymous_visitor(client_name: str, host: str,
                            timeout: float = 6.0) -> str:
    """One-shot anonymous visitor id for this client, or "".

    Minted per second-pass attempt and never cached or shared with
    the web/search visitor: a refused identity must not follow the
    next track, and extraction must not mix into account surfaces.
    Failure is not fatal -- cpn/host rotation still apply.
    """
    try:
        data = _post(host, "visitor_id", client_name, {},
                     timeout=_timeout_budget(timeout, 6.0))
    except Exception:
        return ""
    return _extract_visitor_data(data.get("responseContext") or {})


def _player(video_id: str, client_name: str,
            fresh_identity: bool = False,
            timeout: float = 12.0) -> Dict[str, Any]:
    timeout = _timeout_budget(timeout)
    if client_name == "VISIONOS":
        # Already mints a visitor + cpn per call and falls through
        # hosts; the second pass just starts on the other host.
        return _visionos_player(video_id,
                                alternate_host_first=fresh_identity,
                                timeout=timeout)
    if not fresh_identity:
        # No html5 playbackContext: that is a web-client field and
        # another invalid-argument trigger inside mobile payloads.
        return _post("www.youtube.com", "player", client_name, {
            "videoId": video_id,
            "racyCheckOk": True,
            "contentCheckOk": True,
        }, timeout=min(12.0, timeout))
    # Second anonymous pass for the mobile clients: a freshly
    # minted visitor, a fresh cpn and the alternate host first,
    # falling back to www when that host refuses (playability with
    # nothing playable) or fails (bot/network). The HTTP 400
    # minimal-payload self-heal inside _post drops visitor/cpn if
    # this shape is ever rejected as an invalid argument.
    hosts = ("youtubei.googleapis.com", "www.youtube.com")
    budget_deadline = time.monotonic() + timeout
    # The visitor mint rides the same budget: its old fixed 6 s
    # was spent before the host calls even started counting.
    mint_budget = min(6.0, budget_deadline - time.monotonic())
    visitor = (_mint_anonymous_visitor(client_name, hosts[0],
                                       timeout=mint_budget)
               if mint_budget > 0 else "")
    last_error = None
    for host in hosts:
        cpn = _nonce(16)
        remaining = budget_deadline - time.monotonic()
        if remaining <= 0:
            raise InnerTubeError("Extração excedeu o tempo limite",
                                 "INNERTUBE_TIMEOUT")
        try:
            data = _post(host, "player", client_name, {
                "videoId": video_id,
                "cpn": cpn,
                "racyCheckOk": True,
                "contentCheckOk": True,
            }, visitor_data=visitor,
                timeout=min(12.0, remaining))
        except InnerTubeError as exc:
            last_error = exc
            if exc.code not in _RETRYABLE_ANONYMOUS_CODES \
                    or host == hosts[-1]:
                raise
            continue
        status = str((data.get("playabilityStatus") or {})
                     .get("status") or "")
        if status in ("", "OK") or data.get("streamingData"):
            data["_cpn"] = cpn
            return data
        if host == hosts[-1]:
            data["_cpn"] = cpn
            return data
        # Refused on this host with nothing playable: try the other
        # host before giving the rotation an auth/bot refusal.
    if last_error is not None:
        raise last_error
    raise InnerTubeError("InnerTube player unavailable", "NETWORK_ERROR")


def _account_player(video_id: str, client_name: str,
                    timeout: float = 12.0) -> Dict[str, Any]:
    """Player with the connected account (Davi 2026-12-21).

    Anonymous extraction always runs first and must keep working
    with no account at all; the account is only the reserve when
    the antibot refuses every anonymous client. TVHTML5 carries
    the OAuth device token; WEB carries the web session.
    """
    if client_name == "WEB":
        return _post("www.youtube.com", "player", client_name, {
            "videoId": video_id, "racyCheckOk": True,
            "contentCheckOk": True,
        }, account_required=True, auth_mode="web",
            timeout=min(12.0, _timeout_budget(timeout)))
    if client_name != "TVHTML5":
        raise InnerTubeError("Account player is TVHTML5/WEB only",
                             "INNERTUBE_AUTH_REQUIRED")
    return _post("www.youtube.com", "player", client_name, {
        "videoId": video_id, "racyCheckOk": True, "contentCheckOk": True,
    }, account_required=True,
        timeout=min(12.0, _timeout_budget(timeout)))


def _media_signature_ok(body: bytes, require_mp4: bool = False) -> bool:
    """Container signature of a probed body, never Content-Type alone.

    An HTML/JSON error page served with 200 (or a manifest) is not
    media, whatever its headers claim. MP4-family bodies carry ftyp
    at offset 4; WebM EBML, Ogg/Opus, MP3 and raw ADTS are the other
    containers extraction can hand out.
    """
    if len(body) < 12:
        return False
    if body[4:8] == b"ftyp":
        return True
    if require_mp4:
        return False
    return (body[:4] in (b"\x1a\x45\xdf\xa3", b"OggS")
            or body[:3] == b"ID3"
            or (body[0] == 0xFF and (body[1] & 0xE0) == 0xE0))


def _url_status(url: str, user_agent: str, timeout: float = 8.0,
                require_mp4: bool = False):
    """(ok, http_status) GET-range proof of a stream URL.

    HEAD is not proof: googlevideo edges answer HEAD 200 and then
    refuse the GET the player actually makes, and that dead
    candidate used to block the account reserve. This fetches the
    first 64 KiB with a Range GET (the same shape playback and the
    downloads use), validates host/redirects, status, Content-Range
    and the container signature of the body. A refusal (401/403/
    404/410/416/429/5xx, an error page, a non-media body, a foreign
    host) rotates to the next candidate/client and ultimately to
    the account reserve. Plain network trouble is also not proof:
    the candidate is unproven, so the ladder moves on inside its
    deadline instead of handing the player a maybe-dead URL.
    """
    if not is_googlevideo_url(url):
        return False, 0
    # timeout=None means the 8 s default; an explicit spent
    # budget (<= 0, the caller's remaining deadline) is spent,
    # never renewed to a fresh 0.5/8 s probe.
    budget = 8.0 if timeout is None else float(timeout)
    if budget <= 0:
        return False, 0
    # One budget across the Range probe and its plain-GET
    # fallback: the second shape gets what remains, not a
    # second full timeout.
    probe_deadline = time.monotonic() + budget
    for range_header in ("bytes=0-65535", None):
        remaining = probe_deadline - time.monotonic()
        if remaining <= 0:
            return False, 0
        headers = {"User-Agent": user_agent}
        if range_header:
            headers["Range"] = range_header
        request = urllib.request.Request(url, headers=headers)
        try:
            with googlevideo_urlopen(request,
                                     timeout=remaining) as response:
                status = int(getattr(response, "status", 200) or 200)
                if status in (405, 501) and range_header:
                    continue  # Range refused: one plain GET decides.
                if status not in (200, 206):
                    return False, status
                content_type = ""
                try:
                    content_type = str(
                        response.headers.get("Content-Type") or "").lower()
                except Exception:
                    content_type = ""
                # text/plain is decided by the body signature
                # below, not the header: edges exist that label a
                # real MP4 body text/plain, and an error page
                # fails _media_signature_ok either way.
                if content_type.startswith(
                        ("text/html", "application/json",
                         "application/vnd.apple.mpegurl")):
                    return False, status
                total = 0
                if status == 206:
                    match = re.match(
                        r"bytes\s+(\d+)-(\d+)/(\d+|\*)",
                        str(response.headers.get("Content-Range")
                            or "").strip())
                    if not match or int(match.group(1)) != 0:
                        return False, status
                    if match.group(3) != "*" and int(match.group(3)) <= int(match.group(2)):
                        return False, status
                    if match.group(3) != "*":
                        total = int(match.group(3))
                body = response.read(65536)
                if not _media_signature_ok(body, require_mp4):
                    return False, status
                if require_mp4 and total > 1_572_864:
                    # Deep proof for clip sides: PO enforcement on
                    # a gated client serves the first ~1 MiB and
                    # then 403s, so a head-only probe validated
                    # candidates that died mid-remux (the 20 s
                    # failure). One Range read past 1 MiB, same
                    # UA, inside the same budget, decides.
                    deep_remaining = probe_deadline - time.monotonic()
                    if deep_remaining > 0:
                        deep_request = urllib.request.Request(
                            url, headers={
                                "User-Agent": user_agent,
                                "Range": "bytes=1048576-1114111"})
                        try:
                            with googlevideo_urlopen(
                                    deep_request,
                                    timeout=deep_remaining) as deep:
                                deep_status = int(
                                    getattr(deep, "status", 200) or 200)
                                deep.read(65536)
                                if deep_status not in (200, 206):
                                    return False, deep_status
                        except urllib.error.HTTPError as exc:
                            return False, int(exc.code or 0)
                        except Exception:
                            return False, 0
                return True, status
        except urllib.error.HTTPError as exc:
            code = int(exc.code or 0)
            if code in (405, 501) and range_header:
                continue
            return False, code
        except Exception:
            return False, 0
    return False, 0


def _url_ok(url: str, user_agent: str, timeout: float = 8.0,
            require_mp4: bool = False) -> bool:
    return _url_status(url, user_agent, timeout=timeout,
                       require_mp4=require_mp4)[0]


def _playability_error(data: Dict[str, Any]) -> Optional[InnerTubeError]:
    status = (data.get("playabilityStatus") or {})
    state = str(status.get("status") or "")
    if state in ("", "OK"):
        return None
    reason = str(status.get("reason") or state)
    lowered = reason.lower()
    # Bot/captcha first: "Sign in to confirm you're not a bot" is an
    # antibot refusal of this client/IP, not a missing account --
    # classifying it as AUTH_REQUIRED sent the retry ladder (and the
    # user) towards login instead of client rotation.
    if "bot" in lowered or "captcha" in lowered:
        code, category = "INNERTUBE_PROVIDER_BLOCKED", "bot"
    elif state == "LOGIN_REQUIRED" or "sign in" in lowered \
            or "login" in lowered or "age" in lowered:
        # LOGIN_REQUIRED is an auth demand aimed at this client,
        # never "unavailable": the old branch below it was dead
        # (the reason text always contains sign-in/login wording)
        # and masked the diagnosis the retry ladder keys off.
        code, category = "INNERTUBE_AUTH_REQUIRED", "auth"
    elif state in ("UNPLAYABLE", "ERROR"):
        code, category = "INNERTUBE_VIDEO_UNAVAILABLE", "unavailable"
    else:
        code, category = "INNERTUBE_EXTRACTION_ERROR", "other"
    # Final message is ours, never the raw status/reason: surfacing
    # the provider's login-required wording told logged-out users
    # to log in for what was one anonymous client's antibot refusal.
    message = {
        "bot": "O YouTube recusou temporariamente a reprodução "
               "neste cliente.",
        "auth": "O YouTube exigiu autenticação neste cliente.",
        "unavailable": "Vídeo indisponível no YouTube.",
    }.get(category, "O YouTube recusou a reprodução neste cliente.")
    error = InnerTubeError(message, code)
    # Safe diagnostics for attempt_log: the status token and the reason
    # category only, never the raw reason text.
    error.playability_status = re.sub(r"[^A-Za-z0-9_]", "", state)[:40]
    error.reason_category = category
    return error


# Extraction clients whose refusal describes the extraction itself.
# IOS/ANDROID are late fallbacks: their LOGIN_REQUIRED is routine
# (those clients demand sign-in far more often) and must not mask why
# VISIONOS/ANDROID_VR -- the clients that actually supply playable
# URLs -- refused.
_PRINCIPAL_CLIENTS = ("VISIONOS", "IOS_PRODUCER", "ANDROID_VR")
_SECONDARY_CLIENTS = ("IOS", "ANDROID")


def _rotation_clients(alternate_first: bool = False):
    """Anonymous extraction order, PO-token-exempt clients first.

    Measured 2026-12-29 (research + live probes): VISIONOS and
    IOS_PRODUCER need no proof of origin and open direct MP4 URLs;
    ANDROID_VR was exempt and is now gated (bot/LOGIN_REQUIRED,
    kept as a cheap third try); IOS/ANDROID require attestation
    this app cannot mint, so they are last. TV/web-embedded need
    login, DRM, JS solving or embeddable-only, so they are not in
    the anonymous rotation. Alternate/recovery leads with the
    other exempt principal, a genuinely different identity.
    """
    if alternate_first:
        return ["IOS_PRODUCER", "VISIONOS", "ANDROID_VR",
                "IOS", "ANDROID"]
    return ["VISIONOS", "IOS_PRODUCER", "ANDROID_VR",
            "IOS", "ANDROID"]


_ERROR_RANK = {"INNERTUBE_AUTH_REQUIRED": 5, "INNERTUBE_PROVIDER_BLOCKED": 4,
               "INNERTUBE_VIDEO_UNAVAILABLE": 3, "INNERTUBE_FORMAT_NOT_FOUND": 2}


def _pick_extraction_error(errors):
    """Most informative error from [(error, client_name, use_account)].

    Account-fallback errors surface only when no anonymous client
    produced an error (the TV-OAuth rejection must never mask the
    anonymous failure). A secondary client's AUTH_REQUIRED surfaces
    only when a principal client also demanded auth, or when it is
    the only kind of error there is; otherwise the principal error
    (blocked/unavailable/format) is the one reported. Ties go to the
    later attempt, as before.
    """
    anonymous = [entry for entry in errors if not entry[2]]
    pool = anonymous or list(errors)
    if not pool:
        return None
    principal_auth = any(
        error.code == "INNERTUBE_AUTH_REQUIRED"
        and client in _PRINCIPAL_CLIENTS
        for error, client, _account in pool)
    only_secondary_auth = all(
        error.code == "INNERTUBE_AUTH_REQUIRED"
        and client in _SECONDARY_CLIENTS
        for error, client, _account in pool)
    eligible = [
        entry for entry in pool
        if not (entry[0].code == "INNERTUBE_AUTH_REQUIRED"
                and entry[1] in _SECONDARY_CLIENTS
                and not principal_auth and not only_secondary_auth)]
    if not eligible:
        eligible = pool
    return max(enumerate(eligible),
               key=lambda pair: (_ERROR_RANK.get(pair[1][0].code, 1),
                                 pair[0]))[1][0]


def _formats(data: Dict[str, Any]) -> List[Dict[str, Any]]:
    streaming = data.get("streamingData") or {}
    formats = []
    for fmt in list(streaming.get("formats") or []) + list(streaming.get("adaptiveFormats") or []):
        if isinstance(fmt, dict) and fmt.get("url"):
            formats.append(fmt)
    return formats


def _codec(mime: str, kind: str) -> str:
    match = re.search(r'codecs="([^"]+)"', mime or "")
    codecs = [part.strip() for part in (match.group(1).split(",") if match else [])]
    for codec in codecs:
        if kind == "audio" and codec.startswith(
                ("mp4a", "opus", "vorbis", "ac-3", "ec-3", "mp3")):
            if codec.startswith("mp4a"):
                # Only MPEG-4 Audio object types 2/5/29 are the AAC
                # this app promises. mp4a.6b/.69 is MP3, mp4a.a5 is
                # AC-3, mp4a.40.1/.3/.4 are AAC Main/SSR/LTP: all
                # used to collapse to "aac" and qualify as the clip
                # audio. They keep their real name here so no
                # acodec=="aac" check can be fooled by them.
                return "aac" if codec in (
                    "mp4a", "mp4a.40.2", "mp4a.40.02", "mp4a.40.5",
                    "mp4a.40.05", "mp4a.40.29") else codec
            return codec.split(".")[0]
        if kind == "video" and codec.startswith(
                ("avc1", "avc3", "vp9", "vp09", "av01")):
            return codec
    return "none"


def _ext_for(mime: str, media_type: str) -> str:
    mime = (mime or "").lower()
    if "audio/mp4" in mime:
        return "m4a"
    if "audio/webm" in mime:
        return "webm"
    if "video/mp4" in mime:
        return "mp4"
    if "video/webm" in mime:
        return "webm"
    return "m4a" if media_type == "audio" else "mp4"



def _codec_list(mime: str):
    match = re.search(r'codecs="([^"]+)"', mime or "")
    return [part.strip() for part in (match.group(1).split(",")
                                      if match else [])]


def _aac_rank(fmt: Dict[str, Any]) -> int:
    """AAC profile rank: 0 = not eligible AAC here, higher = safer.

    LC (mp4a.40.2) is what every player here decodes. HE-AAC /
    HE-AACv2 (40.5/40.29) are eligible fallbacks, never preferred
    over LC. Every other object type (Main 40.1, SSR 40.3, LTP
    40.4, Scalable 40.6, ER/LD/ELD...) and every non-AAC mp4a
    (MP3 6b/69, AC-3 a5, E-AC-3 a6) is ineligible: Chromium does
    not decode them as AAC, so they must not qualify at all. A
    bare "mp4a" with no object type is unknown, ranked below a
    proven LC but above a proven HE.
    """
    for codec in _codec_list(str(fmt.get("mimeType") or "")):
        if codec.startswith("mp4a"):
            if codec in ("mp4a.40.2", "mp4a.40.02"):
                return 4
            if codec == "mp4a":
                return 2
            if codec in ("mp4a.40.5", "mp4a.40.05", "mp4a.40.29"):
                return 1
            return 0
    return 0


def _avc_profile_level(fmt: Dict[str, Any]):
    """(entry, profile_idc, level_idc) from avc1/avc3.PPCCLL, or
    (entry, 0, 0) when the suffix is absent/unparseable, or
    ("", 0, 0) when there is no AVC codec at all."""
    for codec in _codec_list(str(fmt.get("mimeType") or "")):
        if codec.startswith(("avc1", "avc3")):
            entry = codec[:4]
            suffix = codec.split(".", 1)[1] if "." in codec else ""
            if len(suffix) >= 6:
                try:
                    return entry, int(suffix[:2], 16), int(suffix[4:6], 16)
                except ValueError:
                    return entry, 0, 0
            return entry, 0, 0
    return "", 0, 0


def _avc_rank(fmt: Dict[str, Any]) -> int:
    """0 = not decodable AVC here, higher = safer profile.

    avc1.PPCCLL carries profile_idc/level_idc in hex: Baseline/
    Main/Extended/High (66/77/88/100) decode in Chromium/
    ExoPlayer/MediaPlayer; High10/4:2:2/4:4:4 (110/122/244) do
    not, so they must never be selected as the "AVC" clip. Level
    matters too: level_idc is level*10 (0x28 = 4.0, 0x33 = 5.1);
    levels above 5.1 are ineligible and 5.x ranks below 4.x. No
    suffix is unknown -- eligible, never full rank. avc3 ranks
    below avc1 at the same profile/level (the remux output entry
    is avc1, and some progressive players reject avc3).
    """
    entry, profile, level = _avc_profile_level(fmt)
    if not entry:
        return 0
    if profile and profile not in (66, 77, 88, 100):
        return 0
    if level > 51:
        return 0
    rank = 3 if entry == "avc1" else 1
    if not profile:
        rank -= 1  # unknown profile/level: no full-rank credit
    elif level > 42:
        rank -= 1  # 5.x level at clip resolutions: heavier decode
    return max(1, rank)


def _audio_track_rank(fmt: Dict[str, Any]) -> int:
    """Default/original audio track over dubbed alternates.

    Multi-audio formats carry audioTrack.audioIsDefault; picking by
    bitrate alone could hand the player a dubbed track. No track
    metadata (the common case) ranks between the two.
    """
    track = fmt.get("audioTrack")
    if isinstance(track, dict) and "audioIsDefault" in track:
        return 2 if track.get("audioIsDefault") else 0
    return 1


def _fmt_int(value) -> Optional[int]:
    """Int from a format field, 0 when absent, None when garbage.

    Format metadata is server-shaped, not trusted: fps/bitrate/
    width arriving as "fast", a list, NaN or a bool used to crash
    int() inside selection and kill the whole extraction instead
    of rejecting that one format. Numeric strings/floats parse.
    """
    if value is None or value == "":
        return 0
    if isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError, OverflowError):
        pass
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if number != number or number in (float("inf"), float("-inf")):
        return None
    return int(number)


def _effective_height(fmt: Dict[str, Any]) -> int:
    """Resolution class of a format: the short side.

    A 1080x1920 portrait clip is a 1080p clip, not a 1920p one:
    capping/ranking by height alone excluded every portrait format
    above the cap and ranked portrait above landscape of the same
    class. Landscape is unchanged (height is the short side).
    """
    width = _fmt_int(fmt.get("width")) or 0
    height = _fmt_int(fmt.get("height")) or 0
    if width and height:
        return min(width, height)
    return height or width


def _format_duration(fmt: Dict[str, Any]) -> float:
    """Declared duration of one format in seconds, or 0."""
    try:
        return int(fmt.get("approxDurationMs") or 0) / 1000.0
    except (TypeError, ValueError):
        return 0.0


def _format_rejection(fmt: Dict[str, Any]) -> str:
    """Why a format can never be a Windows clip candidate, or "".

    Beyond codec/container: OTF (on-the-fly, partial by design),
    DRM-protected, VR projection (deformed as a flat clip), HDR
    colour (washed/black through this surface), spatial audio,
    absurd fps/bitrate for the resolution class, and a foreign
    stream host. Each of these used to enter selection as a plain
    avc1/mp4a candidate and fail only in the player.
    """
    if not is_googlevideo_url(str(fmt.get("url") or "")):
        return "host"
    fmt_type = str(fmt.get("type") or "")
    if "OTF" in fmt_type or fmt.get("isOtf"):
        return "otf"
    if fmt.get("drmFamilies") or fmt.get("licenseInfos") \
            or fmt.get("drm"):
        return "drm"
    projection = str(fmt.get("projectionType") or "")
    if projection and projection != "RECTANGULAR":
        return "projection"
    if fmt.get("spatialAudioType"):
        return "spatial-audio"
    color = fmt.get("colorInfo") or {}
    if isinstance(color, dict):
        transfer = str(color.get("transferCharacteristics") or "")
        primaries = str(color.get("primaries") or "")
        if transfer in ("SMPTE2084", "ARIB_STD_B67") \
                or primaries == "BT2020":
            return "hdr"
    if "HDR" in str(fmt.get("qualityLabel") or "").upper():
        return "hdr"
    fps = _fmt_int(fmt.get("fps"))
    if fps is None or fps > 60:
        return "fps"
    bitrate = _fmt_int(fmt.get("bitrate"))
    if bitrate is None:
        return "bitrate"
    mime = str(fmt.get("mimeType") or "")
    if mime.startswith("video/") and bitrate > 40_000_000:
        return "bitrate"
    if mime.startswith("audio/") and bitrate > 640_000:
        return "bitrate"
    return ""


def _durations_agree(first: float, second: float) -> bool:
    """Two declared durations describe the same cut (or unknown)."""
    if not first or not second:
        return True
    return abs(first - second) <= max(2.0, max(first, second) * 0.02)


def _is_live(data: Dict[str, Any]) -> bool:
    # isLiveContent alone is a finished live replay (VOD): only a
    # stream live NOW is unpreparable. Rejecting replays broke
    # every counterpart that was originally a live performance.
    details = data.get("videoDetails") or {}
    if details.get("isLive"):
        return True
    micro = ((data.get("microformat") or {})
             .get("microformatDataRenderer") or {})
    live = micro.get("liveBroadcastDetails") or {}
    return bool(live.get("isLiveNow"))


# Last successful extraction identity per (video, media), so an
# alternate/recovery extraction can be truly different from the
# source that just failed in the player instead of re-minting the
# same client+format and calling it a rotation. Identity only
# (client + format id + preparation), never a signed URL.
_LAST_EXTRACTION = {}
_LAST_EXTRACTION_LOCK = _threading.Lock()
_LAST_EXTRACTION_TTL = 600.0


def _remember_extraction(video_id: str, media_type: str,
                         client_name: str, format_id: str,
                         preparation: str = "") -> None:
    with _LAST_EXTRACTION_LOCK:
        _LAST_EXTRACTION[(video_id, media_type)] = (
            str(client_name or "").lower(), str(format_id or ""),
            str(preparation or ""), time.monotonic())
        if len(_LAST_EXTRACTION) > 64:
            oldest = min(_LAST_EXTRACTION,
                         key=lambda key: _LAST_EXTRACTION[key][3])
            del _LAST_EXTRACTION[oldest]


def _previous_extraction(video_id: str, media_type: str):
    with _LAST_EXTRACTION_LOCK:
        entry = _LAST_EXTRACTION.get((video_id, media_type))
    if not entry or time.monotonic() - entry[3] > _LAST_EXTRACTION_TTL:
        return None
    return entry[:3]


def _extraction_deadline(purpose: str, deadline, started: float) -> float:
    """Absolute monotonic deadline for one extraction ladder.

    Prefetch is background work and gets the smaller budget; a
    playing track gets enough for the full anonymous ladder plus
    the account reserve on a slow network, but never unbounded:
    four clients x two hosts x 12 s, twice, plus HEAD checks was
    minutes of spinning player before this bound existed.
    """
    if deadline is not None:
        try:
            # Exactly the caller's remaining budget: a fresh 1 s
            # floor per stage let a ladder that had already spent
            # its deadline spend another second on every retry.
            # A spent/negative budget yields a past deadline and
            # the ladders' remaining checks stop immediately.
            return started + float(deadline)
        except (TypeError, ValueError):
            pass
    return started + (30.0 if purpose == "prefetch" else 75.0)

def _with_cpn(url: str, data: Dict[str, Any]) -> str:
    """Stream URL carrying the extraction's cpn, exactly once.

    Progressive results always carried it; the remux sides did
    not, so the two halves of one clip presented different
    playback identities to the CDN.
    """
    cpn = str(data.get("_cpn") or "")
    if cpn and "cpn=" not in url:
        return url + ("&" if "?" in url else "?") + "cpn=" + cpn
    return url


def _result(fmt: Dict[str, Any], data: Dict[str, Any], media_type: str,
            client_name: str, started: float) -> Dict[str, Any]:
    mime = str(fmt.get("mimeType") or "")
    ext = _ext_for(mime, media_type)
    details = data.get("videoDetails") or {}
    url = _with_cpn(fmt["url"], data)
    return {
        "success": True,
        "url": url,
        # Identity travels with every result, not only the Windows
        # clip: the bridge/player can prove this stream is the
        # track that was asked for (ATV vs OMV included).
        "video_id": _response_video_id(data),
        "videoId": _response_video_id(data),
        "expiresAt": stream_url_expiry(url),
        "title": details.get("title", ""),
        "duration": int(details.get("lengthSeconds") or 0),
        "format": str(fmt.get("itag", "")),
        "format_id": str(fmt.get("itag", "")),
        "ext": ext,
        "container": ext,
        "mime_type": mime.split(";")[0] or ("audio/mp4" if media_type == "audio" else "video/mp4"),
        "protocol": "https",
        "playback_ext": ext,
        "http_headers": {"User-Agent": _CLIENTS[client_name]["user_agent"]},
        "type": media_type,
        "player_client": client_name.lower(),
        "provider": "innertube",
        "abr": round(int(fmt.get("bitrate") or 0) / 1000),
        "acodec": _codec(mime, "audio"),
        "vcodec": _codec(mime, "video"),
        # Raw codec list: acodec collapses mp4a.40.5 (HE-AAC) to
        # "aac", so profile checks need the detailed form.
        "codecs": ",".join(_codec_list(mime)),
        "height": int(fmt.get("height") or 0),
        "width": int(fmt.get("width") or 0),
        "fps": int(fmt.get("fps") or 0),
        "bitrate": int(fmt.get("bitrate") or 0),
        "approxDurationMs": int(fmt.get("approxDurationMs") or 0),
        "audioIsDefault": (
            fmt["audioTrack"].get("audioIsDefault")
            if isinstance(fmt.get("audioTrack"), dict)
            and "audioIsDefault" in fmt["audioTrack"] else None),
        "extraction_ms": int((time.monotonic() - started) * 1000),
        # Expected byte count so a file download can prove it is
        # complete instead of renaming a truncated body.
        "filesize": int(fmt["contentLength"])
        if str(fmt.get("contentLength", "")).isdigit() else 0,
    }


def _height_points(height: int) -> float:
    """Resolution-class value, diminishing above 720p.

    Ranking is a balance, not lexicographic height: a clean 720p
    must be able to beat a risky 1080p (HE-AAC/avc3/high level),
    and a muxed file that plays instantly must be able to beat a
    separate pair of a slightly higher class that needs a whole
    download+remux. Points make those trade-offs explicit.
    """
    points = ((144, 8.0), (240, 16.0), (360, 28.0), (480, 42.0),
              (720, 64.0), (1080, 86.0), (1440, 100.0), (2160, 112.0))
    if height <= points[0][0]:
        return points[0][1] * max(0, height) / points[0][0]
    for (low_h, low_p), (high_h, high_p) in zip(points, points[1:]):
        if height <= high_h:
            return low_p + (high_p - low_p) * (height - low_h) / (high_h - low_h)
    return points[-1][1]


def _codec_safety_points(video_fmt, audio_fmt) -> float:
    """Decode-safety value of an AVC+AAC pair (either may be None
    for audio-only/video-only scoring). LC + avc1 at a sane level
    is the safe pair; HE-AAC, avc3, unknown profile and 5.x levels
    each cost enough that a clean lower resolution can win."""
    points = 0.0
    if audio_fmt is not None:
        points += {4: 14.0, 2: 6.0, 1: -14.0}.get(_aac_rank(audio_fmt), -30.0)
    if video_fmt is not None:
        points += {3: 10.0, 2: 2.0, 1: -10.0}.get(_avc_rank(video_fmt), -30.0)
    return points


def _original_audio_tier(fmt) -> int:
    """0 only for a proven non-default (dubbed) track.

    No audioTrack metadata is the common single-track case and is
    the original; ranking it below an explicitly-default track
    let a default 720p remux pair beat an unknown-track muxed
    1080p and forced the slow route for nothing.
    """
    return 0 if _audio_track_rank(fmt) == 0 else 1


def _pick_audio(formats: List[Dict[str, Any]], quality: str,
                exclude_format_id: str = "") -> Optional[Dict[str, Any]]:
    audio = [f for f in formats
             if str(f.get("mimeType", "")).startswith("audio/")
             and not _format_rejection(f)]
    if not audio:
        return None
    if exclude_format_id:
        # Recovery after the player refused the previous format
        # (e.g. AAC 140 took a googlevideo 403 in the engine while
        # the probe passed): a different format (opus 251, which
        # the engine decodes) is a genuinely different route, while
        # the same format from a sibling client is not. Only when
        # an alternative exists -- never leave the track formatless.
        different = [f for f in audio
                     if str(f.get("itag", "")) != str(exclude_format_id)]
        if different:
            audio = different
    floor = {"low": 0, "medium": 96_000, "high": 128_000, "best": 0}.get(quality, 128_000)

    def score(fmt):
        mime = str(fmt.get("mimeType", ""))
        bitrate = int(fmt.get("bitrate") or 0)
        aac = 1 if "audio/mp4" in mime else 0
        meets = 1 if bitrate >= floor else 0
        # Original/default track first (a dubbed track at a higher
        # bitrate is still the wrong audio), then AAC-LC for player
        # compatibility, then the quality floor, then closest
        # bitrate above the floor for low/medium, highest for best.
        closeness = -abs(bitrate - max(floor, 128_000)) if quality in ("low", "medium") else bitrate
        return (_original_audio_tier(fmt), aac, _aac_rank(fmt),
                meets, closeness)

    return max(audio, key=score)


def _pick_video(formats: List[Dict[str, Any]], data: Dict[str, Any],
                max_height: int) -> Optional[Dict[str, Any]]:
    # Portrait-aware cap/rank (short side), decodable AVC only for
    # the preferred tier, and the default audio track / AAC-LC
    # inside a muxed format before raw bitrate.
    muxed = [f for f in formats
             if str(f.get("mimeType", "")).startswith("video/")
             and _codec(str(f.get("mimeType", "")), "audio") != "none"
             and _effective_height(f) <= max_height
             and not _format_rejection(f)]
    avc = [f for f in muxed
           if _avc_rank(f) > 0 and _aac_rank(f) > 0]

    def score(fmt):
        # Balance, not height-first: codec safety can outweigh a
        # resolution class (clean 720p over HE-AAC/avc3 1080p),
        # fps/bitrate are capped tie-breakers, and a proven dubbed
        # track loses to the original at any resolution.
        fps = min(int(fmt.get("fps") or 0), 60)
        bitrate = min(int(fmt.get("bitrate") or 0), 16_000_000)
        return (_original_audio_tier(fmt),
                _height_points(_effective_height(fmt))
                + _codec_safety_points(fmt, fmt)
                + fps / 30.0 + bitrate / 4_000_000.0)

    if avc:
        return max(avc, key=score)
    hls = (data.get("streamingData") or {}).get("hlsManifestUrl")
    # The manifest URL bypasses _format_rejection (it is not a
    # format), so validate its host here: a foreign-host manifest
    # must never reach the player as a trusted stream.
    if hls and is_googlevideo_url(str(hls)):
        return {"url": hls, "mimeType": 'video/mp4; codecs="avc1.640028, mp4a.40.2"',
                "itag": "hls", "height": 0, "width": 0, "fps": 0, "bitrate": 0}
    if muxed:
        return max(muxed, key=score)
    return None


def get_stream(url: str, media_type: str = "audio", quality: str = "high",
               alternate_first: bool = False,
               purpose: str = "playback", deadline=None,
               cancelled=None, expected_video_id: str = "") -> Dict[str, Any]:
    """Direct stream via InnerTube, same shape the yt-dlp extractor returned.

    Ladder: anonymous clients; on a bot/auth/network refusal a
    second anonymous pass with a fresh visitor/cpn, the alternate
    host and a rotated client order; only then the connected
    account as reserve, and only when no anonymous candidate (a
    deferred HLS/non-AVC clip counts) exists. Prefetch never spends
    the account, but it does get the second anonymous pass inside
    its own smaller deadline: a prefetched track that only failed
    the first identity otherwise re-ran the whole ladder at play
    time, which is exactly the stall prefetch exists to avoid.
    """
    video_id = _expected_video_id(url, expected_video_id)
    if not video_id:
        raise InnerTubeError("Unsupported URL", "INNERTUBE_EXTRACTION_ERROR")
    purpose = _normalize_purpose(purpose)
    max_height = {"360p": 360, "480p": 480, "720p": 720,
                  "1080p": 1080, "1440p": 1440}.get(quality, 1080)
    clients = _rotation_clients(alternate_first)
    # Second pass leads with the other principal client.
    second_clients = [clients[1], clients[0]] + clients[2:]
    errors = []  # (error, client_name, use_account), ranked at the end
    deferred_video = None  # (result, client_name, use_account, data)
    # Safe per-client diagnostics (client/code/format only -- never
    # URLs, tokens or cookies) so a failure on the user's machine says
    # which client refused and why, instead of one bare error code.
    attempt_log = []
    attempt_started = time.monotonic()
    deadline_at = _extraction_deadline(purpose, deadline, attempt_started)
    # Alternate/recovery must differ from the source that just
    # failed: same client + same format is deferred (kept only as
    # the last resort), not returned as a "rotation".
    previous = (_previous_extraction(video_id, media_type)
                if alternate_first else None)
    same_as_previous = None

    def _remaining():
        return deadline_at - time.monotonic()

    def _check_stop():
        if cancelled and cancelled():
            error = InnerTubeError("Extração cancelada", "CANCELLED")
            error.attempts = attempt_log
            raise error
        return _remaining() <= 0

    def _log_attempt(client_name, use_account, outcome, pass_number=1,
                     **extra):
        entry = {"client": client_name.lower(), "account": bool(use_account),
                 "outcome": outcome, "pass": pass_number,
                 "ms": int((time.monotonic() - attempt_started) * 1000)}
        entry.update(extra)
        attempt_log.append(entry)
        print(f"[InnerTube] extract type={media_type} "
              f"client={client_name.lower()} account={bool(use_account)} "
              f"pass={pass_number} outcome={outcome} " +
              " ".join(f"{k}={v}" for k, v in extra.items()), flush=True)

    # Error precedence lives in _pick_extraction_error: the account
    # fallback's failure never masks the anonymous failure, and an
    # IOS/ANDROID AUTH_REQUIRED never masks the VISIONOS/ANDROID_VR
    # refusal. Every error is kept with its client until the end.
    def _remember(error, client_name, use_account):
        if error is not None:
            errors.append((error, client_name, bool(use_account)))

    def _run_attempts(attempts, pass_number, fresh_identity=False,
                      reserve_s=0.0):
        """One ladder pass; returns a result dict or None."""
        nonlocal deferred_video, attempt_started, same_as_previous
        for client_name, use_account in attempts:
            if reserve_s and _remaining() <= reserve_s:
                break
            if _check_stop():
                _remember(InnerTubeError(
                    "Extração excedeu o tempo limite", "INNERTUBE_TIMEOUT"),
                    client_name, use_account)
                break
            started = time.monotonic()
            attempt_started = started
            try:
                data = (_account_player(
                            video_id, client_name,
                            timeout=min(12.0, max(0.1, _remaining() - reserve_s)))
                        if use_account else _player(
                            video_id, client_name,
                            fresh_identity=fresh_identity,
                            timeout=min(12.0, max(
                                0.1, _remaining() - reserve_s))))
            except InnerTubeError as exc:
                _log_attempt(client_name, use_account, exc.code,
                             pass_number=pass_number,
                             category=error_category(exc.code, exc),
                             httpStatus=int(
                                 getattr(exc, "http_status", 0) or 0))
                _remember(exc, client_name, use_account)
                continue
            error = _playability_error(data)
            if error:
                _log_attempt(client_name, use_account, error.code,
                             pass_number=pass_number,
                             playabilityStatus=error.playability_status,
                             reasonCategory=error.reason_category)
                _remember(error, client_name, use_account)
                # No anonymous-visitor refresh here: the shared web
                # visitor is not what these clients consume, and
                # forcing a sw.js_data fetch after every refusal
                # kept the antibot surface hot while prefetch walked
                # the next tracks. The second pass mints its own
                # one-shot visitor per client instead.
                continue
            identity_error = _identity_error(data, video_id)
            if identity_error:
                _log_attempt(client_name, use_account,
                             identity_error.code,
                             pass_number=pass_number,
                             category="identity")
                _remember(identity_error, client_name, use_account)
                continue
            formats = _formats(data)
            fmt = (_pick_audio(
                       formats, quality,
                       exclude_format_id=(previous[1]
                                          if previous and not use_account
                                          else ""))
                   if media_type == "audio"
                   else _pick_video(formats, data, max_height))
            if fmt:
                result = _result(fmt, data, media_type, client_name,
                                 started)
                result["video_id"] = result["video_id"] or video_id
                result["videoId"] = result["video_id"]
                result["expectedVideoId"] = video_id
                if fmt.get("itag") == "hls":
                    # A manifest is not a media body; the GET-range
                    # signature proof does not apply to it. It stays
                    # deferred behind any progressive candidate.
                    url_ok, url_status = True, 200
                else:
                    url_ok, url_status = _url_status(
                        result["url"],
                        _CLIENTS[client_name]["user_agent"],
                        timeout=min(8.0, max(0.1, _remaining() - reserve_s)))
                if not url_ok:
                    _log_attempt(client_name, use_account, "url-refused",
                                 pass_number=pass_number,
                                 format_id=result["format_id"],
                                 category="url-refused",
                                 httpStatus=url_status)
                    refused = InnerTubeError(
                        "InnerTube stream URL refused",
                        "INNERTUBE_PROVIDER_BLOCKED",
                        http_status=url_status)
                    refused.reason_category = "url-refused"
                    _remember(refused, client_name, use_account)
                    continue
                if previous is not None and not use_account \
                        and result["format_id"] == previous[1] \
                        and (media_type == "audio"
                             or client_name.lower() == previous[0]):
                    # Audio: the same format from a sibling client
                    # (visionos 140 -> ios 140) is the route that
                    # just took the player's 403, not a rotation.
                    # The account reserve is exempt: its identity is
                    # genuinely different even at the same format.
                    if same_as_previous is None:
                        same_as_previous = (result, client_name,
                                            use_account, data)
                    _log_attempt(client_name, use_account,
                                 "alternate-same-deferred",
                                 pass_number=pass_number,
                                 format_id=result["format_id"])
                    continue
                # VISIONOS (first client) usually offers only HLS,
                # whose variants can be VP9/AV1 this PC cannot
                # decode: audio with a gray surface. Keep it as
                # fallback and keep trying the other anonymous
                # clients for a muxed AVC MP4, which MediaPlayer
                # and ExoPlayer both decode. Same for non-AVC muxed
                # (WebM/VP9). A deferred anonymous candidate ends
                # the ladder: the account is never spent improving
                # a clip that already plays.
                if media_type == "video" and deferred_video is None and (
                        fmt.get("itag") == "hls"
                        or not str(result.get("vcodec", ""))
                        .startswith(("avc1", "avc3"))):
                    deferred_video = (result, client_name, use_account,
                                      data)
                    _log_attempt(client_name, use_account, "deferred",
                                 pass_number=pass_number,
                                 format_id=result["format_id"],
                                 vcodec=result.get("vcodec", ""))
                    continue
                _capture_tracking(video_id, data,
                                  authenticated=use_account)
                if fmt.get("itag") == "hls":
                    # Real HLS identity: the Windows player must take
                    # the adaptive path, not progressive MP4.
                    result.update(
                        {"protocol": "m3u8", "playback_ext": "m3u8",
                         "ext": "mp4",
                         "mime_type": "application/vnd.apple.mpegurl"})
                # extraction_ms includes the HEAD validation above.
                result["extraction_ms"] = int(
                    (time.monotonic() - started) * 1000)
                _log_attempt(client_name, use_account, "ok",
                             pass_number=pass_number,
                             format_id=result["format_id"],
                             height=result["height"])
                result["extraction_attempts"] = attempt_log
                _remember_extraction(video_id, media_type, client_name,
                                     result["format_id"])
                return result
            _log_attempt(client_name, use_account, "no-format",
                         pass_number=pass_number,
                         formats=len(formats),
                         hls=bool((data.get("streamingData") or {})
                                  .get("hlsManifestUrl")))
            _remember(InnerTubeError("Formato de stream não encontrado",
                                     "INNERTUBE_FORMAT_NOT_FOUND"),
                      client_name, use_account)
        return None

    def _use_deferred(pass_number):
        result, client_name, use_account, data = deferred_video
        _capture_tracking(video_id, data, authenticated=use_account)
        if result.get("format_id") == "hls":
            result.update({"protocol": "m3u8", "playback_ext": "m3u8",
                           "ext": "mp4",
                           "mime_type": "application/vnd.apple.mpegurl"})
        _log_attempt(client_name, use_account, "deferred-used",
                     pass_number=pass_number,
                     format_id=result["format_id"])
        result["extraction_attempts"] = attempt_log
        _remember_extraction(video_id, media_type, client_name,
                             result["format_id"])
        return result

    def _use_same_as_previous(pass_number):
        # Nothing truly different exists: the same source, freshly
        # minted, is still better than no playback at all.
        nonlocal deferred_video
        deferred_video = same_as_previous
        return _use_deferred(pass_number)

    # Reserve a slice for the account pass from the start: the
    # anonymous passes used to be allowed to consume the whole
    # budget, so the reserve never ran on a slow network and the
    # final error was the anonymous 403 with no trace of the
    # account. Anonymous still gets the larger share.
    account_reserve_s = 25.0 if _account_attempts(purpose) else 0.0
    result = _run_attempts([(name, False) for name in clients], 1,
                           reserve_s=account_reserve_s)
    if result is not None:
        return result
    if deferred_video is not None:
        # Anonymous candidate in hand: no second pass, no account.
        return _use_deferred(1)
    if _remaining() > account_reserve_s and _retryable_anonymous(errors):
        result = _run_attempts(
            [(name, False) for name in second_clients], 2,
            fresh_identity=True, reserve_s=account_reserve_s)
        if result is not None:
            return result
        if deferred_video is not None:
            return _use_deferred(2)
    # Account reserve: only with no anonymous candidate at all, and
    # never for prefetch or with an expired web session (both are
    # filtered inside _account_attempts).
    account_attempts = _account_attempts(purpose) \
        if _remaining() > 0 else []
    if not account_attempts:
        _log_attempt("account", True, "account-skipped",
                     pass_number=3,
                     reason=_account_skip_reason(purpose)
                     or "deadline",
                     playabilityStatus="",
                     reasonCategory="account")
    if account_attempts:
        result = _run_attempts(account_attempts, 3)
        if result is not None:
            return result
        if deferred_video is not None:
            return _use_deferred(3)
    if same_as_previous is not None:
        return _use_same_as_previous(3)
    failure = (_pick_extraction_error(errors)
               or InnerTubeError("InnerTube extraction failed"))
    failure.attempts = attempt_log
    raise failure


# ---------------------------------------------------------------------------
# Windows videoclip: progressive MP4 or an AVC+AAC remux plan, never HLS
# ---------------------------------------------------------------------------
#
# The Windows clip rejects HLS manifests (and the VP9/AV1/WebM
# variants inside them) that the anonymous clients mostly offer, so
# the Windows clip path compares EVERY client's formats instead of
# stopping at the first success: a muxed avc1+mp4a MP4 plays
# progressively as-is, and a separate avc1 video + mp4a audio pair
# is remuxed locally (windows_video.py, stream copy only). HLS is
# rejected outright here -- hlsManifestUrl is never read and a
# .m3u8 format URL is never a candidate. Android keeps using
# get_stream above, unchanged.

def _windows_headers(client_name: str) -> Dict[str, str]:
    # User-Agent of the client the signed URL was minted for, and
    # nothing else: these are native-client URLs, and a web
    # Referer/Origin pair would be inconsistent with that identity
    # (the signed URL itself is the authorization). This matches
    # the header set _result/_url_ok already use successfully.
    return {"User-Agent": _CLIENTS[client_name]["user_agent"]}


def _is_hls_url(url: str) -> bool:
    return str(url or "").split("?")[0].split("#")[0].lower().endswith(".m3u8")


def _windows_candidates(client_name, use_account, data, max_height,
                        client_rank):
    """Compatible candidates from one client's player response.

    Returns (muxed, video_only, audio_only); each entry carries its
    format, client and response so headers/title stay with the URL
    they belong to. Compatible means MP4 container with decodable
    AVC video (Baseline/Main/High, never High10/4:2:2) and/or AAC
    audio -- VP9/AV1/WebM/opus never qualify. The cap is the short
    side, so a 1080x1920 portrait clip is a 1080p candidate. A live
    stream yields nothing: remuxing it would download forever, and
    a live muxed URL is not the counterpart clip the flip wants.
    """
    muxed, video_only, audio_only = [], [], []
    if _is_live(data):
        return muxed, video_only, audio_only
    details = data.get("videoDetails") or {}
    try:
        declared = float(details.get("lengthSeconds") or 0)
    except (TypeError, ValueError):
        declared = 0.0
    for fmt in _formats(data):
        if _is_hls_url(fmt.get("url")) or _format_rejection(fmt):
            continue
        if not _durations_agree(_format_duration(fmt), declared):
            continue
        mime = str(fmt.get("mimeType") or "")
        vcodec = _codec(mime, "video")
        acodec = _codec(mime, "audio")
        entry = {"fmt": fmt, "client": client_name,
                 "account": bool(use_account), "data": data,
                 "client_rank": client_rank}
        if mime.startswith("video/mp4") and _avc_rank(fmt) > 0:
            effective = _effective_height(fmt)
            if effective <= 0 or effective > max_height:
                continue
            if acodec == "aac" and _aac_rank(fmt) > 0:
                muxed.append(entry)
            elif acodec == "none":
                video_only.append(entry)
            # A muxed format whose audio is MP3/AC-3/AAC-Main is
            # neither: it cannot be split, and its audio is not
            # the AAC the clip is promised.
        elif mime.startswith("audio/mp4") and acodec == "aac" \
                and _aac_rank(fmt) > 0 and vcodec == "none":
            audio_only.append(entry)
    return muxed, video_only, audio_only


def _candidate_audio_fmt(candidate):
    if candidate["audio"] is not None:
        return candidate["audio"]["fmt"]
    return candidate["video"]["fmt"]


def _candidate_rank(candidate):
    """Best Windows clip first, as a balance of points.

    A proven dubbed track loses to the original at any resolution
    (tier, not points). Everything else trades off: resolution
    class (short side, portrait-aware, diminishing above 720p),
    codec safety (AAC-LC + avc1 at a sane level over HE-AAC /
    avc3 / unknown profile / 5.x level -- a clean 720p beats a
    risky 1080p), a muxed bonus (plays instantly; it outweighs a
    small quality gap to a separate pair that needs a whole
    download+remux, but not a full class gap at equal safety:
    separate clean 1080p still beats muxed clean 720p, Davi's
    1080p-first flip), capped fps/bitrate, and client reliability
    (principal anonymous clients over secondary, anonymous over
    account -- an account URL fetched without its cookies is the
    likeliest 403 of the set). Nothing above the requested cap is
    ever a candidate.
    """
    fmt = candidate["video"]["fmt"]
    audio_fmt = _candidate_audio_fmt(candidate)
    bitrate = int(fmt.get("bitrate") or 0)
    if candidate["audio"] is not None:
        bitrate += int(audio_fmt.get("bitrate") or 0)
    fps = min(int(fmt.get("fps") or 0), 60)
    client = candidate["video"]["client"]
    reliability = 3.0 if client in _PRINCIPAL_CLIENTS else 0.0
    if candidate["video"].get("account"):
        reliability -= 4.0
    points = (
        _height_points(_effective_height(fmt))
        + _codec_safety_points(fmt, audio_fmt)
        + (12.0 if candidate["audio"] is None else 0.0)
        + fps / 30.0
        + min(bitrate, 16_000_000) / 4_000_000.0
        + reliability
        - candidate["video"]["client_rank"] * 0.01)
    return (_original_audio_tier(audio_fmt), points)


def get_windows_video_stream(url: str, quality: str = "1080p",
                             alternate_first: bool = False,
                             purpose: str = "playback", deadline=None,
                             cancelled=None,
                             expected_video_id: str = "") -> Dict[str, Any]:
    """Best Windows-playable MP4 at or below the requested height.

    Returns either a progressive muxed result (the _result shape
    plus preparation='progressive-mp4') or an internal remux plan
    (preparation='ffmpeg-remux' with video_url/audio_url and their
    headers) for stream.get_windows_video_stream_url to prepare.
    The plan is internal: its signed URLs never reach JS or a log.

    Route per profile (Davi 2026-12-29): a profile logged in to
    the person's own account goes straight through that account
    (WEB/TVHTML5) and never generates an anonymous PO token; the
    proof-exempt anonymous clients are only the fallback when the
    account itself is refused. A logged-out profile uses the
    exempt clients in flow (visionos -> ios_producer first) with
    its own isolated anonymous token generated alongside (held by
    po_token.py as the SABR reserve; it is not attached to exempt
    URLs, where it would do nothing). Prefetch never spends the
    account and never mints: exempt clients only, so nothing
    searched/prefetched lands in the person's history. Every
    player/probe call here counts on Davi's abuse limiter
    (50/minute per profile, then the clip path blocks for 1 hour).
    An expired web session is never sent.
    """
    video_id = _expected_video_id(url, expected_video_id)
    if not video_id:
        raise InnerTubeError("Unsupported URL", "INNERTUBE_EXTRACTION_ERROR")
    purpose = _normalize_purpose(purpose)
    logged_in = clip_logged_in()
    account_first = logged_in and purpose != "prefetch"
    route = ("account" if account_first else
             "prefetch-exempt" if purpose == "prefetch" else
             "anonymous-token" if not logged_in else "account")
    print(f"[ClipRoute] route={route} profile={_auth.profile_id()} "
          f"purpose={purpose} video={video_id}", flush=True)
    max_height = {"360p": 360, "480p": 480, "720p": 720,
                  "1080p": 1080, "1440p": 1440}.get(str(quality).strip(), 0)
    if not max_height:
        digits = re.sub(r"[^0-9]", "", str(quality or ""))
        max_height = int(digits) if digits in (
            "360", "480", "720", "1080", "1440") else 1080
    clients = _rotation_clients(alternate_first)
    second_clients = [clients[1], clients[0]] + clients[2:]
    errors = []
    attempt_log = []
    muxed, video_only, audio_only = [], [], []
    started = time.monotonic()
    attempt_started = started
    next_rank = 0
    refused_sides = set()
    tried_candidates = set()
    unvalidated_anonymous = False
    deadline_at = _extraction_deadline(purpose, deadline, started)
    previous = (_previous_extraction(video_id, "windows-video")
                if alternate_first else None)
    head_cache = {}  # url -> (ok, http_status), deduped across passes
    refused_http_status = 0
    live_seen = False

    def _remaining():
        return deadline_at - time.monotonic()

    def _check_cancelled():
        if cancelled and cancelled():
            error = InnerTubeError("Extração cancelada", "CANCELLED")
            error.attempts = attempt_log
            raise error

    def _log_attempt(client_name, use_account, outcome, pass_number=1,
                     **extra):
        entry = {"client": client_name.lower(), "account": bool(use_account),
                 "outcome": outcome, "pass": pass_number,
                 "ms": int((time.monotonic() - attempt_started) * 1000)}
        entry.update(extra)
        attempt_log.append(entry)
        print(f"[InnerTube] extract type=windows-video "
              f"client={client_name.lower()} account={bool(use_account)} "
              f"pass={pass_number} outcome={outcome} " +
              " ".join(f"{k}={v}" for k, v in extra.items()), flush=True)

    def _has_candidate():
        return bool(muxed or (video_only and audio_only))

    def _has_perfect_muxed():
        # A clean muxed MP4 at the requested class cannot be beaten
        # by another client in any way that matters: collecting the
        # remaining clients only spends antibot surface and flip
        # latency. (On an alternate/recovery extraction the exact
        # previous source does not count -- a different one is the
        # whole point.)
        for entry in muxed:
            fmt = entry["fmt"]
            if _effective_height(fmt) < max_height:
                continue
            if _aac_rank(fmt) < 4 or _avc_rank(fmt) < 3:
                continue
            if not _original_audio_tier(fmt):
                continue
            if previous is not None and (
                    entry["client"].lower(),
                    str(fmt.get("itag", "")), "progressive-mp4") == previous:
                continue
            return True
        return False

    def _has_exempt_candidate():
        # Both PO-exempt principals already answered and one of
        # them delivered a pair at the requested class (cinematic
        # 1080p is ~818 effective): collecting the gated clients
        # after that only spends antibot surface and flip latency.
        # Selection still probes visionos first and falls to the
        # producer candidate in the same round if its URL is the
        # refused one. A lone previous-source candidate does not
        # count on a recovery extraction.
        threshold = max_height * 3 // 4
        entries = [entry for entry in muxed + video_only
                   if entry["client"] in ("VISIONOS", "IOS_PRODUCER")
                   and _effective_height(entry["fmt"]) >= threshold]
        if not entries or not (muxed or audio_only):
            return False
        if previous is None:
            return True
        return any(
            (entry["client"].lower(),
             str(entry["fmt"].get("itag", ""))) != previous[:2]
            for entry in entries)

    def _collect(attempts, pass_number, fresh_identity=False,
                 reserve_s=0.0):
        nonlocal attempt_started, next_rank, live_seen
        collected = 0
        for client_name, use_account in attempts:
            _check_cancelled()
            if _has_perfect_muxed():
                break
            if collected >= 2 and not use_account \
                    and _has_exempt_candidate():
                break
            collected += 1
            # Reserve validation time once a candidate is in hand:
            # collecting all four clients used to eat the whole
            # deadline, after which selection discarded the valid
            # candidate it already had for lack of probe budget.
            reserve = max(reserve_s, 4.0 if _has_candidate() else 0.0)
            if _remaining() <= reserve:
                if not _has_candidate():
                    errors.append((InnerTubeError(
                        "Extração excedeu o tempo limite",
                        "INNERTUBE_TIMEOUT"),
                        client_name, bool(use_account)))
                break
            attempt_started = time.monotonic()
            rank = next_rank
            next_rank += 1
            # _remaining() > reserve is proven above; exactly
            # that difference is this client's budget. Per-client
            # cap 6 s: one stalled client must not eat the whole
            # clip attempt (37 s attempts in Davi's 0.4.82 log).
            client_timeout = min(6.0, _remaining() - reserve)
            # Davi's abuse limiter: every player call on the clip
            # path counts (account route included). A block raises
            # CLIP_ABUSE_BLOCKED before any network call happens.
            _clip_acquire("account-player" if use_account else "player")
            try:
                data = (_account_player(
                            video_id, client_name,
                            timeout=client_timeout)
                        if use_account else _player(
                            video_id, client_name,
                            fresh_identity=fresh_identity,
                            timeout=client_timeout))
            except InnerTubeError as exc:
                _log_attempt(client_name, use_account, exc.code,
                             pass_number=pass_number,
                             category=error_category(exc.code, exc),
                             httpStatus=int(
                                 getattr(exc, "http_status", 0) or 0))
                errors.append((exc, client_name, bool(use_account)))
                continue
            error = _playability_error(data)
            if error:
                _log_attempt(client_name, use_account, error.code,
                             pass_number=pass_number,
                             playabilityStatus=error.playability_status,
                             reasonCategory=error.reason_category)
                errors.append((error, client_name, bool(use_account)))
                continue
            identity_error = _identity_error(data, video_id)
            if identity_error:
                _log_attempt(client_name, use_account,
                             identity_error.code,
                             pass_number=pass_number,
                             category="identity")
                errors.append((identity_error, client_name,
                               bool(use_account)))
                continue
            if _is_live(data):
                live_seen = True
            found_muxed, found_video, found_audio = _windows_candidates(
                client_name, use_account, data, max_height, rank)
            muxed.extend(found_muxed)
            video_only.extend(found_video)
            audio_only.extend(found_audio)
            _log_attempt(client_name, use_account, "candidates",
                         pass_number=pass_number,
                         muxed=len(found_muxed), video=len(found_video),
                         audio=len(found_audio),
                         hls=bool((data.get("streamingData") or {})
                                  .get("hlsManifestUrl")))

    def _candidate_identity(candidate):
        audio = candidate["audio"]
        format_id = str(candidate["video"]["fmt"].get("itag", ""))
        if audio is not None:
            format_id += "+" + str(audio["fmt"].get("itag", ""))
        return (candidate["video"]["client"].lower(), format_id,
                "ffmpeg-remux" if audio is not None
                else "progressive-mp4")

    def _build_candidates():
        # Every muxed format, plus each video-only format paired
        # with up to four distinct AAC audios (default track and
        # AAC-LC first, same client preferred): a refused audio URL
        # falls back to another pairing instead of failing the
        # whole clip, and two pairings were not enough when both
        # the same-client and other-client audios were refused.
        # Headers travel per URL, so a cross-client pair is still
        # fetched with each side's own identity. Exact duplicate
        # URL pairs (the same format listed twice) are deduped so
        # they never consume HEAD budget twice.
        def _audio_rank(entry, video_client):
            return (_original_audio_tier(entry["fmt"]),
                    _aac_rank(entry["fmt"]),
                    1 if entry["client"] == video_client else 0,
                    min(int(entry["fmt"].get("bitrate") or 0), 320_000),
                    -entry["client_rank"])

        candidates = [{"video": entry, "audio": None} for entry in muxed]
        for entry in video_only:
            # Sides of different cuts never pair: a 3:00 video with
            # a 3:40 audio remuxes into an invalid MP4 or audio
            # over black, discovered only after downloading both.
            compatible_audio = [
                audio for audio in audio_only
                if _durations_agree(
                    _format_duration(entry["fmt"]),
                    _format_duration(audio["fmt"]))]
            ranked_audio = sorted(
                compatible_audio,
                key=lambda a: _audio_rank(a, entry["client"]),
                reverse=True)
            pairings = []
            seen_audio = set()
            for audio in ranked_audio:
                identity = (audio["client"],
                            str(audio["fmt"].get("itag", "")),
                            _audio_track_rank(audio["fmt"]))
                if identity in seen_audio:
                    continue
                seen_audio.add(identity)
                pairings.append(audio)
                if len(pairings) >= 4:
                    break
            for audio in pairings:
                candidates.append({"video": entry, "audio": audio})
        deduped = []
        seen_keys = set()
        for candidate in candidates:
            key = _candidate_key(candidate)
            if key in seen_keys:
                continue
            seen_keys.add(key)
            deduped.append(candidate)
        deduped.sort(key=_candidate_rank, reverse=True)
        if previous is not None:
            # Alternate/recovery: the exact source that just failed
            # (same client, format and preparation) goes last, so a
            # truly different candidate wins whenever one exists.
            deduped.sort(
                key=lambda c: _candidate_identity(c) == previous)
        return deduped

    def _candidate_key(candidate):
        audio = candidate["audio"]
        return (candidate["video"]["fmt"].get("url", ""),
                audio["fmt"].get("url", "") if audio else "")

    def _probe(entry, budget):
        """Deduped GET-range proof: (ok, http_status, spent_budget).

        The same URL appears in many candidates (one video paired
        with several audios, the same format from two passes):
        its probe answer is cached, so a refused video side skips
        every pairing using it without another request, and the
        budget counts real probe requests, not candidates. The
        probed URL is the delivered one (cpn included), and an MP4
        signature is required -- a 200 error page is not a clip.

        ok=None with spent=True is UNVALIDATED, not refused: a
        status-0 probe (network trouble, spent deadline) proved
        nothing about the URL, so it is never cached and the
        candidate is never marked tried -- a later round/pass
        reprobes it. Caching (False, 0) turned one transient
        reset into a permanently refused candidate. ok=None with
        spent=False is the probe budget running out.
        """
        url = _with_cpn(entry["fmt"]["url"], entry["data"])
        if url in head_cache:
            ok, status = head_cache[url]
            return ok, status, False
        if budget[0] <= 0:
            return None, 0, False
        budget[0] -= 1
        _clip_acquire("probe")
        ok, status = _url_status(
            url, _CLIENTS[entry["client"]]["user_agent"],
            timeout=min(5.0, _remaining()),
            require_mp4=True)
        if not ok and not status:
            return None, 0, True
        head_cache[url] = (ok, status)
        return ok, status, True

    def _progressive_result(candidate, pass_number):
        video = candidate["video"]
        result = _result(video["fmt"], video["data"], "video",
                         video["client"], started)
        result.update({
            "preparation": "progressive-mp4",
            "protocol": "https", "playback_ext": "mp4",
            "ext": "mp4", "container": "mp4",
            "mime_type": "video/mp4",
            "http_headers": _windows_headers(video["client"]),
            "video_id": video_id,
            "videoId": video_id,
            "expectedVideoId": video_id,
            "requestedHeight": max_height,
            "extraction_attempts": attempt_log,
        })
        return result

    def _candidate_result(candidate, pass_number, budget,
                          validated=True):
        """Progressive result or remux plan for one candidate.

        The fallback muxed rides along with a remux plan: the best
        progressive MP4 from the same responses, probe-validated
        now (deduped, so usually free). If preparation later fails
        or runs long, stream.py revalidates and plays it instead
        of losing the clip when a lower muxed MP4 was in hand.
        """
        video, audio = candidate["video"], candidate["audio"]
        video_fmt = video["fmt"]
        _capture_tracking(video_id, video["data"],
                          authenticated=video["account"])
        if audio is None:
            result = _progressive_result(candidate, pass_number)
            result["validated"] = bool(validated)
            _log_attempt(video["client"], video["account"], "ok",
                         pass_number=pass_number,
                         format_id=result["format_id"],
                         height=result["height"],
                         preparation="progressive-mp4",
                         validated=bool(validated))
            _remember_extraction(video_id, "windows-video",
                                 video["client"],
                                 result["format_id"],
                                 "progressive-mp4")
            return result
        audio_fmt = audio["fmt"]
        details = video["data"].get("videoDetails") or {}
        format_id = "%s+%s" % (video_fmt.get("itag", ""),
                               audio_fmt.get("itag", ""))
        video_url = _with_cpn(video_fmt["url"], video["data"])
        audio_url = _with_cpn(audio_fmt["url"], audio["data"])
        plan = {
            "success": True,
            "preparation": "ffmpeg-remux",
            "video_url": video_url,
            "audio_url": audio_url,
            "video_headers": _windows_headers(video["client"]),
            "audio_headers": _windows_headers(audio["client"]),
            "title": details.get("title", ""),
            "duration": int(details.get("lengthSeconds") or 0),
            "format": format_id, "format_id": format_id,
            "ext": "mp4", "container": "mp4",
            "mime_type": "video/mp4",
            "type": "video",
            "player_client": video["client"].lower(),
            "audio_player_client": audio["client"].lower(),
            "provider": "innertube",
            "height": int(video_fmt.get("height") or 0),
            "width": int(video_fmt.get("width") or 0),
            "fps": int(video_fmt.get("fps") or 0),
            "bitrate": int(video_fmt.get("bitrate") or 0),
            "vcodec": _codec(str(video_fmt.get("mimeType") or ""),
                             "video"),
            "acodec": _codec(str(audio_fmt.get("mimeType") or ""),
                             "audio"),
            "codecs": ",".join(
                _codec_list(str(video_fmt.get("mimeType") or ""))
                + _codec_list(str(audio_fmt.get("mimeType") or ""))),
            "abr": round(int(audio_fmt.get("bitrate") or 0) / 1000),
            "audioIsDefault": (
                audio_fmt["audioTrack"].get("audioIsDefault")
                if isinstance(audio_fmt.get("audioTrack"), dict)
                and "audioIsDefault" in audio_fmt["audioTrack"]
                else None),
            "video_id": video_id,
            "videoId": video_id,
            "expectedVideoId": video_id,
            "requestedHeight": max_height,
            "validated": bool(validated),
            "expiresAt": min(
                [value for value in (stream_url_expiry(video_url),
                                     stream_url_expiry(audio_url))
                 if value] or [0]),
            "extraction_ms": int((time.monotonic() - started) * 1000),
            "extraction_attempts": attempt_log,
            # In-flow DASH metadata (SegmentBase ranges/codecs, no
            # URL): stream.py builds the local MPD from these and
            # the clip plays without remux when both sides carry
            # them. Missing ranges -> remux fallback, as before.
            "dash_video": _dash.dash_format(video_fmt),
            "dash_audio": _dash.dash_format(audio_fmt),
            "clipRoute": route,
        }
        fallback_tries = 0
        candidates = _build_candidates()
        ordered_fallbacks = sorted(
            candidates,
            key=lambda c: previous is not None
            and _candidate_identity(c) == previous)
        for fallback in ordered_fallbacks:
            if fallback["audio"] is not None or fallback_tries >= 3:
                continue
            fallback_tries += 1
            ok, _status, _spent = _probe(fallback["video"], budget)
            if ok:
                plan["fallback_muxed"] = _progressive_result(
                    fallback, pass_number)
                plan["fallback_muxed"]["validated"] = True
                break
            if ok is None and not _spent:
                break  # probe budget out; unvalidated tries the next
        _log_attempt(video["client"], video["account"], "ok",
                     pass_number=pass_number,
                     format_id=format_id, height=plan["height"],
                     preparation="ffmpeg-remux",
                     validated=bool(validated))
        _remember_extraction(video_id, "windows-video",
                             video["client"], format_id,
                             "ffmpeg-remux")
        return plan

    def _select(pass_number):
        """Validate untried candidates; result/plan or None.

        GET-range probe validation is budgeted per pass (12 real
        requests): comparing every client can yield many
        near-duplicate candidates, and when the CDN is refusing
        this extraction, probing all of them is a slow storm. Probe
        answers are deduped by URL, and if the budget stops
        selection with anonymous candidates still untried, that is
        reported via unvalidated_anonymous so the ladder tries them
        in a later round -- and the account reserve still runs
        after those rounds, because an unvalidated (or dead)
        anonymous candidate must never block it. If the deadline
        itself is exhausted with a candidate in hand, the best
        untried candidate is returned unvalidated rather than
        discarded: the download/player GET is the next proof, and
        a certain timeout error helps nobody.
        """
        nonlocal unvalidated_anonymous, refused_http_status
        unvalidated_anonymous = False
        candidates = _build_candidates()
        untried = [candidate for candidate in candidates
                   if _candidate_key(candidate) not in tried_candidates]
        budget = [12]
        probe_requests = 0
        stopped_early = False
        # URLs whose probe came back status-0 in THIS round: skip
        # their other pairings without reprobing, but leave every
        # such candidate untried so the next round/pass reprobes.
        unvalidated_urls = set()
        skipped_unvalidated = False
        for candidate in untried:
            _check_cancelled()
            if _remaining() <= 0:
                stopped_early = True
                break
            video, audio = candidate["video"], candidate["audio"]
            video_fmt = video["fmt"]
            video_url = _with_cpn(video_fmt["url"], video["data"])
            if video_url in unvalidated_urls:
                skipped_unvalidated = True
                continue
            ok, status, spent = _probe(video, budget)
            probe_requests += 1 if spent else 0
            if ok is None:
                if not spent:
                    stopped_early = True
                    break
                # Status-0: unvalidated, not refused. Not cached,
                # not tried, no refused side -- other candidates
                # still get their chance this round.
                unvalidated_urls.add(video_url)
                skipped_unvalidated = True
                _log_attempt(video["client"], video["account"],
                             "url-unvalidated", pass_number=pass_number,
                             format_id=str(video_fmt.get("itag", "")),
                             category="url-unvalidated", side="video",
                             httpStatus=0)
                continue
            tried_candidates.add(_candidate_key(candidate))
            if not ok:
                refused_sides.add("video")
                refused_http_status = status or refused_http_status
                _log_attempt(video["client"], video["account"],
                             "url-refused", pass_number=pass_number,
                             format_id=str(video_fmt.get("itag", "")),
                             category="url-refused", side="video",
                             httpStatus=status)
                continue
            if audio is not None:
                audio_url = _with_cpn(audio["fmt"]["url"], audio["data"])
                if audio_url in unvalidated_urls:
                    tried_candidates.discard(_candidate_key(candidate))
                    skipped_unvalidated = True
                    continue
                ok, status, spent = _probe(audio, budget)
                probe_requests += 1 if spent else 0
                if ok is None:
                    # Budget spent or status-0 between the sides:
                    # this pair is not refused, just unvalidated --
                    # retry it in the next round instead of
                    # dropping it. Status-0 still lets other
                    # pairings try this round; budget-out stops.
                    tried_candidates.discard(_candidate_key(candidate))
                    if not spent:
                        stopped_early = True
                        break
                    unvalidated_urls.add(audio_url)
                    skipped_unvalidated = True
                    _log_attempt(audio["client"], audio["account"],
                                 "url-unvalidated",
                                 pass_number=pass_number,
                                 format_id=str(audio["fmt"].get(
                                     "itag", "")),
                                 category="url-unvalidated",
                                 side="audio", httpStatus=0)
                    continue
                if not ok:
                    refused_sides.add("audio")
                    refused_http_status = status or refused_http_status
                    _log_attempt(audio["client"], audio["account"],
                                 "url-refused", pass_number=pass_number,
                                 format_id=str(audio["fmt"].get("itag", "")),
                                 category="url-refused", side="audio",
                                 httpStatus=status)
                    continue
            return _candidate_result(candidate, pass_number, budget)
        remaining = [candidate for candidate in candidates
                     if _candidate_key(candidate) not in tried_candidates]
        if (stopped_early or skipped_unvalidated) and remaining:
            _log_attempt("windows", False, "probe-validation-capped",
                         pass_number=pass_number,
                         candidates=len(untried),
                         validated=probe_requests)
            if any(not candidate["video"]["account"]
                   for candidate in remaining):
                unvalidated_anonymous = True
            if _remaining() <= 0:
                # Deadline exhausted with a candidate in hand: keep
                # it (best ranked, previous source last) instead of
                # throwing it away for a timeout error.
                return _candidate_result(
                    remaining[0], pass_number, [0], validated=False)
        return None

    def _select_rounds(pass_number):
        """Fresh-budget rounds for candidates the probe cap left
        untried, before any new client/account is spent."""
        for _round in range(2):
            if not unvalidated_anonymous or _remaining() <= 0:
                return None
            result = _select(pass_number)
            if result is not None:
                return result
        return None

    # Logged-in profile (Davi 2026-12-29): the person's own
    # account is the route, first -- no anonymous token is
    # generated for this profile, ever. Only if the account
    # itself yields nothing playable do the proof-exempt
    # anonymous clients run as fallback (still no token: exempt
    # URLs need no proof and a web token would not unlock them).
    if account_first:
        _collect(_account_attempts(purpose), 1)
        result = _select(1) or _select_rounds(1)
        if result is not None:
            result["clipRoute"] = "account"
            return result
        print(f"[ClipRoute] account yielded nothing; exempt "
              f"fallback profile={_auth.profile_id()}", flush=True)
    # Account time is reserved from the first pass, not just
    # gated before the second: collecting every anonymous client
    # on a slow network could eat the whole deadline and the
    # reserve never ran. (Logged-out profiles have no account to
    # reserve; logged-in ones already ran it above.)
    # Reserve scales with the extraction budget actually granted:
    # a fixed 25 s inside the new 20 s clip extraction cap would
    # reserve more than exists and no anonymous client would run.
    account_reserve_s = (min(25.0, max(0.0, _remaining() * 0.4))
                         if _account_attempts(purpose)
                         and not account_first else 0.0)
    _collect([(name, False) for name in clients], 1,
             reserve_s=account_reserve_s)
    result = _select(1) or _select_rounds(1)
    if result is not None:
        result["clipRoute"] = route
        return result
    # Second anonymous pass before the account, for bot/auth/
    # network refusals -- including every anonymous candidate URL
    # being refused, which is the same antibot answering the CDN.
    # Prefetch gets this pass too (anonymous only, inside its own
    # deadline); it never gets the account.
    if _remaining() > account_reserve_s and (_retryable_anonymous(errors)
                             or refused_sides
                             or unvalidated_anonymous):
        _collect([(name, False) for name in second_clients], 2,
                 fresh_identity=True, reserve_s=account_reserve_s)
        result = _select(2) or _select_rounds(2)
        if result is not None:
            result["clipRoute"] = route
            return result
    # Account reserve when no viable anonymous candidate was found.
    # Anonymous candidates that were all URL-refused, a partial
    # pair, and even candidates still unvalidated after the rounds
    # above do not block the reserve: selection after collecting
    # the account tries the untried anonymous candidates first
    # (ranked), then the account's, in one fresh budget.
    if not account_first:
        account_attempts = _account_attempts(purpose) \
            if _remaining() > 0 else []
        if not account_attempts:
            _log_attempt("account", True, "account-skipped",
                         pass_number=3,
                         reason=_account_skip_reason(purpose)
                         or "deadline",
                         playabilityStatus="",
                         reasonCategory="account")
        if account_attempts:
            _collect(account_attempts, 3)
            result = _select(3) or _select_rounds(3)
            if result is not None:
                result["clipRoute"] = route
                return result
    candidates = _build_candidates()
    # No candidate survived. If extraction itself was refused
    # (bot/auth/unavailable), that refusal -- ranked exactly as in
    # get_stream -- is the diagnosis: the missing MP4 may simply be
    # behind the refusal, and the retry ladder keys off those codes.
    failure = _pick_extraction_error(errors)
    if failure is not None and failure.code in (
            "INNERTUBE_PROVIDER_BLOCKED", "INNERTUBE_AUTH_REQUIRED",
            "INNERTUBE_VIDEO_UNAVAILABLE"):
        failure.attempts = attempt_log
        raise failure
    if candidates:
        # Compatible formats existed but every URL was refused.
        code = ("WINDOWS_AUDIO_STREAM_UNAVAILABLE"
                if refused_sides == {"audio"}
                else "WINDOWS_VIDEO_STREAM_UNAVAILABLE")
        message = ("Stream de áudio do videoclipe indisponível"
                   if code == "WINDOWS_AUDIO_STREAM_UNAVAILABLE"
                   else "Stream de vídeo do videoclipe indisponível")
    elif video_only and not audio_only:
        code = "WINDOWS_AUDIO_STREAM_UNAVAILABLE"
        message = "Nenhum áudio AAC compatível para o videoclipe"
    elif audio_only and not video_only and not muxed:
        code = "WINDOWS_VIDEO_STREAM_UNAVAILABLE"
        message = "Nenhum vídeo AVC/MP4 compatível para o videoclipe"
    else:
        # HLS-only, VP9/AV1/WebM/opus-only, or nothing at all.
        code = "WINDOWS_MP4_NOT_FOUND"
        message = "Nenhum MP4 compatível encontrado para o videoclipe"
    if live_seen and not candidates and not video_only \
            and not audio_only and not muxed:
        message = "Videoclipe ao vivo não é preparado para o Windows"
    failure = InnerTubeError(message, code,
                             http_status=refused_http_status)
    failure.reason_category = "windows-mp4"
    failure.attempts = attempt_log
    raise failure


def extract_info(url: str, expected_video_id: str = "") -> Dict[str, Any]:
    video_id = _expected_video_id(url, expected_video_id)
    if not video_id:
        raise InnerTubeError("Unsupported URL", "INNERTUBE_EXTRACTION_ERROR")
    last_error = None
    for client_name in ("WEB_REMIX", "VISIONOS", "WEB"):
        host = "music.youtube.com" if client_name == "WEB_REMIX" else "www.youtube.com"
        try:
            data = _post(host, "player", client_name, {
                "videoId": video_id, "racyCheckOk": True, "contentCheckOk": True})
        except InnerTubeError as exc:
            last_error = exc
            continue
        details = data.get("videoDetails") or {}
        if not details.get("title"):
            last_error = _playability_error(data) or InnerTubeError("Video unavailable")
            continue
        identity_error = _identity_error(data, video_id)
        if identity_error:
            last_error = identity_error
            continue
        micro = ((data.get("microformat") or {}).get("microformatDataRenderer") or {})
        duration = int(details.get("lengthSeconds") or 0)
        author = _clean_artist_name(details.get("author", ""))
        return {
            "id": video_id,
            "videoId": video_id,
            "title": details.get("title", ""),
            "artist": author,
            "artists": [{"name": author}] if author else [],
            "track": None,
            "album": None,
            "channel_is_verified": False,
            "uploader": author,
            "channel": author,
            "channel_id": details.get("channelId", ""),
            "description": details.get("shortDescription", ""),
            "duration": duration,
            "url": f"https://www.youtube.com/watch?v={video_id}",
            "thumbnail": _best_thumbnail((details.get("thumbnail") or {}).get("thumbnails")),
            "view_count": int(details.get("viewCount") or 0),
            "like_count": 0,
            "upload_date": str(micro.get("uploadDate") or "").replace("-", ""),
            "categories": [micro.get("category")] if micro.get("category") else [],
            "tags": details.get("keywords") or [],
            "is_live": bool(details.get("isLiveContent")),
        }
    raise last_error or InnerTubeError("Video unavailable", "INNERTUBE_VIDEO_UNAVAILABLE")


def list_formats(url: str, expected_video_id: str = "") -> List[Dict[str, Any]]:
    video_id = _expected_video_id(url, expected_video_id)
    if not video_id:
        raise InnerTubeError("Unsupported URL", "INNERTUBE_EXTRACTION_ERROR")
    for client_name in _rotation_clients():
        data = _player(video_id, client_name)
        if _identity_error(data, video_id):
            continue
        formats = _formats(data)
        if formats:
            return formats
    raise InnerTubeError("Formato de stream não encontrado", "INNERTUBE_FORMAT_NOT_FOUND")


def get_stream_by_format(url: str, format_id: Any,
                         media_type: str = "audio",
                         purpose: str = "playback", deadline=None,
                         cancelled=None,
                         expected_video_id: str = "") -> Dict[str, Any]:
    """Return one exact InnerTube format (itag) in the stream-result shape.

    Same ladder as get_stream: anonymous, a second fresh anonymous
    pass on bot/auth/network (prefetch included, anonymous only),
    then the account reserve (never for prefetch, never an
    expired web session).
    """
    video_id = _expected_video_id(url, expected_video_id)
    if not video_id:
        raise InnerTubeError("Unsupported URL", "INNERTUBE_EXTRACTION_ERROR")
    purpose = _normalize_purpose(purpose)
    wanted = str(format_id)
    errors = []  # ranked by _pick_extraction_error, as in get_stream
    clients = _rotation_clients()
    deadline_at = _extraction_deadline(
        purpose, deadline, time.monotonic())

    def _run(attempts, fresh_identity=False):
        for client_name, use_account in attempts:
            if cancelled and cancelled():
                raise InnerTubeError("Extração cancelada", "CANCELLED")
            remaining = deadline_at - time.monotonic()
            if remaining <= 0:
                errors.append((InnerTubeError(
                    "Extração excedeu o tempo limite", "INNERTUBE_TIMEOUT"),
                    client_name, bool(use_account)))
                break
            started = time.monotonic()
            try:
                data = (_account_player(
                            video_id, client_name,
                            timeout=min(12.0, remaining))
                        if use_account else _player(
                            video_id, client_name,
                            fresh_identity=fresh_identity,
                            timeout=min(12.0, remaining)))
            except InnerTubeError as exc:
                errors.append((exc, client_name, bool(use_account)))
                continue
            error = _playability_error(data) or _identity_error(data, video_id)
            if error:
                errors.append((error, client_name, bool(use_account)))
                continue
            for fmt in _formats(data):
                if str(fmt.get("itag")) == wanted:
                    kind = ("audio" if str(fmt.get("mimeType", ""))
                            .startswith("audio/") else "video")
                    result = _result(fmt, data, kind or media_type,
                                     client_name, started)
                    result["video_id"] = result["video_id"] or video_id
                    result["videoId"] = result["video_id"]
                    result["expectedVideoId"] = video_id
                    # An exact-format URL is GET-probe-validated like
                    # every other extraction: a refused/throttled
                    # link rotates to the next client instead of
                    # failing in the player with no diagnosis.
                    ok, status = _url_status(
                        result["url"],
                        _CLIENTS[client_name]["user_agent"],
                        timeout=min(
                            8.0, deadline_at - time.monotonic()))
                    if not ok:
                        refused = InnerTubeError(
                            "InnerTube stream URL refused",
                            "INNERTUBE_PROVIDER_BLOCKED",
                            http_status=status)
                        refused.reason_category = "url-refused"
                        errors.append((refused, client_name,
                                       bool(use_account)))
                        break
                    return result
            errors.append((InnerTubeError(
                "Formato de stream não encontrado",
                "INNERTUBE_FORMAT_NOT_FOUND"),
                client_name, bool(use_account)))
        return None

    result = _run([(name, False) for name in clients])
    if result is not None:
        return result
    if deadline_at > time.monotonic() \
            and _retryable_anonymous(errors):
        result = _run([(name, False) for name in
                       [clients[1], clients[0]] + clients[2:]],
                      fresh_identity=True)
        if result is not None:
            return result
    account_attempts = _account_attempts(purpose) \
        if deadline_at > time.monotonic() else []
    if account_attempts:
        result = _run(account_attempts)
        if result is not None:
            return result
    raise (_pick_extraction_error(errors)
           or InnerTubeError("Formato de stream não encontrado",
                             "INNERTUBE_FORMAT_NOT_FOUND"))


# ---------------------------------------------------------------------------
# Playlists (browse)
# ---------------------------------------------------------------------------

def _playlist_track(item: Dict[str, Any], music: bool) -> Optional[Dict[str, Any]]:
    if music:
        overlay = (((item.get("overlay") or {}).get("musicItemThumbnailOverlayRenderer") or {})
                   .get("content") or {}).get("musicPlayButtonRenderer") or {}
        endpoint = (overlay.get("playNavigationEndpoint") or {}).get("watchEndpoint") or {}
        video_id = endpoint.get("videoId", "")
        columns = item.get("flexColumns") or []
        texts = []
        for column in columns:
            renderer = (column or {}).get("musicResponsiveListItemFlexColumnRenderer") or {}
            texts.append(_runs_text(renderer.get("text")))
        if not texts or not texts[0]:
            return None
        parts = [p.strip() for p in (texts[1] if len(texts) > 1 else "").split("•") if p.strip()]
        duration = 0
        if parts and re.fullmatch(r"\d+(:\d{2})+", parts[-1]):
            duration = _duration_seconds(parts.pop())
        artist, _rest = _artist_from_parts(parts)
        artist_refs = _artist_refs_from_columns(columns)
        if not duration:
            for column in item.get("fixedColumns") or []:
                renderer = (column or {}).get("musicResponsiveListItemFixedColumnRenderer") or {}
                text = _runs_text(renderer.get("text"))
                if re.fullmatch(r"\d+(:\d{2})+", text):
                    duration = _duration_seconds(text)
                    break
        thumbs = (((item.get("thumbnail") or {}).get("musicThumbnailRenderer") or {})
                  .get("thumbnail") or {}).get("thumbnails") or []
        title = texts[0]
    else:
        video_id = str(item.get("videoId") or "")
        endpoint = _watch_endpoint_for(item, video_id)
        title = _runs_text(item.get("title"))
        artist = (_clean_artist_name(_runs_text(item.get("shortBylineText")))
                  or _clean_artist_name(_runs_text(item.get("longBylineText"))))
        artist_refs = []
        duration = int(item.get("lengthSeconds") or 0) or _duration_seconds(_runs_text(item.get("lengthText")))
        thumbs = (item.get("thumbnail") or {}).get("thumbnails") or []
    if not _VIDEO_ID_RE.match(video_id or "") or not title:
        return None
    if title.lower() in ("[deleted video]", "[private video]"):
        return None
    return {
        "id": video_id,
        "videoId": video_id,
        "title": title,
        "artist": artist,
        "artists": _merged_artists(artist_refs, artist),
        "artistBrowseId": _primary_artist_browse_id(
            artist_refs, artist),
        "duration": duration,
        "thumbnails": thumbs,
        "thumbnail": _best_thumbnail(thumbs),
        "uri": f"https://www.youtube.com/watch?v={video_id}",
        "videoType": _endpoint_music_video_type(endpoint),
        "musicVideoType": _endpoint_music_video_type(endpoint),
        "queueContext": _queue_context(endpoint, "playlist"),
        # Counterpart/contentType/live identity when the item
        # carries it (history/playlist wrappers); the fields above
        # stay authoritative for type/context.
        **{key: value for key, value in _track_identity_fields(
            item, video_id, "playlist").items()
           if key in ("counterpart", "contentType",
                      "isLive", "is_live")},
    }


def _continuation_token(data: Any) -> str:
    for node in _walk(data):
        item = node.get("continuationItemRenderer")
        if isinstance(item, dict):
            endpoint = item.get("continuationEndpoint") or {}
            token = ((endpoint.get("continuationCommand") or {}).get("token")
                     or (endpoint.get("commandExecutorCommand") or {}).get("token") or "")
            if token:
                return str(token)
    return ""


def _playlist_title(data: Any) -> str:
    micro = ((data.get("microformat") or {}).get("microformatDataRenderer") or {})
    if micro.get("title"):
        return str(micro["title"])
    metadata = ((data.get("metadata") or {}).get("playlistMetadataRenderer") or {})
    if metadata.get("title"):
        return str(metadata["title"])
    header = data.get("header") or {}
    page_header = header.get("pageHeaderRenderer") or {}
    if page_header.get("pageTitle"):
        return str(page_header["pageTitle"])
    for node in _walk(data):
        for key in ("musicDetailHeaderRenderer", "musicImmersiveHeaderRenderer",
                    "playlistHeaderRenderer", "pageHeaderRenderer"):
            header = node.get(key)
            if isinstance(header, dict):
                title = _runs_text(header.get("title"))
                if title:
                    return title
    return ""


def _lockup_track(item: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    video_id = str(item.get("contentId") or "")
    meta = ((item.get("metadata") or {}).get("lockupMetadataViewModel") or {})
    title = str(((meta.get("title") or {}).get("content")) or "")
    if not _VIDEO_ID_RE.match(video_id) or not title:
        return None
    artist = ""
    rows = (((meta.get("metadata") or {}).get("contentMetadataViewModel") or {})
            .get("metadataRows") or [])
    if rows:
        parts = (rows[0] or {}).get("metadataParts") or []
        texts = [str(((part or {}).get("text") or {}).get("content") or "")
                 for part in parts]
        # First part may be the category alone, the whole subtitle, or
        # the channel: skip metadata segments to the real artist.
        artist, _rest = _artist_from_parts(texts)
    thumbs = (((item.get("contentImage") or {}).get("thumbnailViewModel") or {})
              .get("image") or {}).get("sources") or []
    duration = 0
    for node in _walk(item.get("contentImage") or {}):
        badge = node.get("thumbnailBadgeViewModel")
        if isinstance(badge, dict) and re.fullmatch(r"\d+(:\d{2})+", str(badge.get("text") or "")):
            duration = _duration_seconds(str(badge["text"]))
            break
    return {
        "id": video_id, "videoId": video_id, "title": title,
        "artist": artist, "artists": [{"name": artist}] if artist else [],
        "duration": duration, "thumbnails": thumbs,
        "thumbnail": _best_thumbnail(thumbs),
        "uri": f"https://www.youtube.com/watch?v={video_id}",
        "contentType": str(item.get("contentType") or ""),
        **_track_identity_fields(item, video_id, "home"),
    }


def get_playlist(provider: str, playlist_id: str) -> Dict[str, Any]:
    """Read a public/unlisted playlist through InnerTube browse.

    Returns {title, tracks, thumbnails}; tracks keep playlist order,
    including duplicates, and continuations are followed (bounded).
    """
    music = provider == "youtubeMusic"
    host = "music.youtube.com" if music else "www.youtube.com"
    client = "WEB_REMIX" if music else "WEB"
    browse_id = playlist_id if playlist_id.startswith("VL") else "VL" + playlist_id
    body: Dict[str, Any] = {"browseId": browse_id}
    tracks: List[Dict[str, Any]] = []
    title = ""
    thumbnails: List[Dict[str, Any]] = []
    seen_tokens = set()
    for _page in range(25):
        data = _post(host, "browse", client, body, timeout=20,
                     auth_mode="none")
        if not title:
            title = _playlist_title(data)
        if not thumbnails:
            micro = ((data.get("microformat") or {}).get("microformatDataRenderer") or {})
            thumbnails = (micro.get("thumbnail") or {}).get("thumbnails") or []
        renderer_key = "musicResponsiveListItemRenderer" if music else "playlistVideoRenderer"
        for node in _walk(data):
            item = node.get(renderer_key)
            if isinstance(item, dict):
                track = _playlist_track(item, music)
                if track:
                    tracks.append(track)
            if not music and isinstance(node.get("lockupViewModel"), dict):
                track = _lockup_track(node["lockupViewModel"])
                if track:
                    tracks.append(track)
            if not thumbnails:
                for key in ("musicDetailHeaderRenderer", "musicImmersiveHeaderRenderer",
                            "playlistHeaderRenderer"):
                    header = node.get(key)
                    if isinstance(header, dict):
                        thumbs = (((header.get("thumbnail") or {}).get("musicThumbnailRenderer") or {})
                                  .get("thumbnail") or {}).get("thumbnails")
                        if not thumbs:
                            thumbs = (header.get("thumbnail") or {}).get("thumbnails")
                        if thumbs:
                            thumbnails = thumbs
        token = _continuation_token(data)
        if not token or token in seen_tokens or len(tracks) >= 5000:
            break
        seen_tokens.add(token)
        body = {"continuation": token}
    if not tracks:
        raise InnerTubeError("Playlist unavailable or empty", "INNERTUBE_VIDEO_UNAVAILABLE")
    return {"title": title, "tracks": tracks, "thumbnails": thumbnails}


def _oauth_profile(token):
    """Channel name/avatar from the official YouTube Data API.

    The TV-OAuth Bearer token is not a web session: WEB_REMIX
    account_menu rejects it (and _post then retries anonymously, which
    returns the signed-out menu), so profile data for an OAuth login
    must come from an API that accepts the token.
    """
    request = urllib.request.Request(
        "https://www.googleapis.com/youtube/v3/channels"
        "?part=snippet&mine=true",
        headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(request, timeout=12) as response:
        data = json.loads(response.read().decode("utf-8", "replace"))
    items = data.get("items") or []
    snippet = (items[0].get("snippet") or {}) if items else {}
    thumbs = snippet.get("thumbnails") or {}
    avatar = ""
    for size in ("high", "medium", "default"):
        avatar = str((thumbs.get(size) or {}).get("url") or "")
        if avatar:
            break
    return str(snippet.get("title") or ""), avatar


def _account_identity_from_item(item):
    """Name/avatar from one structurally identified account item.

    Only the canonical accountName/accountPhoto fields of that item are
    read. Generic name/content/avatar nodes elsewhere in an accounts
    response can belong to another account, a channel, or UI text, so
    they are never identity evidence.
    """
    raw_name = item.get("accountName")
    if isinstance(raw_name, dict):
        name = _runs_text(raw_name) or str(raw_name.get("content") or "")
    elif isinstance(raw_name, str):
        name = raw_name
    else:
        name = ""
    avatar = ""
    photo = item.get("accountPhoto")
    if isinstance(photo, dict):
        avatar = _best_thumbnail(photo.get("thumbnails"))
        if not avatar:
            # Newer shapes can nest an avatarViewModel under the same
            # canonical accountPhoto field; the search stays bounded to
            # this selected account item.
            for node in _walk(photo):
                view = node.get("avatarViewModel")
                if isinstance(view, dict):
                    avatar = _best_thumbnail(
                        ((view.get("image") or {}).get("sources")) or [])
                    if avatar:
                        break
    return name.strip(), avatar


def _tv_account_profile():
    """Name/avatar of the token's selected account via TVHTML5.

    accounts_list can contain several identities (the account's own
    channel plus brand channels / other accounts). Only the item marked
    isSelected is the connected identity. A device-flow token is bound
    to one account, so a sole account item is also structural evidence;
    with several items and none selected, guessing the first one could
    display somebody else's name, so no identity is returned.
    """
    data = _post("www.youtube.com", "account/accounts_list", "TVHTML5", {},
                 account_required=True)
    items = []
    for node in _walk(data):
        for key in ("accountItem", "accountItemRenderer"):
            item = node.get(key)
            if isinstance(item, dict):
                items.append(item)
    selected = [item for item in items if item.get("isSelected") is True]
    if selected:
        return _account_identity_from_item(selected[0])
    if len(items) == 1:
        return _account_identity_from_item(items[0])
    if items:
        return "", ""
    # Some responses expose only the active-account header instead of
    # the account list. That renderer is itself the active identity;
    # still read only its canonical accountName/accountPhoto fields.
    for node in _walk(data):
        header = node.get("activeAccountHeaderRenderer")
        if isinstance(header, dict):
            return _account_identity_from_item(header)
    return "", ""


def _account_menu_profile(cookies=None):
    """Name/avatar from the web account menu (web session).

    Only activeAccountHeaderRenderer is read: it is the session's
    active account, unlike switcher items for other identities that
    can appear in the same response. With candidate cookies, the
    headers are built from that jar and nothing is persisted yet.
    Returns (name, avatar, metadata).
    """
    override = None
    if cookies is not None:
        override = _auth.cookie_headers(
            "https://music.youtube.com", host="music.youtube.com",
            cookies=_auth._normalize_cookies(cookies))
        if not override:
            raise InnerTubeError("Web session has no usable cookies",
                                 "WEB_SESSION_INVALID")
    data, meta = _post_with_metadata(
        "music.youtube.com", "account/account_menu", "WEB_REMIX", {},
        account_required=True, auth_mode="web", auth_override=override)
    for node in _walk(data):
        header = node.get("activeAccountHeaderRenderer")
        if isinstance(header, dict):
            name, avatar = _account_identity_from_item(header)
            return name, avatar, meta
    return "", "", meta


def validate_web_session_candidate(payload):
    """Native-only: validate a captured jar before it is saved.

    Returns only the detected identity for the native confirmation
    screen. Cookie values never leave Python/native custody.
    """
    profile_id = str(payload.get("profileId") or "")
    generation = payload.get("generation")
    if profile_id != _auth.profile_id() or generation != _auth.web_generation():
        return {"success": False, "code": "WEB_SESSION_STALE_CAPTURE",
                "error": "O login expirou ou o perfil mudou. Tente de novo."}
    cookies = _auth._normalize_cookies(payload.get("cookies") or [])
    if not _auth._has_sapisid(cookies):
        return {"success": False, "code": "WEB_SESSION_INVALID",
                "error": "A página não concluiu o login. Tente de novo."}
    try:
        name, avatar, _meta = _account_menu_profile(cookies)
    except InnerTubeError as exc:
        if exc.http_status == 401:
            return {"success": False, "code": "WEB_SESSION_EXPIRED",
                    "error": "O Google não confirmou a sessão. Entre de novo."}
        return {"success": False, "code": "WEB_SESSION_VALIDATION_FAILED",
                "error": "Não foi possível confirmar a conta agora. "
                         "Confira a conexão e tente de novo."}
    if not name:
        return {"success": False, "code": "WEB_SESSION_EXPIRED",
                "error": "A conta não foi detectada. Conclua o login e "
                         "escolha a conta/canal antes de confirmar."}
    return {"success": True,
            "web": {"state": "detected", "signedIn": False,
                    "accountName": name, "avatarUrl": avatar}}


def commit_web_session_candidate(payload):
    """Native-only: re-validate, then persist the confirmed capture."""
    expected = str(payload.get("expectedName") or "").strip()
    validated = validate_web_session_candidate(payload)
    if not validated.get("success"):
        return validated
    identity = validated["web"]
    if expected and identity.get("accountName") != expected:
        return {"success": False, "code": "WEB_SESSION_ACCOUNT_CHANGED",
                "error": "A conta detectada mudou. Confira e tente de novo."}
    # Re-read Set-Cookie from the validation response shape: the
    # candidate jar already carries the browser's current cookies;
    # rotation from here on is persisted by authenticated requests.
    return _auth.commit_web_session(
        payload.get("cookies") or [],
        {"name": identity.get("accountName", ""),
         "avatarUrl": identity.get("avatarUrl", "")},
        str(payload.get("profileId") or ""), payload.get("generation"))


def web_session_status(validate=False):
    """Web-session state, optionally probed against account_menu.

    Layered expiry: HTTP 401 or a logged-out menu means expired;
    400/403/429/network are transient and never delete the credential.
    """
    snapshot = _auth.web_session_snapshot()
    if not validate or snapshot["state"] not in ("connected", "expired"):
        return {"success": True, "web": snapshot}
    try:
        name, avatar, _meta = _account_menu_profile()
    except InnerTubeError as exc:
        if exc.http_status == 401:
            return {"success": True,
                    "web": _auth.mark_web_session_expired()}
        _auth.mark_web_session_error(
            f"WEB_SESSION_HTTP_{exc.http_status}" if exc.http_status
            else "WEB_SESSION_NETWORK")
        snapshot = _auth.web_session_snapshot()
        snapshot = dict(snapshot, state="error",
                        code=snapshot.get("code") or "WEB_SESSION_ERROR")
        return {"success": True, "web": snapshot}
    if not name:
        return {"success": True, "web": _auth.mark_web_session_expired()}
    return {"success": True,
            "web": _auth.mark_web_session_validated(name, avatar)}


def account_status():
    """OAuth and web-session status, kept strictly separate.

    Top-level signedIn/accountName/avatarUrl remain for existing
    surfaces: OAuth identity wins when connected, otherwise the web
    identity is shown. The two are never merged into one another.
    """
    configured = _auth.oauth_configured()
    token = _auth.access_token()
    oauth_connected = bool(token or _auth.has_oauth_session())
    name, avatar = "", ""
    if oauth_connected and token:
        # TVHTML5 accounts_list first (the token's own client), then
        # the Data API. Both are bound to this OAuth token; the web
        # session is deliberately not consulted for OAuth identity.
        for lookup in (_tv_account_profile,
                       lambda: _oauth_profile(token)):
            try:
                found_name, found_avatar = lookup()
            except Exception:
                found_name, found_avatar = "", ""
            name = name or found_name
            avatar = avatar or found_avatar
            if name and avatar:
                break
    oauth = {"signedIn": oauth_connected, "accountName": name,
             "avatarUrl": avatar}
    web = _auth.web_session_snapshot()
    if oauth_connected:
        top_name, top_avatar, source = name, avatar, "oauth"
    elif web["signedIn"]:
        top_name = web["accountName"]
        top_avatar = web["avatarUrl"]
        source = "web"
    else:
        top_name, top_avatar, source = "", "", "none"
    return {"success": True,
            "signedIn": bool(oauth_connected or web["signedIn"]),
            "accountName": top_name, "avatarUrl": top_avatar,
            "identitySource": source,
            "oauthConfigured": configured,
            "oauth": oauth, "web": web,
            **({"expired": True} if web["state"] == "expired"
               and not oauth_connected else {})}


def _collect_home_tracks(data, limit):
    """Tracks from a home browse response, music or TV shape.

    WEB_REMIX (cookie session) answers with musicResponsiveListItem /
    musicTwoRowItem renderers; TVHTML5 (OAuth device token) answers
    with tile/video renderers. Both are parsed here so the account's
    recommendations arrive whichever session the user connected with.
    """
    tracks, seen = [], set()

    def add(track):
        if track and track.get("videoId") and track["videoId"] not in seen and track.get("title"):
            seen.add(track["videoId"])
            tracks.append(track)

    for node in _walk(data):
        for key in ("musicResponsiveListItemRenderer", "musicTwoRowItemRenderer"):
            item = node.get(key)
            if not isinstance(item, dict):
                continue
            track = _playlist_track(item, True) if key.endswith("ListItemRenderer") else None
            if track and isinstance(track.get("queueContext"), dict):
                track["queueContext"] = {
                    **track["queueContext"], "originKind": "home"}
            if track is None:
                endpoint = ((item.get("navigationEndpoint") or {}).get("watchEndpoint") or {})
                video_id = endpoint.get("videoId", "")
                title = _runs_text(item.get("title"))
                if _VIDEO_ID_RE.match(video_id or "") and title:
                    thumbs = (((item.get("thumbnailRenderer") or {}).get("musicThumbnailRenderer") or {})
                              .get("thumbnail") or {}).get("thumbnails") or []
                    subtitle_artist = _artist_from_subtitle(
                        _runs_text(item.get("subtitle")))
                    track = {"id": video_id, "videoId": video_id, "title": title,
                             "artist": subtitle_artist,
                             "artists": [{"name": subtitle_artist}] if subtitle_artist else [],
                             "duration": 0, "thumbnails": thumbs,
                             "thumbnail": _best_thumbnail(thumbs),
                             "uri": f"https://www.youtube.com/watch?v={video_id}",
                             "videoType": _endpoint_music_video_type(endpoint),
                             "musicVideoType": _endpoint_music_video_type(endpoint),
                             "queueContext": _queue_context(endpoint, "home")}
            if track:
                track.setdefault("contentType", "LOCKUP_CONTENT_TYPE_MUSIC")
            add(track)
        lockup = node.get("lockupViewModel")
        if isinstance(lockup, dict):
            # TVHTML5 answers home/search with lockupViewModel now;
            # without this the account home parsed to zero tracks and
            # "Recomendado para você" never appeared. Shorts never
            # belong in a music recommendation shelf.
            if "SHORTS" not in str(lockup.get("contentType") or ""):
                add(_lockup_track(lockup))
        for key in ("tileRenderer", "videoRenderer", "compactVideoRenderer",
                    "playlistVideoRenderer", "gridVideoRenderer"):
            item = node.get(key)
            if not isinstance(item, dict):
                continue
            endpoint = (((item.get("onSelectCommand") or {}).get("watchEndpoint") or {})
                        or ((item.get("navigationEndpoint") or {}).get("watchEndpoint") or {}))
            video_id = str(item.get("videoId") or endpoint.get("videoId") or "")
            title = _runs_text(item.get("title"))
            if not _VIDEO_ID_RE.match(video_id or "") or not title:
                continue
            artist = (_artist_from_subtitle(_runs_text(item.get("subtitle")))
                      or _clean_artist_name(_runs_text(item.get("shortBylineText")))
                      or _clean_artist_name(_runs_text(item.get("longBylineText")))
                      or _clean_artist_name(_runs_text(item.get("ownerText"))))
            thumbs = ((item.get("thumbnail") or {}).get("thumbnails")
                      or (((item.get("header") or {}).get("tileHeaderRenderer") or {})
                          .get("thumbnail") or {}).get("thumbnails") or [])
            duration = _duration_seconds(_runs_text(item.get("lengthText")))
            add({"id": video_id, "videoId": video_id, "title": title,
                 "artist": artist, "artists": [{"name": artist}] if artist else [],
                 "duration": duration, "thumbnails": thumbs,
                 "thumbnail": _best_thumbnail(thumbs),
                 "uri": f"https://www.youtube.com/watch?v={video_id}",
                 **_track_identity_fields(item, video_id, "home")})
        if len(tracks) >= limit:
            break
    return tracks[:limit]


# The account Home is a stack of server shelves (Listen again,
# Forgotten favorites, mixes...). Collecting the whole response in
# document order let whichever shelf came first fill the limit --
# in practice "Favoritos antigos" -- while the shelf the user
# actually replays from, "Ouvir de novo" (Listen again), sat below
# it. The Home recommendation shelf therefore comes from Listen
# again when the account home carries it; other shelves and the
# anonymous/TV shapes keep the previous document-order behaviour.
# Labels are server data, localized; matching is accent/case
# insensitive and titles are never logged, only the shelf kind.
_LISTEN_AGAIN_SHELF_LABELS = {
    "listen again", "ouvir de novo", "ouvir novamente",
    "escute novamente", "escutar novamente", "ouca de novo",
    "escuchar de nuevo", "volver a escuchar", "escuchalo de nuevo",
    "ecouter a nouveau", "reecouter", "erneut anhoren",
    "noch einmal anhoren", "ascolta di nuovo", "luister opnieuw",
}

_SHELF_RENDERER_KEYS = ("musicCarouselShelfRenderer",
                        "musicImmersiveCarouselShelfRenderer",
                        "musicShelfRenderer")


def _shelf_label_key(text):
    normalized = unicodedata.normalize("NFKD", str(text or ""))
    plain = "".join(c for c in normalized
                    if not unicodedata.combining(c))
    return " ".join(plain.lower().split())


def _shelf_title(shelf):
    """Shelf header title only; item titles never count."""
    direct = shelf.get("title")
    if isinstance(direct, (dict, str)):
        text = _runs_text(direct) if isinstance(direct, dict) else direct
        if text:
            return text
    header = shelf.get("header")
    if isinstance(header, dict):
        for node in _walk(header):
            title = node.get("title")
            if isinstance(title, (dict, str)):
                text = (_runs_text(title) if isinstance(title, dict)
                        else title)
                if text:
                    return text
    return ""


def _listen_again_tracks(data, limit):
    """Listen again tracks only, [] when absent/empty.

    No document-order fallback here: home_recommendations_result
    probes every page for a Listen again shelf the shelf parser
    dropped, and only pays the whole-response document-order
    collection when no shelf supplied tracks at all. Probing
    through the fallback collected every page in document order,
    discarded it, then collected it again -- duplicate CPU on
    the largest responses the app parses.
    """
    seen_shelves = set()
    for node in _walk(data):
        for key in _SHELF_RENDERER_KEYS:
            shelf = node.get(key)
            if not isinstance(shelf, dict) or id(shelf) in seen_shelves:
                continue
            seen_shelves.add(id(shelf))
            if _shelf_label_key(_shelf_title(shelf)) \
                    not in _LISTEN_AGAIN_SHELF_LABELS:
                continue
            tracks = _collect_home_tracks(
                shelf.get("contents") or shelf, limit)
            if tracks:
                return tracks
    return []


def _home_tracks_with_shelf(data, limit):
    """(tracks, shelf_kind) for the Home recommendation shelf.

    shelf_kind is "listen-again" when the account home's Listen
    again shelf supplied the tracks, else "document-order" (the
    honest fallback: no such shelf, or it parsed empty, so the
    previous whole-response collection fills the shelf and the
    diagnostics say so instead of claiming Listen again).
    """
    tracks = _listen_again_tracks(data, limit)
    if tracks:
        return tracks, "listen-again"
    return _collect_home_tracks(data, limit), "document-order"


def _home_tracks(data, limit):
    return _collect_home_tracks(data, limit)


# The whole account Home, shelf by shelf as the server delivers it:
# titles and order are the server's, items stay in shelf order, and
# every item is tappable in our UI -- songs play, album/playlist/mix
# cards open that playlist, artist cards open artist search. Cards
# with no playable/openable target are dropped, never shown dead.
_PLAYLIST_CARD_ID_RE = re.compile(
    r"^(PL|OLAK|RDCLAK|UU|LL|FL|OL|RD)[A-Za-z0-9_-]+$")


def _shelf_card(entry):
    songs = _collect_home_tracks(entry, 1)
    if songs:
        aspect = _thumbnail_aspect(songs[0].get("thumbnails"))
        if not aspect and str(songs[0].get("musicVideoType")
                              or songs[0].get("videoType") or "") \
                .endswith("_OMV"):
            aspect = round(16 / 9, 4)
        return {**songs[0], "kind": "song", "artworkAspect": aspect}
    item = None
    if isinstance(entry, dict):
        for key in ("musicTwoRowItemRenderer",
                    "musicResponsiveListItemRenderer"):
            if isinstance(entry.get(key), dict):
                item = entry[key]
                break
    if item is None:
        return None
    title = _runs_text(item.get("title"))
    if not title:
        return None
    subtitle = _runs_text(item.get("subtitle"))
    thumbs = (((item.get("thumbnailRenderer") or {})
               .get("musicThumbnailRenderer") or {})
              .get("thumbnail") or {}).get("thumbnails") or []
    if not thumbs:
        thumbs = (((item.get("thumbnail") or {})
                   .get("musicThumbnailRenderer") or {})
                  .get("thumbnail") or {}).get("thumbnails") or []
    browse_id, playlist_id = "", ""
    for node in _walk(item):
        browse = node.get("browseEndpoint")
        if isinstance(browse, dict) and not browse_id:
            browse_id = str(browse.get("browseId") or "")
        watch = node.get("watchEndpoint")
        if isinstance(watch, dict) and not playlist_id:
            playlist_id = str(watch.get("playlistId") or "")
    if not _PLAYLIST_CARD_ID_RE.match(playlist_id):
        playlist_id = browse_id if _PLAYLIST_CARD_ID_RE.match(
            browse_id) else ""
    base = {"title": title, "subtitle": subtitle,
            "artist": _artist_from_subtitle(subtitle),
            "thumbnails": thumbs, "thumbnail": _best_thumbnail(thumbs),
            "artworkUrl": _best_thumbnail(thumbs),
            "artworkAspect": _thumbnail_aspect(thumbs)}
    if playlist_id:
        return {**base, "kind": "playlist", "id": playlist_id,
                "playlistId": playlist_id}
    if browse_id.startswith("UC"):
        return {**base, "kind": "artist", "id": browse_id,
                "artist": title}
    return None


def _home_shelves(data, per_shelf_limit=30, max_shelves=24):
    """[{title, items}] in server order; empty shelves skipped."""
    shelves, seen_shelves = [], set()
    for node in _walk(data):
        for key in _SHELF_RENDERER_KEYS + ("richShelfRenderer",
                                           "shelfRenderer"):
            shelf = node.get(key)
            if not isinstance(shelf, dict) or id(shelf) in seen_shelves:
                continue
            seen_shelves.add(id(shelf))
            title = _shelf_title(shelf)
            contents = shelf.get("contents") or shelf.get("items") or []
            if not title or not isinstance(contents, list):
                continue
            items, seen_items = [], set()
            for entry in contents:
                card = _shelf_card(entry)
                if not card:
                    continue
                identity = (card.get("kind"),
                            card.get("videoId") or card.get("id"))
                if identity in seen_items:
                    continue
                seen_items.add(identity)
                items.append(card)
                if len(items) >= per_shelf_limit:
                    break
            if items:
                shelves.append({"title": title, "items": items})
                if len(shelves) >= max_shelves:
                    return shelves
    return shelves


def _home_continuation_token(data):
    """Next-shelves token from the section list only.

    Shelf-internal continuations (more items in one carousel) must
    not be followed as if they were more shelves.
    """
    for node in _walk(data):
        for key in ("sectionListRenderer", "sectionListContinuation"):
            section = node.get(key)
            if not isinstance(section, dict):
                continue
            for sub in _walk(section.get("continuations") or []):
                token = str((sub.get("nextContinuationData") or {})
                            .get("continuation") or "")
                if token:
                    return token
            contents = section.get("contents") or []
            if contents and isinstance(contents[-1], dict):
                renderer = contents[-1].get("continuationItemRenderer")
                if isinstance(renderer, dict):
                    endpoint = renderer.get("continuationEndpoint") or {}
                    token = str(((endpoint.get("continuationCommand")
                                  or {}).get("token")) or "")
                    if token:
                        return token
    return ""


def home_recommendations_result(limit=30):
    """Home shelves with honest diagnostics (no secrets, no titles).

    Order: validated web session (YouTube Music home, personalized),
    then OAuth TV home, then the anonymous Music home so a person
    without any YouTube account still lands on music instead of an
    empty screen. Account attempts never silently degrade: their
    outcome is reported in diagnostics even when a fallback fills
    the shelf.
    """
    attempts = []
    web = _auth.web_session_snapshot()
    oauth = bool(_auth.access_token())

    def attempt(source, host, client, browse_id, auth_mode,
                account_required):
        diag = {"source": source, "client": client, "browseId": browse_id,
                "state": "error", "httpStatus": 0, "received": 0,
                "kept": 0, "code": "", "authProof": "", "shelf": "",
                "shelfCount": 0, "shelfItemCount": 0,
                "shelfSongCount": 0, "pages": 0}
        try:
            data, meta = _post_with_metadata(
                host, "browse", client, {"browseId": browse_id},
                timeout=10, account_required=account_required,
                auth_mode=auth_mode)
            diag["httpStatus"] = meta.get("httpStatus", 0)
            diag["authProof"] = meta.get("authProof", "")
            pages = [data]
            # The Music home delivers its shelves over continuation
            # pages; follow a bounded number so the Home shows the
            # shelves the server sent, in order. A failed page keeps
            # the shelves already received (pages says how many).
            if browse_id == "FEmusic_home":
                seen_tokens = set()
                for _page in range(3):
                    token = _home_continuation_token(pages[-1])
                    if not token or token in seen_tokens:
                        break
                    seen_tokens.add(token)
                    try:
                        more, _meta = _post_with_metadata(
                            host, "browse", client,
                            {"continuation": token}, timeout=10,
                            account_required=account_required,
                            auth_mode=auth_mode)
                    except InnerTubeError:
                        break
                    pages.append(more)
            diag["pages"] = len(pages)
            shelves, seen_shelf_keys = [], set()
            for page in pages:
                for shelf in _home_shelves(page, limit):
                    first = shelf["items"][0]
                    key = (shelf["title"], first.get("kind"),
                           first.get("videoId") or first.get("id"))
                    if key in seen_shelf_keys:
                        continue
                    seen_shelf_keys.add(key)
                    shelves.append(shelf)
            shelves = shelves[:24]
            diag["shelfCount"] = len(shelves)
            diag["shelfItemCount"] = sum(
                len(shelf["items"]) for shelf in shelves)
            diag["shelfSongCount"] = sum(
                1 for shelf in shelves for item in shelf["items"]
                if item.get("kind") == "song")
            # Flat tracks stay for existing surfaces: the Listen
            # again songs when that shelf exists, else the songs of
            # every shelf across every page in server order. The
            # anonymous home's first page can be playlist cards only,
            # with the songs arriving in continuation shelves; the
            # old first-page document-order collection returned zero
            # tracks for it while the shelves themselves were full.
            tracks = []
            for shelf in shelves:
                if _shelf_label_key(shelf["title"]) in \
                        _LISTEN_AGAIN_SHELF_LABELS:
                    tracks = [item for item in shelf["items"]
                              if item.get("kind") == "song"][:limit]
                    if tracks:
                        diag["shelf"] = "listen-again"
                        break
            if not tracks:
                # A Listen again shelf the shelf parser dropped
                # (odd contents shape) still wins over the rest.
                for page in pages:
                    # Probe only: no document-order collection is
                    # paid here (see _listen_again_tracks); the
                    # fallback below collects once, if reached.
                    page_tracks = _listen_again_tracks(page, limit)
                    if page_tracks:
                        tracks = page_tracks
                        diag["shelf"] = "listen-again"
                        break
            if not tracks:
                seen_ids = set()
                for shelf in shelves:
                    for item in shelf["items"]:
                        video_id = item.get("videoId") or item.get("id")
                        if item.get("kind") != "song" or not video_id \
                                or video_id in seen_ids:
                            continue
                        seen_ids.add(video_id)
                        tracks.append(item)
                        if len(tracks) >= limit:
                            break
                    if len(tracks) >= limit:
                        break
                if tracks:
                    diag["shelf"] = "shelves"
            if not tracks:
                # No shelf songs at all (e.g. the TV shape): the
                # previous document-order collection, now over
                # every page instead of only the first.
                seen_ids = set()
                for page in pages:
                    for track in _collect_home_tracks(page, limit):
                        if track["videoId"] in seen_ids:
                            continue
                        seen_ids.add(track["videoId"])
                        tracks.append(track)
                        if len(tracks) >= limit:
                            break
                    if len(tracks) >= limit:
                        break
                diag["shelf"] = "document-order"
            diag["received"] = len(tracks)
            diag["kept"] = len(tracks)
            diag["state"] = "ok" if tracks or shelves else "empty"
            attempts.append(diag)
            return tracks, shelves
        except InnerTubeError as exc:
            diag["httpStatus"] = exc.http_status
            diag["code"] = exc.code
            diag["authProof"] = (getattr(exc, "meta", None)
                                 or {}).get("authProof", "")
            diag["state"] = ("expired" if exc.http_status == 401
                             else "error")
            attempts.append(diag)
            return [], []

    if web["state"] in ("connected", "expired"):
        tracks, shelves = attempt(
            "web-music", "music.youtube.com", "WEB_REMIX",
            "FEmusic_home", "web", True)
        if tracks or shelves:
            if web["state"] == "expired":
                _auth.mark_web_session_validated(
                    web["accountName"], web["avatarUrl"])
            return {"success": True, "tracks": tracks,
                    "shelves": shelves,
                    "count": len(tracks),
                    "diagnostics": {"source": "web-music", "state": "ok",
                                    "shelf": attempts[-1]["shelf"],
                                    "shelfCount": attempts[-1]["shelfCount"],
                                    "shelfItemCount": attempts[-1]["shelfItemCount"],
                                    "shelfSongCount": attempts[-1]["shelfSongCount"],
                                    "attempts": attempts}}
        last = attempts[-1]
        if last["state"] == "expired" or (
                last["state"] == "empty" and web["state"] == "expired"):
            _auth.mark_web_session_expired()
        elif last["state"] == "error":
            _auth.mark_web_session_error(last["code"] or "WEB_SESSION_ERROR")
    if oauth:
        tracks, shelves = attempt(
            "oauth-tv", "www.youtube.com", "TVHTML5",
            "FEwhat_to_watch", "oauth", True)
        if tracks or shelves:
            return {"success": True, "tracks": tracks,
                    "shelves": shelves,
                    "count": len(tracks),
                    "diagnostics": {"source": "oauth-tv", "state": "ok",
                                    "shelf": attempts[-1]["shelf"],
                                    "shelfCount": attempts[-1]["shelfCount"],
                                    "shelfItemCount": attempts[-1]["shelfItemCount"],
                                    "shelfSongCount": attempts[-1]["shelfSongCount"],
                                    "attempts": attempts}}
    # No usable account home: anonymous Music home. This is the
    # no-YouTube path (Spotify/Deezer/Apple Music people, new users):
    # direct music on the home screen, labelled as a starting point
    # by the UI, and replaced by local taste as soon as it exists.
    tracks, shelves = attempt(
        "anonymous-music", "music.youtube.com", "WEB_REMIX",
        "FEmusic_home", "none", False)
    # The account attempt is the first one (web) or the oauth-tv
    # one — never the anonymous fallback appended after them.
    account_state = ""
    for diag in attempts:
        if diag["source"] in ("web-music", "oauth-tv"):
            account_state = diag["state"]
            break
    return {"success": True, "tracks": tracks, "shelves": shelves,
            "count": len(tracks),
            "diagnostics": {
                "source": "anonymous-music" if tracks or shelves else "none",
                "state": "ok" if tracks or shelves else "empty",
                "accountState": account_state,
                "shelf": attempts[-1]["shelf"] if attempts else "",
                "shelfCount": attempts[-1]["shelfCount"] if attempts else 0,
                "shelfItemCount": attempts[-1]["shelfItemCount"] if attempts else 0,
                "shelfSongCount": attempts[-1]["shelfSongCount"] if attempts else 0,
                "code": attempts[-1]["code"] if attempts else "",
                "attempts": attempts}}


def home_recommendations(limit=30):
    return home_recommendations_result(limit)["tracks"]


def _is_music_track(track):
    """Music-only filter for the account history shelf.

    TV history mixes songs, normal videos and Shorts. Lockups carry
    contentType (MUSIC/VIDEO/SHORTS); music renderers and "- Topic"
    channels are songs by construction. Unknown shapes are kept only
    when they do not look like a Short (<=60s with no artist).
    """
    if not track:
        return False
    ctype = str(track.get("contentType") or "")
    if "SHORTS" in ctype or "VIDEO" in ctype:
        return False
    if "MUSIC" in ctype:
        return True
    artist = str(track.get("artist") or "")
    if artist.endswith("- Topic") or artist.endswith(" - Topic"):
        return True
    if track.get("musicVideoType"):
        return True
    # Unknown shape (plain tile/video renderer): not proven music,
    # and Davi asked for songs only -- normal videos stay out.
    return False


def account_history(limit=50):
    """The connected account's YouTube watch history, music only.

    OAuth only: the web session is scoped to home/queue/music
    search, never history. The TV
    token reads FEhistory as TVHTML5 and the mixed feed is filtered
    to songs (no normal videos, no Shorts). Never anonymous.
    """
    if not _auth.access_token():
        return []
    attempts = [("www.youtube.com", "TVHTML5", "FEhistory")]
    for host, client, browse_id in attempts:
        try:
            data = _post(host, "browse", client, {"browseId": browse_id},
                         timeout=20, account_required=True)
        except InnerTubeError:
            continue
        tracks = [t for t in _home_tracks(data, limit * 3)
                  if _is_music_track(t)]
        if tracks:
            return tracks[:limit]
    return []


def _account_playlist_items(data, limit=100):
    """Playlist cards from a library browse response (music/TV shapes)."""
    playlists, seen = [], set()
    def add(pid, name, subtitle, thumbs):
        pid = str(pid or '')
        if pid.startswith('VL'): pid = pid[2:]
        if not pid or pid in seen or not name: return
        # Library shelves also carry albums/artists/podcasts; only real
        # playlist ids (PL/OLAK/RDCLAK/UU/LL...) belong in the library.
        if not re.match(r'^(PL|OLAK|RDCLAK|UU|LL|FL|OL)[A-Za-z0-9_-]+$', pid): return
        seen.add(pid)
        count = 0
        match = re.search(r'(\d+)\s*(?:músicas|musicas|songs|vídeos|videos)', subtitle or '', re.I)
        if match: count = int(match.group(1))
        playlists.append({'id': 'youtube:' + pid, 'youtubePlaylistId': pid,
            'name': name, 'description': subtitle or '', 'trackCount': count,
            'artworkUrl': _best_thumbnail(thumbs), 'source': 'youtube-account'})
    for node in _walk(data):
        for key in ('musicTwoRowItemRenderer','musicResponsiveListItemRenderer',
                    'tileRenderer','gridPlaylistRenderer','playlistRenderer',
                    'compactPlaylistRenderer'):
            item = node.get(key)
            if not isinstance(item, dict): continue
            endpoint = ((item.get('navigationEndpoint') or {})
                        or ((item.get('onSelectCommand') or {})))
            browse = ((endpoint.get('browseEndpoint') or {}).get('browseId')
                      or item.get('playlistId') or '')
            name = _runs_text(item.get('title'))
            subtitle = (_runs_text(item.get('subtitle'))
                        or _runs_text(item.get('videoCountText'))
                        or _runs_text(item.get('shortBylineText')))
            if key == 'musicResponsiveListItemRenderer':
                cols=[]
                for col in item.get('flexColumns') or []:
                    r=(col or {}).get('musicResponsiveListItemFlexColumnRenderer') or {}
                    cols.append(_runs_text(r.get('text')))
                name = cols[0] if cols else name
                subtitle = cols[1] if len(cols)>1 else subtitle
            thumbs = ((((item.get('thumbnailRenderer') or {}).get('musicThumbnailRenderer') or {})
                       .get('thumbnail') or {}).get('thumbnails')
                      or ((item.get('thumbnail') or {}).get('thumbnails'))
                      or (((item.get('header') or {}).get('tileHeaderRenderer') or {})
                          .get('thumbnail') or {}).get('thumbnails') or [])
            add(browse, name, subtitle, thumbs)
        lockup = node.get('lockupViewModel')
        if isinstance(lockup, dict):
            meta = ((lockup.get('metadata') or {}).get('lockupMetadataViewModel') or {})
            name = str(((meta.get('title') or {}).get('content')) or '')
            thumbs = (((lockup.get('contentImage') or {}).get('thumbnailViewModel') or {})
                      .get('image') or {}).get('sources') or []
            add(lockup.get('contentId'), name, '', thumbs)
        if len(playlists) >= limit: break
    return playlists[:limit]


def account_playlists(limit=100):
    """The connected account's own/saved YouTube playlists for Library.

    OAuth only as TVHTML5; the web session is scoped to
    home/queue/music search, never the library.
    Never anonymous: another person's/visitor shelves must not appear
    as the user's playlists.
    """
    if not _auth.access_token():
        return []
    attempts = [('www.youtube.com','TVHTML5','FEplaylist_aggregation'),
                ('www.youtube.com','TVHTML5','FElibrary')]
    found, seen = [], set()
    for host, client, browse_id in attempts:
        try:
            data = _post(host, 'browse', client, {'browseId': browse_id},
                         timeout=20, account_required=True)
        except InnerTubeError:
            continue
        for playlist in _account_playlist_items(data, limit):
            if playlist['youtubePlaylistId'] not in seen:
                seen.add(playlist['youtubePlaylistId']); found.append(playlist)
        if found:
            break
    return found[:limit]


def account_playlist(playlist_id):
    """Tracks of an account playlist (may be private), authenticated."""
    pid = str(playlist_id or '').removeprefix('youtube:').removeprefix('VL')
    attempts = []
    if pid.startswith('MPREb_'):
        # Album browse id: browsed directly, never VL-prefixed.
        attempts.append(('music.youtube.com','WEB_REMIX',False))
    else:
        if _auth.access_token(): attempts.append(('www.youtube.com','TVHTML5',True))
        attempts.append(('music.youtube.com','WEB_REMIX',False))
    last = None
    for host, client, account in attempts:
        body={'browseId': pid if pid.startswith('MPREb_') else 'VL'+pid}; tracks=[]; title=''; thumbs=[]; seen=set()
        try:
            for _page in range(25):
                data=_post(host,'browse',client,body,timeout=20,account_required=account,auth_mode='oauth' if account else 'none')
                title = title or _playlist_title(data)
                for node in _walk(data):
                    for key in ('musicResponsiveListItemRenderer','playlistVideoRenderer'):
                        item=node.get(key)
                        if isinstance(item,dict):
                            track=_playlist_track(item, key.startswith('music'))
                            if track: tracks.append(track)
                    if isinstance(node.get('lockupViewModel'),dict):
                        track=_lockup_track(node['lockupViewModel'])
                        if track: tracks.append(track)
                    # TVHTML5 (OAuth token) answers with tileRenderer;
                    # without this the account playlist came back empty
                    # and only the anonymous fallback could fill it.
                    if isinstance(node.get('tileRenderer'),dict):
                        tracks.extend(_home_tracks(
                            {'tileRenderer': node['tileRenderer']}, 1))
                token=_continuation_token(data)
                if not token or token in seen or len(tracks)>=5000: break
                seen.add(token); body={'continuation':token}
        except InnerTubeError as exc:
            last=exc; continue
        if tracks:
            return {'success':True,'title':title,'tracks':tracks,'thumbnails':thumbs}
    raise last or InnerTubeError('Playlist unavailable or empty','INNERTUBE_VIDEO_UNAVAILABLE')


# Radio queue (next / RDAMVM): official YouTube Music automix. With a
# web session it is the account's own queue; without any YouTube
# account the same radio runs anonymously seeded by current/local
# taste. Continuations stay in Python keyed by profile+generation+seed.
_RADIO_LOCK = _threading.RLock()
_RADIO_BUFFERS = {}

def _radio_track(item):
    if not isinstance(item, dict):
        return None
    endpoint = ((item.get("navigationEndpoint") or {}).get("watchEndpoint") or {})
    video_id = str(item.get("videoId") or endpoint.get("videoId") or "")
    title = _runs_text(item.get("title"))
    if not _VIDEO_ID_RE.match(video_id) or not title:
        return None
    artist = (_artist_from_subtitle(_runs_text(item.get("longBylineText")))
              or _artist_from_subtitle(_runs_text(item.get("shortBylineText"))))
    thumbs = ((item.get("thumbnail") or {}).get("thumbnails") or [])
    video_type = (((endpoint.get("watchEndpointMusicSupportedConfigs") or {}).get("watchEndpointMusicConfig") or {}).get("musicVideoType") or "")
    badges = json.dumps(item.get("badges") or [])
    return {"id": video_id, "videoId": video_id, "title": title,
        "artist": artist, "artists": [{"name": artist}] if artist else [],
        "duration": _duration_seconds(_runs_text(item.get("lengthText"))),
        "thumbnails": thumbs, "thumbnail": _best_thumbnail(thumbs),
        "uri": f"https://www.youtube.com/watch?v={video_id}",
        "videoType": video_type, "musicVideoType": video_type,
        "contentType": "LOCKUP_CONTENT_TYPE_MUSIC" if video_type else "",
        "isLive": "LIVE" in badges.upper(), "is_live": "LIVE" in badges.upper(),
        "sourceName": "youtube_music_radio", "resultType": "song",
        "queueContext": _queue_context(endpoint, "queue")}

def _segment_map(raw):
    """Validated segmentMap list or None.

    Each segment says where a stretch of shared music starts on the
    primary timeline, where it starts on the counterpart timeline and
    how long it lasts. Values arrive as strings. A malformed or
    overlapping map is dropped whole: a wrong jump is worse than the
    plain same-position flip. Gaps are legitimate (extra scene in
    one version); overlaps on either timeline are not.
    """
    if not isinstance(raw, dict):
        return None
    entries = raw.get("segment")
    if not isinstance(entries, list) or not entries \
            or len(entries) > 64:
        return None
    segments = []
    for entry in entries:
        if not isinstance(entry, dict):
            return None
        try:
            primary = int(entry.get(
                "primaryVideoStartTimeMilliseconds"))
            counterpart = int(entry.get(
                "counterpartVideoStartTimeMilliseconds"))
            duration = int(entry.get("durationMilliseconds"))
        except (TypeError, ValueError):
            return None
        if primary < 0 or counterpart < 0 or duration <= 0 \
                or primary > 86400000 or counterpart > 86400000 \
                or duration > 86400000:
            return None
        segments.append({"primaryStartMs": primary,
                         "counterpartStartMs": counterpart,
                         "durationMs": duration})
    segments.sort(key=lambda item: item["primaryStartMs"])
    for previous, current in zip(segments, segments[1:]):
        if current["primaryStartMs"] < previous["primaryStartMs"] \
                + previous["durationMs"]:
            return None
        if current["counterpartStartMs"] \
                < previous["counterpartStartMs"] \
                + previous["durationMs"]:
            return None
    return segments


def _counterpart_metadata(wrapper, primary_video_id=""):
    """Official counterpart of one queue slot, or None.

    The wrapper's counterpart is the alternate version of the SAME
    slot (ATV studio audio <-> OMV official clip) with the
    segmentMap that aligns the two timelines. It is slot metadata
    only: never queued, never reordered into recommendations. It
    may be absent -- anonymous answers, imported playlists and
    slots without a pair simply carry none, and the flip keeps its
    search fallback. No login or Premium is required by the app.
    """
    counterparts = wrapper.get("counterpart") \
        if isinstance(wrapper, dict) else None
    if not isinstance(counterparts, list) or not counterparts:
        return None
    first = counterparts[0]
    if not isinstance(first, dict):
        return None
    renderer = ((first.get("counterpartRenderer") or {})
                .get("playlistPanelVideoRenderer"))
    if not isinstance(renderer, dict):
        return None
    alt = _radio_track(renderer)
    if not alt or alt["videoId"] == primary_video_id:
        return None
    return {"videoId": alt["videoId"],
            "musicVideoType": alt.get("musicVideoType") or "",
            "durationMs": int(alt.get("duration") or 0) * 1000,
            "segmentMap": _segment_map(first.get("segmentMap"))}


def _queue_panels(data):
    """(panel contents lists, source label) for a next response.

    The queue is exactly one panel: the first tab's
    musicQueueRenderer panel on a first page, or
    continuationContents.playlistPanelContinuation on a continuation
    page. Other tabs (lyrics/related) and shelves elsewhere in the
    response are not the queue, even when they carry the same
    renderer shapes. The walk fallback only covers response shapes
    without the canonical tab path.
    """
    if isinstance(data, dict):
        contents = data.get("contents")
        tabs = (((((contents if isinstance(contents, dict) else {})
                   .get("singleColumnMusicWatchNextResultsRenderer") or {})
                  .get("tabbedRenderer") or {})
                 .get("watchNextTabbedResultsRenderer") or {})
                .get("tabs") or [])
        for tab in tabs if isinstance(tabs, list) else []:
            content = ((tab.get("tabRenderer") or {}).get("content") or {}) \
                if isinstance(tab, dict) else {}
            panel = (((content.get("musicQueueRenderer") or {})
                      .get("content") or {})
                     .get("playlistPanelRenderer") or {})
            if isinstance(panel, dict) and isinstance(
                    panel.get("contents"), list):
                return [panel], "queue-tab"
        # continuationContents before the walk, even when a
        # contents tree is also present: a continuation answer
        # that also carries shelves/related panels must contribute
        # ONLY its continuation panel. The old walk spliced every
        # panel it found (first page + continuation + decoys)
        # into one queue -- one way a Familiar first page of ~25
        # became 50 mostly-unknown tracks over 3 pages (0.5.3:
        # pages=3 received=73 kept=50 panelItems=25).
        continuation = ((data.get("continuationContents") or {})
                        .get("playlistPanelContinuation") or {})
        if isinstance(continuation, dict) and isinstance(
                continuation.get("contents"), list):
            return [continuation], "continuation"
    # Walk fallback: ONE panel only, never a splice of several.
    for node in _walk(data):
        for key in ("playlistPanelRenderer",
                    "playlistPanelContinuation"):
            panel = node.get(key)
            if isinstance(panel, dict) and isinstance(
                    panel.get("contents"), list):
                return [panel], "walk"
    return [], "none"


def _radio_tracks_with_stats(data, seed=""):
    """Queue tracks from a next response, scoped to the queue panel.

    Only the queue panel's contents are the queue, in panel order.
    A wrapper contributes only its primaryRenderer as a queue entry;
    its counterpart (the alternate audio/video version of the same
    slot) is kept as slot metadata on that track -- with its
    segmentMap -- and counted, never queued as an extra track.
    Renderers elsewhere
    in the response (related tab, shelves, headers) are not queue
    entries and are discarded and counted too.

    Stats are safe diagnostics: counts and categories only, no ids
    or titles. The account-proof counts (likeStatus / feedbackTokens
    / inLibrary / selected seed / ATV vs OMV mix) are what separates
    a personalized account queue from a generic radio answer in the
    log: idsHash alone only proves queue == grid.
    """
    panels, panel_source = _queue_panels(data)
    inside_ids = set()
    for panel in panels:
        for item in panel["contents"]:
            for sub in _walk(item):
                inside_ids.add(id(sub))

    def count_outside(node):
        if isinstance(node, dict):
            if id(node) in inside_ids:
                return 0
            count = sum(
                1 for key in ("playlistPanelVideoRenderer",
                              "playlistPanelVideoWrapperRenderer",
                              "musicResponsiveListItemRenderer",
                              "lockupViewModel")
                if isinstance(node.get(key), dict))
            for key, value in node.items():
                # A discarded wrapper is one entry; do not also count
                # the primary/counterpart renderers nested inside it.
                if key != "playlistPanelVideoWrapperRenderer":
                    count += count_outside(value)
            return count
        if isinstance(node, list):
            return sum(count_outside(item) for item in node)
        return 0

    tracks, seen = [], set()
    stats = {"panelItems": 0, "wrapperCount": 0,
             "counterpartDiscarded": 0, "counterpartCount": 0,
             "segmentMapCount": 0,
             "outsidePanelDiscarded": count_outside(data),
             "panelSource": panel_source,
             "selectedCount": 0, "seedPosition": -1,
             "seedSelected": False,
             "atvCount": 0, "omvCount": 0, "unknownTypeCount": 0,
             "likeStatusCount": 0, "feedbackTokenCount": 0,
             "inLibraryCount": 0, "seedCounterpartId": ""}
    for panel in panels:
        for item in panel["contents"]:
            if not isinstance(item, dict):
                continue
            stats["panelItems"] += 1
            track = None
            raw = None
            wrapper = item.get("playlistPanelVideoWrapperRenderer")
            panel_video = item.get("playlistPanelVideoRenderer")
            responsive = item.get("musicResponsiveListItemRenderer")
            lockup = item.get("lockupViewModel")
            if isinstance(wrapper, dict):
                stats["wrapperCount"] += 1
                counterpart = wrapper.get("counterpart")
                if counterpart and seed:
                    primary = wrapper.get("primaryRenderer") or {}
                    primary_raw = primary.get(
                        "playlistPanelVideoRenderer") or primary
                    primary_track = _radio_track(primary_raw) \
                        if isinstance(primary_raw, dict) else None
                    if primary_track and \
                            primary_track["videoId"] == seed:
                        for sub in _walk(counterpart):
                            alt = sub.get(
                                "playlistPanelVideoRenderer")
                            if isinstance(alt, dict):
                                alt_track = _radio_track(alt)
                                if alt_track and str(
                                        alt_track.get(
                                            "musicVideoType") or ""
                                ).endswith("_ATV"):
                                    stats["seedCounterpartId"] = \
                                        alt_track["videoId"]
                                    break
                if counterpart:
                    discarded = sum(
                        1 for sub in _walk(counterpart)
                        if isinstance(
                            sub.get("playlistPanelVideoRenderer"), dict))
                    stats["counterpartDiscarded"] += discarded or 1
                primary = wrapper.get("primaryRenderer") or {}
                if isinstance(primary, dict):
                    raw = primary.get("playlistPanelVideoRenderer") or primary
                    track = _radio_track(raw)
                    if track:
                        metadata = _counterpart_metadata(
                            wrapper, track["videoId"])
                        if metadata:
                            track["counterpart"] = metadata
                            stats["counterpartCount"] += 1
                            if metadata.get("segmentMap"):
                                stats["segmentMapCount"] += 1
            elif isinstance(panel_video, dict):
                raw = panel_video
                track = _radio_track(panel_video)
            elif isinstance(responsive, dict):
                raw = responsive
                track = _playlist_track(responsive, True)
            elif isinstance(lockup, dict) and "SHORTS" not in str(
                    lockup.get("contentType") or ""):
                raw = lockup
                track = _lockup_track(lockup)
            if isinstance(raw, dict):
                if raw.get("selected") is True:
                    stats["selectedCount"] += 1
                # Account markers nest: likeStatus/feedbackTokens/
                # inLibrary also live under menu/badges renderers
                # inside the row, not only at its top level.
                # Counting only the top level under-reported the
                # account proof. Each row counts once per marker;
                # raw is the primary renderer, so a counterpart's
                # markers never leak into the count.
                marker_keys = set()
                for sub in _walk(raw):
                    for marker in ("likeStatus", "feedbackTokens",
                                   "inLibrary"):
                        value = sub.get(marker)
                        if value is True or (value and value is not False):
                            if marker == "feedbackTokens" and not (
                                    isinstance(value, dict) and value):
                                continue
                            marker_keys.add(marker)
                if "likeStatus" in marker_keys:
                    stats["likeStatusCount"] += 1
                if "feedbackTokens" in marker_keys:
                    stats["feedbackTokenCount"] += 1
                if "inLibrary" in marker_keys:
                    stats["inLibraryCount"] += 1
            if track:
                video_type = str(track.get("musicVideoType") or "")
                if video_type.endswith("_ATV"):
                    stats["atvCount"] += 1
                elif video_type.endswith("_OMV"):
                    stats["omvCount"] += 1
                else:
                    stats["unknownTypeCount"] += 1
                if seed and track["videoId"] == seed:
                    if stats["seedPosition"] < 0:
                        stats["seedPosition"] = len(tracks)
                    if isinstance(raw, dict) and raw.get("selected") is True:
                        stats["seedSelected"] = True
            if track and "counterpart" not in track:
                # Absence marker for this queue slot. It only becomes
                # authoritative ("no official clip") in JS when the
                # page is a proven account queue that delivered
                # counterparts for other slots; anonymous/playlist
                # absence proves nothing.
                track["counterpartAbsent"] = True
            if track and track.get("videoId") not in seen:
                seen.add(track["videoId"]); tracks.append(track)
    return tracks, stats

def _radio_tracks(data):
    return _radio_tracks_with_stats(data)[0]

def _radio_continuation(data):
    """(token, kind) for the queue panel only.

    Automix/radio continuations live under nextRadioContinuationData;
    nextContinuationData is the plain playlist shape. Reading only
    the latter (and falling back to any continuationItemRenderer in
    the whole response, e.g. the related tab) gave a dead or foreign
    token, so the queue exhausted after the first page and could
    never fill 50 after filtering. The token itself is never logged;
    only its kind is.
    """
    panels, _source = _queue_panels(data)
    for key, kind in (("nextRadioContinuationData", "radio"),
                      ("nextContinuationData", "next")):
        for panel in panels:
            for sub in _walk(panel.get("continuations") or []):
                token = ((sub.get(key) or {}).get("continuation") or "")
                if token:
                    return str(token), kind
    for panel in panels:
        for item in panel["contents"]:
            renderer = item.get("continuationItemRenderer") \
                if isinstance(item, dict) else None
            if isinstance(renderer, dict):
                endpoint = renderer.get("continuationEndpoint") or {}
                token = ((endpoint.get("continuationCommand") or {})
                         .get("token") or "")
                if token:
                    return str(token), "item"
    return "", ""

def _fnv_id_hash(video_id):
    """Same FNV-1a proof as JS queueIdsHash for one id (no raw id)."""
    value = 0x811C9DC5
    for char in str(video_id or ""):
        value ^= ord(char)
        value = (value * 0x01000193) & 0xFFFFFFFF
    value ^= 0x0A
    value = (value * 0x01000193) & 0xFFFFFFFF
    return format(value, "08x")

# Tuner chips above the automix queue (All / Familiar / Popular /
# Discover / Deep cuts / Party / genre...). The chip set and labels
# are server data, localized; each chip carries its own tuned
# playlistId+params in queueUpdateCommand.fetchContentsCommand.
# Familiar only appears for a recognized account (it is built from
# the listening history), so its presence is account evidence and
# selecting it is how the queue becomes the familiar one instead
# of the default All discovery mix. Labels observed: en "Familiar",
# pt variants below; matching is accent/case-insensitive.
_FAMILIAR_CHIP_LABELS = {
    "familiar", "familiares", "conhecidas", "musicas conhecidas",
    "listen again", "ouvir novamente", "ouvir de novo",
    "escutar novamente", "familiar songs", "canciones conocidas",
    "conocidas", "familieres", "bekannte", "vertraute",
}
_ALL_CHIP_LABELS = {"all", "tudo", "todo", "todos", "tous", "alle"}


def _chip_label_key(text):
    normalized = unicodedata.normalize("NFKD", str(text or ""))
    plain = "".join(c for c in normalized
                    if not unicodedata.combining(c))
    return " ".join(plain.lower().split())


def _tuner_chips(data):
    """Chips from the queue panel's subHeaderChipCloud only.

    Scoped to the first tab's musicQueueRenderer: other chip clouds
    in the response (save/like actions, related tab) are not the
    queue tuner and must not be read as Familiar evidence.
    """
    contents = data.get("contents") if isinstance(data, dict) else None
    tabs = (((((contents if isinstance(contents, dict) else {})
               .get("singleColumnMusicWatchNextResultsRenderer") or {})
              .get("tabbedRenderer") or {})
             .get("watchNextTabbedResultsRenderer") or {})
            .get("tabs") or [])
    for tab in tabs if isinstance(tabs, list) else []:
        content = ((tab.get("tabRenderer") or {}).get("content") or {}) \
            if isinstance(tab, dict) else {}
        queue = content.get("musicQueueRenderer") or {}
        if not isinstance(queue, dict) or not queue:
            continue
        chips = (((queue.get("subHeaderChipCloud") or {})
                  .get("chipCloudRenderer") or {}).get("chips") or [])
        parsed = []
        for entry in chips if isinstance(chips, list) else []:
            chip = (entry or {}).get("chipCloudChipRenderer") or {}
            if not isinstance(chip, dict):
                continue
            endpoint = ((((chip.get("navigationEndpoint") or {})
                          .get("queueUpdateCommand") or {})
                         .get("fetchContentsCommand") or {})
                        .get("watchEndpoint") or {})
            playlist_id = str(endpoint.get("playlistId") or "")
            if not _PLAYLIST_ID_RE.match(playlist_id):
                continue
            label = _runs_text(chip.get("text")) \
                or str(chip.get("uniqueId") or "")
            key = _chip_label_key(label)
            params = str(endpoint.get("params") or "")
            parsed.append({
                "label": label,
                "labelKey": key,
                "kind": ("familiar" if key in _FAMILIAR_CHIP_LABELS
                         else "all" if key in _ALL_CHIP_LABELS
                         else "other"),
                "isSelected": chip.get("isSelected") is True,
                "playlistId": playlist_id,
                "params": params if _WATCH_PARAMS_RE.match(params)
                          else "",
            })
        return parsed
    return []


def _queue_header_kind(data, chips):
    """familiar/all/other from the queue header, else selected chip.

    The panel header/title text is server data like the chip
    labels; classifying it (never logging it) separates a page
    the server itself heads as the familiar queue from the All
    discovery page wearing a Familiar chip row. Falls back to the
    selected chip kind, then "other".
    """
    texts = []
    contents = data.get("contents") if isinstance(data, dict) else None
    tabs = (((((contents if isinstance(contents, dict) else {})
               .get("singleColumnMusicWatchNextResultsRenderer") or {})
              .get("tabbedRenderer") or {})
             .get("watchNextTabbedResultsRenderer") or {})
            .get("tabs") or [])
    for tab in tabs if isinstance(tabs, list) else []:
        content = ((tab.get("tabRenderer") or {}).get("content") or {}) \
            if isinstance(tab, dict) else {}
        queue = content.get("musicQueueRenderer") or {}
        if not isinstance(queue, dict) or not queue:
            continue
        panel = ((queue.get("content") or {})
                 .get("playlistPanelRenderer") or {})
        for holder in (queue, panel if isinstance(panel, dict) else {}):
            for key in ("header", "title", "subHeader"):
                node = holder.get(key)
                if isinstance(node, dict):
                    for sub in _walk(node):
                        for text_key in ("title", "text", "simpleText"):
                            value = sub.get(text_key)
                            if isinstance(value, (dict, str)):
                                texts.append(_runs_text(value)
                                             if isinstance(value, dict)
                                             else value)
        break
    for text in texts:
        key = _chip_label_key(text)
        if key in _FAMILIAR_CHIP_LABELS:
            return "familiar"
        if key in _ALL_CHIP_LABELS:
            return "all"
    selected = next((c for c in chips if c.get("isSelected")), None)
    if selected and selected.get("kind") in ("familiar", "all"):
        return selected["kind"]
    return "other"


def _validate_queue_context(context):
    """Whitelisted click context; anything else is dropped."""
    if not isinstance(context, dict):
        return {"originKind": "unknown", "musicVideoType": ""}
    origin = str(context.get("originKind") or "unknown")
    video_type = str(context.get("musicVideoType") or "")
    if video_type not in ("MUSIC_VIDEO_TYPE_ATV",
                          "MUSIC_VIDEO_TYPE_OMV",
                          "MUSIC_VIDEO_TYPE_UGC",
                          "MUSIC_VIDEO_TYPE_OFFICIAL_SOURCE_MUSIC"):
        video_type = ""
    validated = {
        "originKind": origin if origin in _QUEUE_CONTEXT_ORIGINS
                      else "unknown",
        "musicVideoType": video_type,
    }
    playlist_id = str(context.get("playlistId") or "")
    if _PLAYLIST_ID_RE.match(playlist_id):
        validated["playlistId"] = playlist_id
    params = str(context.get("params") or "")
    if _WATCH_PARAMS_RE.match(params):
        validated["params"] = params
    index = context.get("index")
    if isinstance(index, int) and 0 <= index <= 100000:
        validated["index"] = index
    counterpart = str(context.get("counterpartVideoId") or "")
    if _VIDEO_ID_RE.match(counterpart):
        validated["counterpartVideoId"] = counterpart
    # Davi 2026-12-23: recommendation source choice. Default is
    # YouTube Music; "youtube" asks normal YouTube's next instead.
    if context.get("recommendationSource") == "youtube":
        validated["recommendationSource"] = "youtube"
    return validated


def _radio_request_spec(seed, context):
    """(playlistId, params, index, paramsKind) as the site enters.

    Outside a playlist, clicking a song on the site opens its
    automix queue: RDAMVM<seed> when the click carried no playlist
    of its own (search song), or the click's own playlist/params
    when it did (Home shelf, album, artist mix). Playlist origin
    never reaches here: a playlist queue is only the playlist.
    """
    origin_playlist = str(context.get("playlistId") or "")
    if origin_playlist and not origin_playlist.startswith("RDAMVM"):
        return {"playlistId": origin_playlist,
                "params": str(context.get("params") or ""),
                "index": context.get("index"),
                "paramsKind": "origin-watch"}
    video_type = str(context.get("musicVideoType") or "")
    kind = ("atv-watch" if video_type.endswith("_ATV")
            else "omv-watch" if video_type.endswith("_OMV")
            else "unknown-watch")
    return {"playlistId": "RDAMVM" + seed,
            "params": str(context.get("params") or "")
                      if origin_playlist else "",
            "index": None, "paramsKind": kind}


def _radio_page(seed, continuation, auth_mode, spec, video_type):
    # The watch queue YouTube Music shows when a song is pressed.
    # The seed's REAL musicVideoType is declared: stamping an OMV
    # seed as ATV made the answer a generic discovery radio while
    # the log claimed an ATV watch. Unknown type omits the field
    # instead of fabricating one. hasPersistentPlaylistPanel is
    # what makes this the song queue panel at all.
    config = {"hasPersistentPlaylistPanel": True}
    if video_type:
        config["musicVideoType"] = video_type
    body = {
        "videoId": seed, "playlistId": spec["playlistId"],
        "isAudioOnly": True,
        "enablePersistentPlaylistPanel": True,
        "tunerSettingValue": "AUTOMIX_SETTING_NORMAL",
        "watchEndpointMusicSupportedConfigs": {
            "watchEndpointMusicConfig": config}}
    if spec.get("params"):
        body["params"] = spec["params"]
    if isinstance(spec.get("index"), int):
        body["index"] = spec["index"]
    query = ""
    if continuation:
        # Continuation resends the same watch body; the token rides
        # as ctoken/continuation query params, never in diagnostics.
        import urllib.parse as _parse
        quoted = _parse.quote(str(continuation), safe="")
        query = f"&ctoken={quoted}&continuation={quoted}"
    data, meta = _post_with_metadata(
        "music.youtube.com", "next", "WEB_REMIX", body, timeout=15,
        account_required=(auth_mode == "web"), auth_mode=auth_mode,
        query=query)
    if auth_mode == "web" and (not meta.get("authenticated")
                               or meta.get("authProof") != "sapisid"):
        # The session exists in storage but no SAPISID proof rode
        # along, so this page is NOT the account queue. Say so
        # instead of labelling anonymous results as the account's.
        error = InnerTubeError(
            "Web session sent no SAPISID proof to Music",
            "WEB_SESSION_NO_COOKIES", http_status=401)
        error.meta = meta
        raise error
    tracks, stats = _radio_tracks_with_stats(data, seed)
    meta.update(stats)
    chips = _tuner_chips(data)
    familiar = next((c for c in chips if c["kind"] == "familiar"),
                    None)
    selected = next((c for c in chips if c["isSelected"]), None)
    meta.update({
        "chips": chips,
        # Familiar chip params presence/length only, never the
        # value: empty params means the chip cannot be applied
        # and the All page must not be stamped Familiar.
        "chipParamsPresent": bool(familiar and familiar["params"]),
        "chipParamsLen": len(familiar["params"]) if familiar else 0,
        "headerKind": _queue_header_kind(data, chips),
        "chipCount": len(chips),
        # Generic server chip labels only: they identify the exact
        # localized Familiar wording in the log, never user data.
        "chipLabels": [c["label"][:40] for c in chips[:16]],
        "familiarPresent": familiar is not None,
        "familiarSelected": bool(familiar and familiar["isSelected"]),
        "selectedChipKind": selected["kind"] if selected else "",
    })
    token, kind = _radio_continuation(data)
    meta.update({
        "endpoint": "next", "seedIdHash": _fnv_id_hash(seed),
        "playlistKind": ("RDAMVM" if spec["playlistId"].startswith(
            "RDAMVM") else "RDAT" if spec["playlistId"].startswith(
            "RDAT") else "origin"),
        "paramsKind": (spec["paramsKind"] + "+continuation"
                       if continuation else spec["paramsKind"]),
        "tunerSettingValue": "AUTOMIX_SETTING_NORMAL",
        "isAudioOnly": True,
        "continuationPresent": bool(token),
        "continuationKind": kind})
    return tracks, token, meta


def _account_proof(meta):
    """Gate: is this first page provably the account's queue?

    Sending SAPISID is not proof the server recognized the
    account: a generic discovery radio answers HTTP 200 too, and
    labelling it web-account is how a queue of mostly never-heard
    artists wore the account's name. Proof needs the queue panel
    itself, the seed selected in it, Familiar selected or account
    markers on the rows, and a typed majority matching the song
    queue (ATV, or OMV only when the seed honestly is the clip).
    """
    if meta.get("authProof") != "sapisid":
        return False
    if meta.get("panelSource") != "queue-tab":
        # walk mixes Related/shelves: never the account queue.
        return False
    if not meta.get("seedSelected"):
        return False
    if meta.get("familiarApplyFailed"):
        return False
    if meta.get("familiarPresent") and not meta.get("familiarSelected"):
        # The server offered Familiar but this page is the All
        # discovery mix: markers alone must not stamp it as the
        # account's familiar queue (0.5.3: proven + Conhecidas
        # chip, yet mostly never-heard artists).
        return False
    markers = (int(meta.get("likeStatusCount") or 0)
               + int(meta.get("feedbackTokenCount") or 0)
               + int(meta.get("inLibraryCount") or 0))
    if not meta.get("familiarSelected") and markers <= 0:
        return False
    atv = int(meta.get("atvCount") or 0)
    omv = int(meta.get("omvCount") or 0)
    unknown = int(meta.get("unknownTypeCount") or 0)
    typed = atv + omv + unknown
    if typed <= 0:
        return False
    if meta.get("seedVideoType") == "MUSIC_VIDEO_TYPE_OMV" \
            and not meta.get("counterpartSeed"):
        return omv >= atv and omv * 2 >= typed
    return atv >= omv and atv * 2 >= typed


def _radio_first_page(seed, auth_mode, context):
    """First queue page, entered like the site, Familiar applied.

    Returns (tracks, continuation, meta, effective_seed, spec).
    With a web session, a Familiar chip that is present but not
    selected is applied by re-issuing next with the chip's own
    tuned playlistId+params, exactly what clicking it does; the
    tuned response carries no chip row, so selection is by
    construction and the gate judges that page. An OMV seed with
    a known ATV counterpart (from the click context or the first
    panel's counterpart) reseeds on the audio id declared ATV, so
    seed, id and type coincide instead of stamping the clip ATV.
    """
    video_type = str(context.get("musicVideoType") or "")
    counterpart = str(context.get("counterpartVideoId") or "")
    effective_seed = seed
    if video_type.endswith("_OMV") and counterpart \
            and counterpart != seed:
        effective_seed = counterpart
        video_type = "MUSIC_VIDEO_TYPE_ATV"
        context = {**context, "musicVideoType": video_type,
                   "playlistId": "", "params": ""}
    spec = _radio_request_spec(effective_seed, context)
    tracks, token, meta = _radio_page(
        effective_seed, "", auth_mode, spec, video_type)
    meta["seedVideoType"] = video_type
    meta["counterpartSeed"] = effective_seed != seed
    meta["originKind"] = context.get("originKind") or "unknown"
    if video_type.endswith("_OMV") and effective_seed == seed:
        panel_counterpart = str(meta.get("seedCounterpartId") or "")
        if _VIDEO_ID_RE.match(panel_counterpart) \
                and panel_counterpart != seed:
            effective_seed = panel_counterpart
            video_type = "MUSIC_VIDEO_TYPE_ATV"
            spec = _radio_request_spec(
                effective_seed,
                {**context, "musicVideoType": video_type,
                 "playlistId": "", "params": ""})
            tracks, token, meta = _radio_page(
                effective_seed, "", auth_mode, spec, video_type)
            meta["seedVideoType"] = video_type
            meta["counterpartSeed"] = True
            meta["originKind"] = context.get("originKind") or "unknown"
    meta.setdefault("overlapAllFamiliar", -1)
    if auth_mode == "web" and meta.get("familiarPresent") \
            and not meta.get("familiarSelected"):
        chip = next((c for c in meta.get("chips") or []
                     if c["kind"] == "familiar"), None)
        if chip and not chip.get("params"):
            # Empty chip params: the tuned request cannot be
            # issued as the site issues it. Label the failure and
            # let the proof gate fail -- never force
            # familiarSelected on the All page.
            meta["familiarApplyFailed"] = True
        elif chip:
            tuned_spec = {"playlistId": chip["playlistId"],
                          "params": chip["params"], "index": None,
                          "paramsKind": "familiar-watch"}
            try:
                tuned_tracks, tuned_token, tuned_meta = _radio_page(
                    effective_seed, "", auth_mode, tuned_spec,
                    video_type)
            except InnerTubeError:
                tuned_tracks = []
                tuned_meta = None
            if tuned_tracks and tuned_meta is not None:
                # The tuned page has no chip row; Familiar is
                # selected by construction, present from page one.
                tuned_meta["familiarPresent"] = True
                tuned_meta["familiarSelected"] = True
                tuned_meta["selectedChipKind"] = "familiar"
                tuned_meta["chipCount"] = meta.get("chipCount", 0)
                tuned_meta["chipLabels"] = meta.get("chipLabels", [])
                tuned_meta["chipParamsPresent"] = meta.get(
                    "chipParamsPresent", False)
                tuned_meta["chipParamsLen"] = meta.get(
                    "chipParamsLen", 0)
                if tuned_meta.get("headerKind") in ("", "other"):
                    tuned_meta["headerKind"] = "familiar"
                # How much of the Familiar page was already on the
                # All page (count only): near-total overlap means
                # the chip changed nothing; -1 = not measured.
                all_ids = {t["videoId"] for t in tracks}
                tuned_meta["overlapAllFamiliar"] = sum(
                    1 for t in tuned_tracks
                    if t["videoId"] in all_ids)
                tuned_meta["seedVideoType"] = video_type
                tuned_meta["counterpartSeed"] = \
                    meta.get("counterpartSeed", False)
                tuned_meta["originKind"] = meta.get("originKind",
                                                    "unknown")
                return (tuned_tracks, tuned_token, tuned_meta,
                        effective_seed, tuned_spec)
            meta["familiarApplyFailed"] = True
    return tracks, token, meta, effective_seed, spec



def _youtube_next_tracks(data):
    """Normal-YouTube next recommendations, in delivered order.

    The watch page's secondary results (compactVideoRenderer /
    lockupViewModel) are YouTube's own recommendation order for
    the account when the web session rides along. This is the
    next/radio surface, never search: nothing here can land in
    search history. Music filtering stays in JS (existing radio
    hard filters), exactly as for the Music queue.
    """
    tracks, seen = [], set()
    continuation = ""
    results = (((data.get("contents") or {})
                .get("twoColumnWatchNextResults") or {})
               .get("secondaryResults") or {})
    items = ((results.get("secondaryResults") or {}).get("results")
             if isinstance(results, dict) else None)
    if not isinstance(items, list):
        # Continuation answers nest the same renderer shapes under
        # onResponseReceivedEndpoints; walk only that subtree.
        items = []
        for node in _walk(data.get("onResponseReceivedEndpoints") or []):
            for key in ("compactVideoRenderer", "lockupViewModel",
                        "continuationItemRenderer"):
                if isinstance(node.get(key), dict):
                    items.append({key: node[key]})
    for item in items:
        if not isinstance(item, dict):
            continue
        renderer = item.get("continuationItemRenderer")
        if isinstance(renderer, dict):
            endpoint = renderer.get("continuationEndpoint") or {}
            token = ((endpoint.get("continuationCommand") or {})
                     .get("token") or "")
            if token:
                continuation = str(token)
            continue
        track = None
        compact = item.get("compactVideoRenderer")
        lockup = item.get("lockupViewModel")
        if isinstance(compact, dict):
            track = _radio_track(compact)
            if track:
                track["sourceName"] = "youtube_radio"
        elif isinstance(lockup, dict) and "SHORTS" not in str(
                lockup.get("contentType") or ""):
            track = _lockup_track(lockup)
            if track:
                track.setdefault("videoType", "")
                track.setdefault("musicVideoType", "")
                track.setdefault("isLive", False)
                track.setdefault("is_live", False)
                track["sourceName"] = "youtube_radio"
                track["resultType"] = "song"
        if track and track["videoId"] not in seen:
            seen.add(track["videoId"])
            tracks.append(track)
    return tracks, continuation


def _youtube_radio_page(seed, continuation, auth_mode):
    """One normal-YouTube next page (WEB client, mix RD<seed>)."""
    if continuation:
        body = {"continuation": continuation}
    else:
        body = {"videoId": seed, "playlistId": "RD" + seed,
                "racyCheckOk": True, "contentCheckOk": True}
    data, meta = _post_with_metadata(
        "www.youtube.com", "next", "WEB", body, timeout=15,
        account_required=(auth_mode == "web"), auth_mode=auth_mode)
    if auth_mode == "web" and (not meta.get("authenticated")
                               or meta.get("authProof") != "sapisid"):
        error = InnerTubeError(
            "Web session sent no SAPISID proof to YouTube",
            "WEB_SESSION_NO_COOKIES", http_status=401)
        error.meta = meta
        raise error
    tracks, token = _youtube_next_tracks(data)
    meta.update({
        "endpoint": "next", "client": "WEB",
        "seedIdHash": _fnv_id_hash(seed),
        "playlistKind": "RD", "paramsKind": "youtube-watch",
        "continuationPresent": bool(token),
        "panelSource": "secondary-results",
        "panelItems": len(tracks),
        "counterpartCount": 0, "segmentMapCount": 0,
    })
    return tracks, token, meta


def _youtube_radio_queue(seed, limit, reset, context):
    """Next-up queue from normal YouTube (Davi's source choice).

    Same contract as radio_queue: account order preserved, honest
    label (web-youtube only with SAPISID proof, else
    youtube-radio), no local completion, no search. Counterpart
    metadata is not in this answer; the JS counterpart-only fetch
    still asks YouTube Music for it without touching the queue.
    """
    web = _auth.web_session_snapshot()
    modes = (["web"] if web["state"] in ("connected", "expired")
             else []) + ["none"]
    attempts = []
    account_state = ""
    with _RADIO_LOCK:
        for auth_mode in modes:
            key = (_auth.profile_id(), _auth.web_generation(), seed,
                   auth_mode, "youtube")
            if reset:
                _RADIO_BUFFERS.pop(key, None)
            buffer = _RADIO_BUFFERS.setdefault(key, {
                "tracks": [], "continuation": "", "exhausted": False,
                "seen": set(), "started": False, "served": 0,
                "source": "", "spec": None, "effectiveSeed": seed,
                "videoType": ""})
            diag = {"source": "", "client": "WEB", "endpoint": "next",
                    "state": "error", "httpStatus": 0, "received": 0,
                    "kept": 0, "code": "", "authProof": "",
                    "panelItems": 0, "counterpartCount": 0,
                    "segmentMapCount": 0, "seedIdHash": _fnv_id_hash(seed),
                    "playlistKind": "RD", "paramsKind": "youtube-watch",
                    "pages": 0, "continuationPresent": False,
                    "panelSource": "secondary-results",
                    "originKind": context.get("originKind") or "unknown",
                    "proofState": ""}
            try:
                while len(buffer["tracks"]) < limit \
                        and not buffer["exhausted"]:
                    if buffer["started"] and not buffer["continuation"]:
                        buffer["exhausted"] = True
                        break
                    tracks, continuation, meta = _youtube_radio_page(
                        seed, buffer["continuation"], auth_mode)
                    if not buffer["started"]:
                        proven = auth_mode == "web" and \
                            meta.get("authProof") == "sapisid"
                        buffer["source"] = ("web-youtube" if proven
                                            else "youtube-radio")
                        diag["proofState"] = ("proven" if proven
                                              else "anonymous")
                    buffer["started"] = True
                    diag["source"] = buffer["source"]
                    diag["httpStatus"] = meta.get("httpStatus", 0)
                    diag["authProof"] = meta.get("authProof", "")
                    diag["pages"] += 1
                    diag["panelItems"] += int(meta.get("panelItems") or 0)
                    diag["continuationPresent"] = bool(
                        meta.get("continuationPresent"))
                    diag["received"] += len(tracks)
                    for track in tracks:
                        if track["videoId"] not in buffer["seen"]:
                            buffer["seen"].add(track["videoId"])
                            buffer["tracks"].append(track)
                    if not continuation or \
                            continuation == buffer["continuation"]:
                        buffer["exhausted"] = True
                    buffer["continuation"] = continuation
                    if not tracks:
                        buffer["exhausted"] = True
            except InnerTubeError as exc:
                diag.update(
                    httpStatus=exc.http_status, code=exc.code,
                    authProof=(getattr(exc, "meta", None) or {}).get(
                        "authProof", ""),
                    source=buffer["source"] or (
                        "web-youtube" if auth_mode == "web"
                        else "youtube-radio"),
                    state="expired" if exc.http_status == 401 else "error")
                attempts.append(diag)
                if auth_mode == "web":
                    account_state = diag["state"]
                    if exc.http_status == 401:
                        _auth.mark_web_session_expired()
                    else:
                        _auth.mark_web_session_error(
                            exc.code or "WEB_SESSION_ERROR")
                    continue
                break
            source = buffer["source"] or "youtube-radio"
            diag["source"] = source
            page = buffer["tracks"][:limit]
            buffer["tracks"] = buffer["tracks"][limit:]
            buffer["served"] = buffer.get("served", 0) + len(page)
            diag.update(kept=len(page), state="ok" if page else "empty")
            attempts.append(diag)
            if auth_mode == "web":
                account_state = diag["state"]
            if page:
                return {"success": True, "tracks": page,
                        "count": len(page),
                        "diagnostics": {
                            "source": source,
                            "state": "fallback" if account_state
                                and source == "youtube-radio" else "ok",
                            "accountState": account_state,
                            "exhausted": bool(buffer["exhausted"]
                                              and not buffer["tracks"]),
                            "attempts": attempts}}
            if auth_mode == "web" and buffer.get("served", 0) > 0:
                return {"success": True, "tracks": [], "count": 0,
                        "diagnostics": {"source": source,
                                        "state": "empty",
                                        "accountState": account_state
                                            or "empty",
                                        "exhausted": True,
                                        "attempts": attempts}}
    return {"success": True, "tracks": [], "count": 0,
            "diagnostics": {"source": "none",
                            "state": "fallback" if account_state
                                else "empty",
                            "accountState": account_state,
                            "exhausted": True, "attempts": attempts}}


def radio_queue(video_id, limit=30, reset=False, context=None):
    seed = video_id_from_url(str(video_id or ""))
    limit = max(1, min(int(limit or 30), 50))
    if not seed:
        return {"success": False, "code": "INVALID_VIDEO", "tracks": [], "count": 0,
                "diagnostics": {"source": "none", "state": "error"}}
    context = _validate_queue_context(context)
    if context.get("originKind") == "playlist":
        # Playlist exception: the queue is only the playlist; the
        # automix never replaces or extends it from here.
        return {"success": True, "tracks": [], "count": 0,
                "diagnostics": {"source": "playlist-context",
                                "state": "empty", "accountState": "",
                                "exhausted": True, "attempts": []}}
    if context.get("recommendationSource") == "youtube":
        return _youtube_radio_queue(seed, limit, reset, context)
    web = _auth.web_session_snapshot()
    modes = (["web"] if web["state"] in ("connected", "expired") else []) + ["none"]
    attempts = []
    account_state = ""
    context_key = _fnv_id_hash(json.dumps(context, sort_keys=True))
    with _RADIO_LOCK:
        for auth_mode in modes:
            key = (_auth.profile_id(), _auth.web_generation(), seed,
                   auth_mode, context_key)
            if reset:
                _RADIO_BUFFERS.pop(key, None)
            buffer = _RADIO_BUFFERS.setdefault(key, {
                "tracks": [], "continuation": "", "exhausted": False,
                "seen": set(), "started": False, "served": 0,
                "source": "", "spec": None, "effectiveSeed": seed,
                "videoType": str(context.get("musicVideoType") or "")})
            diag = {"source": "", "client": "WEB_REMIX",
                    "endpoint": "next", "state": "error",
                    "httpStatus": 0, "received": 0, "kept": 0, "code": "",
                    "authProof": "", "panelItems": 0,
                    "counterpartDiscarded": 0, "counterpartCount": 0,
                    "segmentMapCount": 0,
                    "outsidePanelDiscarded": 0,
                    "seedIdHash": _fnv_id_hash(seed),
                    "playlistKind": "", "paramsKind": "",
                    "tunerSettingValue": "AUTOMIX_SETTING_NORMAL",
                    "isAudioOnly": True, "pages": 0,
                    "continuationPresent": False,
                    "continuationKind": "", "panelSource": "",
                    "panelSourceFirst": "",
                    "seedPosition": -1, "seedSelected": False,
                    "selectedCount": 0, "atvCount": 0, "omvCount": 0,
                    "unknownTypeCount": 0, "likeStatusCount": 0,
                    "feedbackTokenCount": 0, "inLibraryCount": 0,
                    "chipCount": 0, "familiarPresent": False,
                    "familiarSelected": False, "selectedChipKind": "",
                    "familiarApplyFailed": False,
                    "chipParamsPresent": False, "chipParamsLen": 0,
                    "headerKind": "", "overlapAllFamiliar": -1,
                    "wrapperCount": 0, "pagesDetail": [],
                    "continuationGate": "",
                    "originKind": context.get("originKind") or "unknown",
                    "seedVideoType": str(
                        context.get("musicVideoType") or ""),
                    "counterpartSeed": False, "proofState": ""}
            try:
                while len(buffer["tracks"]) < limit and not buffer["exhausted"]:
                    if buffer["started"] and not buffer["continuation"]:
                        buffer["exhausted"] = True; break
                    is_continuation = bool(buffer["started"])
                    if not buffer["started"]:
                        tracks, continuation, meta, effective, spec = \
                            _radio_first_page(seed, auth_mode, context)
                        buffer["effectiveSeed"] = effective
                        buffer["spec"] = spec
                        buffer["videoType"] = str(
                            meta.get("seedVideoType") or "")
                        # The label is decided by proof on the
                        # first page, never by intent to auth.
                        if auth_mode == "web":
                            proven = _account_proof(meta)
                            buffer["source"] = ("web-account" if proven
                                                else "web-unproven")
                            diag["proofState"] = ("proven" if proven
                                                  else "unproven")
                        else:
                            buffer["source"] = "anonymous-radio"
                            diag["proofState"] = "anonymous"
                        diag["panelSourceFirst"] = str(
                            meta.get("panelSource") or "")
                        diag["chipCount"] = int(
                            meta.get("chipCount") or 0)
                        diag["chipLabels"] = [
                            str(label)[:40] for label in
                            (meta.get("chipLabels") or [])[:16]]
                        diag["familiarPresent"] = bool(
                            meta.get("familiarPresent"))
                        diag["familiarSelected"] = bool(
                            meta.get("familiarSelected"))
                        diag["selectedChipKind"] = str(
                            meta.get("selectedChipKind") or "")
                        diag["familiarApplyFailed"] = bool(
                            meta.get("familiarApplyFailed"))
                        diag["chipParamsPresent"] = bool(
                            meta.get("chipParamsPresent"))
                        diag["chipParamsLen"] = int(
                            meta.get("chipParamsLen") or 0)
                        diag["headerKind"] = str(
                            meta.get("headerKind") or "")
                        overlap = meta.get("overlapAllFamiliar", -1)
                        diag["overlapAllFamiliar"] = (
                            int(overlap) if isinstance(overlap, int)
                            else -1)
                        diag["seedVideoType"] = str(
                            meta.get("seedVideoType") or "")
                        diag["counterpartSeed"] = bool(
                            meta.get("counterpartSeed"))
                        diag["seedPosition"] = int(
                            meta.get("seedPosition", -1))
                        diag["seedSelected"] = bool(
                            meta.get("seedSelected"))
                        for field in ("panelItems", "wrapperCount",
                                      "counterpartDiscarded",
                                      "outsidePanelDiscarded",
                                      "selectedCount", "atvCount",
                                      "omvCount", "unknownTypeCount",
                                      "likeStatusCount",
                                      "feedbackTokenCount",
                                      "inLibraryCount"):
                            diag[field] = int(meta.get(field) or 0)
                    else:
                        tracks, continuation, meta = _radio_page(
                            buffer["effectiveSeed"],
                            buffer["continuation"], auth_mode,
                            buffer["spec"], buffer["videoType"])
                    buffer["started"] = True
                    diag["source"] = buffer["source"]
                    diag["httpStatus"] = meta.get("httpStatus", 0)
                    diag["authProof"] = meta.get("authProof", "")
                    diag["pages"] += 1
                    for field in ("paramsKind", "continuationKind",
                                  "panelSource", "playlistKind"):
                        if meta.get(field):
                            diag[field] = meta[field]
                    diag["continuationPresent"] = bool(
                        meta.get("continuationPresent"))
                    # Counterpart proof per auth mode: counts only,
                    # so a manual test can show whether the pair
                    # arrived with the web session, anonymously, or
                    # not at all. Never ids or titles.
                    diag["counterpartCount"] += int(
                        meta.get("counterpartCount") or 0)
                    diag["segmentMapCount"] += int(
                        meta.get("segmentMapCount") or 0)
                    # Continuation gate (web-account only): a
                    # continuation page must come from the queue
                    # panel itself (continuation/queue-tab), with
                    # an ATV majority AND account markers of its
                    # own. Panel+ATV alone proved nothing: Davi's
                    # 0.6.0 log had the Familiar page (~25, markers
                    # 0) forced to 50 by two gate=ok continuations
                    # and the next songs were same-style artists he
                    # does not listen to -- the continuation of a
                    # tuned page is generic radio extension, not
                    # the Familiar queue. Without markers the page
                    # is unproven: end the queue WITHOUT splicing
                    # it. The short Familiar page then serves
                    # exhausted and labelled, and the JS extension
                    # reseeds the account queue from the track
                    # playing instead of discovery filling in.
                    gate = ""
                    page_markers = (
                        int(meta.get("likeStatusCount") or 0)
                        + int(meta.get("feedbackTokenCount") or 0)
                        + int(meta.get("inLibraryCount") or 0))
                    if is_continuation and \
                            buffer["source"] == "web-account":
                        atv = int(meta.get("atvCount") or 0)
                        omv = int(meta.get("omvCount") or 0)
                        typed = atv + omv + int(
                            meta.get("unknownTypeCount") or 0)
                        if meta.get("panelSource") not in (
                                "continuation", "queue-tab"):
                            gate = "rejected-" + str(
                                meta.get("panelSource") or "none")
                        elif typed <= 0 or atv < omv or atv * 2 < typed:
                            gate = "rejected-type"
                        elif page_markers <= 0:
                            gate = "rejected-unproven"
                        else:
                            gate = "ok"
                    if gate:
                        diag["continuationGate"] = gate
                    diag["pagesDetail"].append(
                        "p%d:%s,items=%d,recv=%d,atv=%d,omv=%d,"
                        "unk=%d,wrap=%d,cp=%d,mk=%d,cont=%s,gate=%s" % (
                            diag["pages"],
                            meta.get("panelSource") or "-",
                            int(meta.get("panelItems") or 0),
                            len(tracks),
                            int(meta.get("atvCount") or 0),
                            int(meta.get("omvCount") or 0),
                            int(meta.get("unknownTypeCount") or 0),
                            int(meta.get("wrapperCount") or 0),
                            int(meta.get("counterpartDiscarded") or 0),
                            page_markers,
                            meta.get("continuationKind") or "-",
                            gate or "-"))
                    if gate.startswith("rejected"):
                        buffer["exhausted"] = True
                        buffer["continuation"] = ""
                        break
                    diag["received"] += len(tracks)
                    for track in tracks:
                        if track["videoId"] not in buffer["seen"]:
                            buffer["seen"].add(track["videoId"]); buffer["tracks"].append(track)
                    if not continuation or continuation == buffer["continuation"]:
                        buffer["exhausted"] = True
                    buffer["continuation"] = continuation
                    if not tracks:
                        buffer["exhausted"] = True
            except InnerTubeError as exc:
                diag.update(httpStatus=exc.http_status, code=exc.code,
                            authProof=(getattr(exc, "meta", None)
                                       or {}).get("authProof", ""),
                            source=buffer["source"] or (
                                "web-unproven" if auth_mode == "web"
                                else "anonymous-radio"),
                            state="expired" if exc.http_status == 401 else "error")
                attempts.append(diag)
                if auth_mode == "web":
                    account_state = diag["state"]
                    if exc.http_status == 401:
                        _auth.mark_web_session_expired()
                    else:
                        _auth.mark_web_session_error(exc.code or "WEB_SESSION_ERROR")
                    continue
                break
            source = buffer["source"] or "anonymous-radio"
            diag["source"] = source
            page = buffer["tracks"][:limit]
            buffer["tracks"] = buffer["tracks"][limit:]
            buffer["served"] = buffer.get("served", 0) + len(page)
            diag.update(kept=len(page), state="ok" if page else "empty")
            attempts.append(diag)
            if auth_mode == "web":
                account_state = ("unproven" if source == "web-unproven"
                                 else diag["state"])
            if page:
                return {"success": True, "tracks": page, "count": len(page),
                        "diagnostics": {"source": source,
                            # A connected account that failed/emptied
                            # and fell back is labelled, never silent.
                            "state": "fallback" if account_state
                                and source == "anonymous-radio" else "ok",
                            "accountState": account_state,
                            "exhausted": bool(buffer["exhausted"] and not buffer["tracks"]),
                            "attempts": attempts}}
            if auth_mode == "web" and buffer.get("served", 0) > 0:
                # The account queue really ran out: report the
                # proven label it earned, never a stamped one.
                return {"success": True, "tracks": [], "count": 0,
                        "diagnostics": {"source": source,
                            "state": "empty",
                            "accountState": account_state or "empty",
                            "exhausted": True,
                            "attempts": attempts}}
            if auth_mode == "web" and web["state"] == "expired":
                _auth.mark_web_session_expired()
    return {"success": True, "tracks": [], "count": 0,
            "diagnostics": {"source": "none",
                            "state": "fallback" if account_state else "empty",
                            "accountState": account_state,
                            "exhausted": True,
                            "attempts": attempts}}


# -
# Watch history (opt-in): real watched progress via playbackTracking.
# The player response carries videostats URLs; reporting st/et (segment
# start/end, seconds) plus rt (real elapsed seconds) is what the official
# clients send, so YouTube history/resume reflect actual listening, not
# just that a track was opened. Nothing is sent unless the user opted in
# after login (the JS side passes enabled=True only then) and an account
# session exists. Tracking URLs stay in memory only, never logged.
# ---------------------------------------------------------------------------
import secrets as _secrets
import urllib.parse as _urlparse
import urllib.request as _urlreq

_TRACKING = {}


def _capture_tracking(video_id, data, authenticated=False):
    tracking = data.get("playbackTracking") or {}
    playback = ((tracking.get("videostatsPlaybackUrl") or {}).get("baseUrl") or "")
    watchtime = ((tracking.get("videostatsWatchtimeUrl") or {}).get("baseUrl") or "")
    if playback and watchtime:
        _TRACKING[video_id] = {
            "playback": playback, "watchtime": watchtime,
            "cpn": "".join(_secrets.choice(
                "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
                for _ in range(16)),
            "started": time.monotonic(), "last_position": 0.0,
            "last_report": time.monotonic(), "playback_sent": False,
            "authenticated": authenticated,
        }


def _tracking_get(base_url, params):
    sep = "&" if "?" in base_url else "?"
    url = base_url + sep + _urlparse.urlencode(params)
    # History is an OAuth-only surface: TVHTML5 + Bearer. The web
    # session never records history.
    headers = {"User-Agent": _CLIENTS["TVHTML5"]["user_agent"],
               "Referer": "https://www.youtube.com/tv",
               **_auth.auth_headers("https://www.youtube.com", "TVHTML5")}
    req = _urlreq.Request(url, headers=headers)
    with _urlreq.urlopen(req, timeout=10) as resp:
        resp.read(64)


def report_history(video_id, position, duration=0, state="playing"):
    """Record one real progress segment. Returns success/skipped reason."""
    if not _VIDEO_ID_RE.match(video_id or ""):
        return {"success": False, "code": "INVALID_VIDEO"}
    if not _auth.access_token():
        return {"success": True, "skipped": "signed_out"}
    session = _TRACKING.get(video_id)
    if session is None or not session.get("authenticated"):
        # Tracking captured during anonymous extraction (VISIONOS) is
        # tied to a visitor session, not to the account: sending it
        # never put the song in the user's history. Re-capture it from
        # an authenticated web player call so the segment is
        # attributed to the signed-in account; keep the anonymous
        # session only as a last resort.
        captured = False
        # Only the client matching the stored session: an OAuth token
        # is TVHTML5-only and a cookie is web-only. Trying the other
        # shape sent an anonymous player call whose tracking was then
        # marked authenticated, so history silently never recorded.
        recapture = [("www.youtube.com", "TVHTML5")]
        for host, client_name in recapture:
            try:
                data = _account_player(video_id, client_name)
            except InnerTubeError:
                continue
            if _playability_error(data):
                continue
            _capture_tracking(video_id, data, authenticated=True)
            if _TRACKING.get(video_id, {}).get("authenticated"):
                captured = True
                break
        session = _TRACKING.get(video_id)
        if session is None:
            return {"success": True, "skipped": "no_tracking"}
        if not captured and not session.get("authenticated"):
            print("[InnerTube] history tracking anonymous fallback",
                  flush=True)
    position = max(0.0, float(position or 0))
    if duration:
        position = min(position, float(duration))
    now = time.monotonic()
    elapsed = max(0.0, now - session["last_report"])
    start = min(session["last_position"], position)
    try:
        if not session["playback_sent"]:
            _tracking_get(session["playback"], {
                "cpn": session["cpn"], "ver": "2", "fs": "0", "rt": "0",
                "state": "playing", "volume": "100", "muted": "0"})
            session["playback_sent"] = True
        params = {
            "cpn": session["cpn"], "ver": "2",
            "st": f"{start:.3f}", "et": f"{position:.3f}",
            "rt": f"{max(elapsed, position - start):.3f}",
            "state": state if state in ("playing", "paused", "ended") else "playing",
            "volume": "100", "muted": "0",
        }
        if state == "ended":
            params["final"] = "1"
        _tracking_get(session["watchtime"], params)
    except Exception:
        return {"success": True, "skipped": "network"}
    session["last_position"] = position
    session["last_report"] = now
    if state == "ended":
        _TRACKING.pop(video_id, None)
    return {"success": True, "recorded": True, "position": position}



def _audience_size(text: str) -> float:
    """Magnitude of a PT/EN audience label ("84,2 mi", "5,68 mil",
    "26M", "1.2B") for ranking same-name artist candidates."""
    match = re.search(r"([\d][\d.,]*)\s*(bi|mi|mil|b|m|k)?\b",
                      str(text or "").lower())
    if not match:
        return 0.0
    raw = match.group(1)
    if not match.group(2) and re.fullmatch(r"\d{1,3}([.,]\d{3})+", raw):
        raw = re.sub(r"[.,]", "", raw)
    elif "," in raw and "." in raw:
        raw = raw.replace(".", "").replace(",", ".")
    elif "," in raw:
        raw = raw.replace(",", ".")
    try:
        value = float(raw)
    except ValueError:
        return 0.0
    factor = {"bi": 1e9, "b": 1e9, "mi": 1e6, "m": 1e6,
              "mil": 1e3, "k": 1e3}.get(match.group(2) or "", 1.0)
    return value * factor


def _artist_refs_from_columns(columns):
    """Structured artist refs ({name, browseId}) from subtitle runs:
    the run carrying a UC browse endpoint IS the artist channel, so
    identity never depends on resolving the name again later."""
    refs = []
    seen = set()
    for column in columns or []:
        renderer = (column or {}).get(
            "musicResponsiveListItemFlexColumnRenderer") or {}
        runs = ((renderer.get("text") or {}).get("runs")) or []
        for run in runs:
            if not isinstance(run, dict):
                continue
            browse = ((run.get("navigationEndpoint") or {})
                      .get("browseEndpoint") or {})
            browse_id = str(browse.get("browseId") or "")
            name = str(run.get("text") or "").strip()
            if browse_id.startswith("UC") and name and browse_id not in seen:
                seen.add(browse_id)
                refs.append({"name": name, "browseId": browse_id})
    return refs



def _merged_artists(refs, artist):
    """Refs plus any plain-text co-artist the runs did not link."""
    merged = list(refs or [])
    names = {_fold_label(entry.get("name")) for entry in merged}
    if artist and _fold_label(artist) not in names:
        merged.insert(0, {"name": artist})
    return merged


def _primary_artist_name(artist):
    """First credited artist of a composite credit ("A feat. B",
    "A & B", "A, B") -- resolution targets the primary official
    channel instead of dead-ending on the composite string."""
    text = str(artist or "").strip()
    for separator in (" feat. ", " feat ", " ft. ", " featuring ",
                      " & ", ", "):
        index = text.lower().find(separator)
        if index > 0:
            return text[:index].strip()
    return text


def _primary_artist_browse_id(refs, artist):
    """Browse id of the ref that IS this artist, or "".

    Never refs[0] blindly: the first linked run can be a featured
    artist or another channel, and opening that channel showed
    incomplete/wrong artist data (Davi 2026-12-26). With no name
    match the caller resolves the official channel by name."""
    for wanted in (_fold_label(artist),
                   _fold_label(_primary_artist_name(artist))):
        if not wanted:
            continue
        for entry in refs or []:
            if _fold_label(entry.get("name")) == wanted:
                return entry.get("browseId") or ""
    return ""

def _has_official_badge(item) -> bool:
    """Official/verified badge icon under a badge key only -- an
    iconType elsewhere in the row (menu, overlay) proves nothing."""
    stack = [item]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            for key, value in node.items():
                if "badge" in str(key).lower():
                    for sub in _walk(value):
                        if str(sub.get("iconType") or "") in (
                                "OFFICIAL_ARTIST_BADGE",
                                "CHECK_CIRCLE_THICK"):
                            return True
                elif isinstance(value, (dict, list)):
                    stack.append(value)
        elif isinstance(node, list):
            stack.extend(node)
    return False


def _artist_search_candidate(name: str):
    candidate = _artist_search_candidate_exact(name)
    if candidate:
        return candidate
    primary = _primary_artist_name(name)
    if primary and _fold_label(primary) != _fold_label(name):
        return _artist_search_candidate_exact(primary)
    return None


def _artist_search_candidate_exact(name: str):
    """Resolve an artist name to its official YouTube Music channel.

    Uses the Artists search filter (the unfiltered search omits the
    official channel for big names) and ranks same-name candidates
    by audience size, so a homonym never wins over the real artist.
    Anonymous always: resolving an artist must not write into the
    account search history."""
    wanted = _fold_label(name)
    for params in (_MUSIC_ARTISTS_PARAMS, None):
        body = {"query": name}
        if params:
            body["params"] = params
        try:
            data = _post("music.youtube.com", "search", "WEB_REMIX",
                         body, timeout=10, auth_mode="none")
        except InnerTubeError:
            continue
        exact = []
        for node in _walk(data):
            item = node.get("musicResponsiveListItemRenderer")
            if not isinstance(item, dict):
                continue
            browse = ((item.get("navigationEndpoint") or {})
                      .get("browseEndpoint") or {})
            browse_id = str(browse.get("browseId") or "")
            if not browse_id.startswith("UC"):
                continue
            texts = []
            for column in item.get("flexColumns") or []:
                renderer = (column or {}).get(
                    "musicResponsiveListItemFlexColumnRenderer") or {}
                texts.append(_runs_text(renderer.get("text")))
            if not texts or not texts[0]:
                continue
            subtitle = texts[1] if len(texts) > 1 else ""
            if not _fold_label(subtitle).startswith(("artista", "artist")):
                continue
            thumbs = (((item.get("thumbnail") or {})
                       .get("musicThumbnailRenderer") or {})
                      .get("thumbnail") or {}).get("thumbnails") or []
            # Official-artist / verified badge, when the server
            # sends one, outranks any same-name homonym.
            verified = _has_official_badge(item)
            candidate = {
                "browseId": browse_id, "name": texts[0],
                "subtitle": subtitle,
                "thumbnail": _best_thumbnail(thumbs),
                "audience": _audience_size(subtitle),
                "verified": verified,
            }
            # Exact name only: a substring match ("Stray Kids Fan",
            # a label channel, a topic clone) is the wrong channel
            # and produced incomplete data. No exact candidate
            # means not found, never a guess.
            if _fold_label(texts[0]) == wanted:
                exact.append(candidate)
        if exact:
            by_id = {}
            for candidate in exact:
                known = by_id.get(candidate["browseId"])
                if known is None:
                    by_id[candidate["browseId"]] = candidate
                else:
                    known["verified"] = known["verified"] or candidate["verified"]
                    if candidate["audience"] > known["audience"]:
                        candidate["verified"] = known["verified"]
                        by_id[candidate["browseId"]] = candidate
            return max(by_id.values(),
                       key=lambda c: (c["verified"], c["audience"]))
    return None


def artist_summary(name: str = "", browse_id: str = "") -> Dict[str, Any]:
    """Lightweight artist identity (official photo, browseId,
    audience subtitle) for Library/Search cards: one anonymous
    Artists-filter search, no full page browse."""
    name = str(name or "").strip()
    browse_id = str(browse_id or "").strip()
    candidate = _artist_search_candidate(name) if name else None
    if candidate:
        return {"success": True, "artist": {
            "browseId": candidate["browseId"], "name": candidate["name"],
            "subtitle": candidate["subtitle"],
            "thumbnail": candidate["thumbnail"],
            "avatar": candidate["thumbnail"],
        }}
    if browse_id.startswith("UC"):
        page = artist_page(name, browse_id)
        if page.get("success"):
            artist = page["artist"]
            return {"success": True, "artist": {
                "browseId": artist["browseId"], "name": artist["name"],
                "subtitle": artist.get("monthlyListeners")
                or artist.get("subscriberText") or "",
                "thumbnail": artist.get("thumbnail") or "",
                "avatar": artist.get("avatar")
                or artist.get("thumbnail") or "",
            }}
    return {"success": False, "code": "ARTIST_NOT_FOUND"}

def artist_page(name: str = "", browse_id: str = "") -> Dict[str, Any]:
    """YouTube Music artist page: hero photo, monthly listeners,
    description, subscription state and top tracks, anonymous.
    Missing fields stay empty; nothing is invented."""
    name = str(name or "").strip()
    browse_id = str(browse_id or "").strip()
    candidate = None

    def fetch(target_id):
        payload = _post("music.youtube.com", "browse", "WEB_REMIX",
                        {"browseId": target_id}, timeout=15,
                        auth_mode="none")
        found_header = {}
        for node in _walk(payload):
            for key in ("musicImmersiveHeaderRenderer",
                        "musicVisualHeaderRenderer",
                        "musicDetailHeaderRenderer"):
                value = node.get(key)
                if isinstance(value, dict) and _runs_text(value.get("title")):
                    found_header = value
                    break
            if found_header:
                break
        return payload, found_header

    if browse_id.startswith("UC"):
        # Hint first (structured refs are strong evidence and this
        # keeps one request), but validate: the header title must
        # BE the named artist. A featured/label/homonym channel
        # from an old cache fails validation and only then do we
        # resolve the official channel by name and re-browse.
        try:
            data, header = fetch(browse_id)
        except InnerTubeError:
            # Dead hint: fall back to resolving the official
            # channel by name instead of failing the page.
            candidate = _artist_search_candidate(name) if name else None
            if not candidate or candidate["browseId"] == browse_id:
                raise
            browse_id = candidate["browseId"]
            data, header = fetch(browse_id)
        header_title = _runs_text(header.get("title"))
        folded_title = _fold_label(header_title)
        folded_name = _fold_label(name)
        # Collaboration credits ("A feat. B") legitimately browse
        # to A's official channel: accept when one contains the
        # other as whole words. Anything else is the wrong channel.
        related = folded_title and folded_name and (
            folded_title == folded_name
            or folded_name.startswith(folded_title + " ")
            or folded_title.startswith(folded_name + " "))
        if name and not related:
            candidate = _artist_search_candidate(name)
            if candidate and candidate["browseId"] != browse_id:
                browse_id = candidate["browseId"]
                data, header = fetch(browse_id)
            else:
                # Known-wrong channel: never present it as the
                # artist (incomplete data Davi reported).
                return {"success": False, "code": "ARTIST_NOT_FOUND"}
    else:
        if not name:
            return {"success": False, "code": "INVALID_ARTIST"}
        candidate = _artist_search_candidate(name)
        if not candidate:
            return {"success": False, "code": "ARTIST_NOT_FOUND"}
        browse_id = candidate["browseId"]
        data, header = fetch(browse_id)
    title = _runs_text(header.get("title")) or (
        candidate or {}).get("name") or name
    monthly = _runs_text(header.get("monthlyListenerCount"))
    description = _runs_text(header.get("description"))
    # Hero/banner thumbnails must survive the shelf parsing below:
    # that loop reuses a local `thumbs` name for album/video covers,
    # which used to overwrite the header list and make the artist
    # banner vanish (or show the last shelf cover) (Davi 2026-12-26).
    def _header_thumbs(key):
        node = header.get(key)
        renderer = (node.get("musicThumbnailRenderer")
                    if isinstance(node, dict) else None)
        thumbnail = (renderer.get("thumbnail")
                     if isinstance(renderer, dict) else None)
        thumbs = (thumbnail.get("thumbnails")
                  if isinstance(thumbnail, dict) else None)
        return thumbs if isinstance(thumbs, list) else []

    def _thumb_dim(value):
        # Server dims are normally ints, but a malformed payload
        # (string, list, null, bool) must not crash the artist
        # page: unparseable means unknown (0), numeric strings
        # still count.
        if isinstance(value, bool):
            return 0
        try:
            return max(0, int(float(value)))
        except (TypeError, ValueError, OverflowError):
            return 0

    def _thumb_aspect(thumb):
        width = _thumb_dim(thumb.get("width"))
        height = _thumb_dim(thumb.get("height"))
        return width / height if width > 0 and height > 0 else 0

    # A wide banner photo beats a square foreground avatar even
    # when the avatar rendition is larger: cover-cropping a square
    # into the wide hero is the incomplete banner Davi reported
    # (2026-12-27). Some header shapes carry the wide photo under
    # a background/banner key, or only nested in the header, so
    # look there before settling for the square.
    hero_thumbs = []
    for key in ("thumbnail", "backgroundThumbnail",
                "bannerThumbnail", "foregroundThumbnail"):
        hero_thumbs.extend(
            t for t in _header_thumbs(key)
            if isinstance(t, dict) and t.get("url"))
    if not any(_thumb_aspect(t) > 1.3 for t in hero_thumbs):
        for node in _walk(header):
            renderer = node.get("musicThumbnailRenderer")
            if not isinstance(renderer, dict):
                continue
            thumbnail = renderer.get("thumbnail")
            nested = (thumbnail.get("thumbnails")
                      if isinstance(thumbnail, dict) else None)
            if not isinstance(nested, list):
                continue
            hero_thumbs.extend(
                t for t in nested
                if isinstance(t, dict) and t.get("url")
                and _thumb_aspect(t) > 1.3)
    wide_thumbs = [t for t in hero_thumbs if _thumb_aspect(t) > 1.3]
    hero_thumb = max(
        wide_thumbs or hero_thumbs,
        key=lambda t: (_thumb_dim(t.get("width")),
                       _thumb_dim(t.get("width"))
                       * _thumb_dim(t.get("height"))),
        default={})
    subscribed = None
    for node in _walk(header):
        button = node.get("subscribeButtonRenderer")
        if isinstance(button, dict) and "subscribed" in button:
            subscribed = button.get("subscribed") is True
            break
    tracks, seen = [], set()
    for node in _walk(data):
        item = node.get("musicResponsiveListItemRenderer")
        if not isinstance(item, dict):
            continue
        track = _playlist_track(item, music=True)
        if not track or track["videoId"] in seen:
            continue
        # Principais faixas is an audio list (Davi 2026-12-31):
        # proven studio ATV only. OMV/UGC items from any shelf
        # the walk crosses belong to the Vídeos row, never mixed
        # into the song queue as a second copy of the song.
        if track.get("musicVideoType") != "MUSIC_VIDEO_TYPE_ATV":
            continue
        if not track.get("artist"):
            track["artist"] = title
            track["artists"] = [{"name": title, "browseId": browse_id}]
        if not track.get("artistBrowseId"):
            track["artistBrowseId"] = browse_id
        for entry in track.get("artists") or []:
            if isinstance(entry, dict) and not entry.get("browseId") \
                    and _fold_label(entry.get("name")) == _fold_label(title):
                entry["browseId"] = browse_id
        # Top-tracks columns: title, artist, plays, album.
        texts = []
        for column in item.get("flexColumns") or []:
            renderer = (column or {}).get(
                "musicResponsiveListItemFlexColumnRenderer") or {}
            texts.append(_runs_text(renderer.get("text")))
        if len(texts) > 2 and texts[2]:
            track["plays"] = texts[2]
        if len(texts) > 3 and texts[3]:
            track["album"] = {"name": texts[3]}
        seen.add(track["videoId"])
        tracks.append(track)
        if len(tracks) >= 30:
            break
    if not description:
        for node in _walk(data):
            shelf = node.get("musicDescriptionShelfRenderer")
            if isinstance(shelf, dict):
                description = _runs_text(shelf.get("description"))
                if description:
                    break
    albums, videos, live = [], [], []
    for node in _walk(data):
        shelf = node.get("musicCarouselShelfRenderer")
        if not isinstance(shelf, dict):
            continue
        shelf_title = _runs_text(
            ((shelf.get("header") or {})
             .get("musicCarouselShelfBasicHeaderRenderer") or {})
            .get("title"))
        folded = _fold_label(shelf_title)
        if folded not in ("albuns", "albums", "singles e eps", "singles",
                          "videos", "apresentacoes ao vivo",
                          "live performances"):
            continue
        for content in shelf.get("contents") or []:
            item = (content or {}).get("musicTwoRowItemRenderer") or {}
            endpoint = item.get("navigationEndpoint") or {}
            browse = endpoint.get("browseEndpoint") or {}
            album_id = str(browse.get("browseId") or "")
            album_title = _runs_text(item.get("title"))
            if not album_title:
                continue
            if folded in ("videos", "apresentacoes ao vivo",
                          "live performances"):
                watch = endpoint.get("watchEndpoint") or {}
                video_id = str(watch.get("videoId") or "")
                if not _VIDEO_ID_RE.match(video_id):
                    continue
                thumbs = (((item.get("thumbnailRenderer") or {})
                           .get("musicThumbnailRenderer") or {})
                          .get("thumbnail") or {}).get("thumbnails") or []
                entry = {
                    "id": video_id, "videoId": video_id,
                    "title": album_title,
                    "subtitle": _runs_text(item.get("subtitle")),
                    "thumbnail": _best_thumbnail(thumbs),
                    "uri": f"https://www.youtube.com/watch?v={video_id}",
                    "videoType": _endpoint_music_video_type(watch),
                    "musicVideoType": _endpoint_music_video_type(watch),
                }
                (live if folded != "videos" else videos).append(entry)
                continue
            if not album_id:
                continue
            thumbs = (((item.get("thumbnailRenderer") or {})
                       .get("musicThumbnailRenderer") or {})
                      .get("thumbnail") or {}).get("thumbnails") or []
            albums.append({
                "id": album_id, "title": album_title,
                "subtitle": _runs_text(item.get("subtitle")),
                "thumbnail": _best_thumbnail(thumbs),
                "shelf": shelf_title,
            })
    return {
        "success": True,
        "artist": {
            "browseId": browse_id, "name": title,
            "monthlyListeners": monthly,
            "subscriberText": (candidate or {}).get("subtitle") or "",
            "description": description,
            # Hero photo: widest wide thumbnail the header offers,
            # with its real aspect so the UI can size the banner
            # to the complete image instead of cropping it.
            "thumbnail": (hero_thumb.get("url")
                          or (candidate or {}).get("thumbnail") or ""),
            "thumbnailWidth": _thumb_dim(hero_thumb.get("width")),
            "thumbnailHeight": _thumb_dim(hero_thumb.get("height")),
            "thumbnailAspect": round(_thumb_aspect(hero_thumb), 4),
            "avatar": (candidate or {}).get("thumbnail") or "",
            "subscribed": subscribed,
        },
        "tracks": tracks, "count": len(tracks),
        "albums": albums, "videos": videos, "live": live,
    }


def artist_subscribe(browse_id: str, subscribe: bool = True) -> Dict[str, Any]:
    """Subscribe/unsubscribe through the profile web session.
    Without a session this fails honestly; the UI never fakes it."""
    browse_id = str(browse_id or "").strip()
    if not browse_id.startswith("UC"):
        return {"success": False, "code": "INVALID_ARTIST"}
    endpoint = ("subscription/subscribe" if subscribe
                else "subscription/unsubscribe")
    _post("music.youtube.com", endpoint, "WEB_REMIX",
          {"channelIds": [browse_id]}, timeout=15,
          account_required=True, auth_mode="web")
    return {"success": True, "subscribed": bool(subscribe)}
