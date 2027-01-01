"""Local InnerTube API used by the native bridges.

Every request returns JSON so the Kotlin bridge can keep the React Native API
small and consistent. Account sessions stay encrypted on this device only. The optional
YouTube Music web session is captured by native code and never
crosses the JS bridge; native-only actions live in native_request.
"""

import json
import sys
import time
from typing import Any, Dict

from . import download as download_api
from . import innertube as innertube_api
from . import search as search_api
from . import stream as stream_api
from . import cache as cache_api

VERSION = "1.1.0"


def get_version() -> str:
    return VERSION


def romanize_json(payload_json):
    from .romanization import romanize_lines
    payload = json.loads(payload_json)
    return json.dumps(romanize_lines(payload.get("lines"), payload.get("language", "auto")), ensure_ascii=False)


def get_info() -> Dict[str, Any]:
    info: Dict[str, Any] = {
        "version": VERSION,
        "python_version": sys.version,
        "modules": {"search": True, "stream": True, "download": True},
        "platform": sys.platform,
    }
    info["provider"] = "innertube"
    return info


def check_dependencies() -> Dict[str, Any]:
    # Standard library only: no third-party Python packages are bundled.
    return {"innertube": {"installed": True, "version": VERSION}}


def _error_code(message: str) -> str:
    text = message.lower()
    if "invalid_query" in text:
        return "INVALID_QUERY"
    if "invalid url" in text or "unsupported url" in text:
        return "INNERTUBE_EXTRACTION_ERROR"
    # Bot/captcha before sign-in: "Sign in to confirm you're not a
    # bot" is an antibot block, not a missing account (same order as
    # innertube._playability_error and stream._error).
    if "cancel" in text:
        return "CANCELLED"
    if "captcha" in text or "bot" in text or "confirm you're not" in text \
            or "http 429" in text:
        return "INNERTUBE_PROVIDER_BLOCKED"
    if "sign in" in text or "login" in text or "authentication" in text:
        return "INNERTUBE_AUTH_REQUIRED"
    if "unavailable" in text or "private video" in text or "not available" in text:
        return "INNERTUBE_VIDEO_UNAVAILABLE"
    if "ffmpeg" in text and ("tempo limite" in text or "timeout" in text):
        return "FFMPEG_TIMEOUT"
    if "timed out" in text or "timeout" in text or "tempo limite" in text:
        return "INNERTUBE_TIMEOUT"
    if "ffmpeg" in text and ("não encontrado" in text or "not found" in text
                             or "unavailable" in text):
        return "FFMPEG_UNAVAILABLE"
    if "format" in text:
        return "INNERTUBE_FORMAT_NOT_FOUND"
    if "python" in text or "chaquopy" in text:
        return "PYTHON_ERROR"
    if "network" in text or "connection" in text or "http error" in text:
        return "NETWORK_ERROR"
    return "INNERTUBE_ERROR"


def request(action: str, payload_json: str = "{}"):  # noqa: C901
    """Execute one local operation and return a JSON-serializable response."""
    try:
        payload = json.loads(payload_json or "{}")
        if not isinstance(payload, dict):
            raise ValueError("Payload inválido")

        if action == "status":
            return {"success": True, **get_info(), "dependencies": check_dependencies()}

        if action == "import_playlist":
            from .playlists import read_playlist
            return read_playlist(str(payload.get("provider", "")), str(payload.get("id", "")).strip())

        if action == "search":
            query = str(payload.get("query", "")).strip()
            max_results = max(1, min(int(payload.get("maxResults", 15)), 50))
            if not query:
                return {"success": False, "code": "INVALID_QUERY", "error": "Informe o nome da música."}
            # "music" (audio default → YouTube Music) or "video" (regular YouTube).
            search_type = "video" if str(payload.get("type", "music")) == "video" else "music"
            # Only the user-facing Músicas search sends personalized:
            # the active profile's web session (never OAuth) may
            # authenticate that WEB_REMIX Songs request. Clips and
            # internal searches stay exactly as before.
            personalized = payload.get("personalized") is True \
                and search_type == "music"
            tracks = search_api.search_youtube(query, max_results, search_type,
                                               personalized=personalized)
            return {"success": True, "results": tracks, "tracks": tracks, "count": len(tracks),
                    "query": query, "accountSearch": search_api.last_search_info()}


        if action == "youtube_auth_set_profile":
            from . import auth
            return auth.set_profile(payload.get("profileId", "principal"))
        if action == "clip_route_status":
            # Which route this profile's clip takes (Davi
            # 2026-12-29): logged in -> the person's own account,
            # never an anonymous token; logged out -> its own
            # isolated anonymous token. No credential/token value
            # ever crosses back in this answer.
            from . import auth, innertube, po_token
            logged_in = innertube.clip_logged_in()
            return {"success": True, "loggedIn": logged_in,
                    "route": po_token.clip_route(logged_in),
                    "profileId": auth.profile_id()}
        if action == "po_token_mint_allowed":
            # Gate + limiter count before the native isolated
            # WebView generates anything. Logged in: refused here
            # too, so no caller can mint for an account profile.
            from . import auth, innertube, po_token
            try:
                allowed = po_token.mint_request_allowed(
                    auth.profile_id(), innertube.clip_logged_in())
            except Exception as exc:
                return {"success": False,
                        "code": getattr(exc, "code", "CLIP_ABUSE_BLOCKED"),
                        "error": str(exc)}
            return {"success": True, "allowed": allowed,
                    "route": "anonymous-token" if allowed else "account"}
        if action == "po_token_store":
            # The native isolated WebView minted for the ACTIVE
            # profile only; a stale profile id is refused so a
            # token can never land in another profile's slot.
            # The token value is never logged or echoed back.
            from . import auth, po_token
            if str(payload.get("profileId") or "") != auth.profile_id():
                return {"success": False, "code": "PROFILE_MISMATCH",
                        "error": "Token de outro perfil recusado."}
            stored = po_token.store_minted(
                auth.profile_id(), payload.get("videoId"),
                payload.get("token"), payload.get("visitor") or "")
            return {"success": bool(stored), "stored": bool(stored)}
        if action == "po_token_forget_profile":
            from . import po_token
            po_token.forget_profile(payload.get("profileId"))
            return {"success": True}
        if action == "youtube_auth_status":
            from . import innertube
            return innertube.account_status()
        if action == "youtube_web_session_status":
            from . import innertube
            return innertube.web_session_status(
                validate=payload.get("validate") is True)
        if action == "youtube_web_session_disconnect":
            from . import auth, innertube
            auth.clear_web_session()
            return innertube.account_status()
        if action == "youtube_oauth_logout":
            from . import auth, innertube
            auth.clear_oauth()
            return innertube.account_status()
        if action == "youtube_auth_clear_all":
            from . import auth
            return auth.clear_all()
        if action == "youtube_radio":
            from . import innertube
            return innertube.radio_queue(
                str(payload.get("videoId", "")),
                max(1, min(int(payload.get("limit", 30)), 50)),
                reset=payload.get("reset") is True,
                context=payload.get("queueContext"))
        if action == "youtube_auth_start":
            from . import auth
            return auth.oauth_start()
        if action == "youtube_auth_poll":
            from . import auth, innertube
            result = auth.oauth_poll()
            if not result.get("signedIn"):
                return result
            status = innertube.account_status()
            return {**status, **result,
                    "accountName": status.get("accountName", ""),
                    "avatarUrl": status.get("avatarUrl", "")}
        if action == "youtube_auth_logout":
            # Legacy name, OAuth-only semantics: disconnecting the
            # official account must not delete the web session.
            from . import auth, innertube
            auth.clear_oauth()
            return innertube.account_status()
        if action == "youtube_history_progress":
            from . import innertube
            if payload.get("enabled") is not True:
                return {"success": True, "skipped": "opted_out"}
            return innertube.report_history(
                str(payload.get("videoId", "")),
                payload.get("position", 0), payload.get("duration", 0),
                str(payload.get("state", "playing")))
        if action == "youtube_home":
            from . import innertube
            return innertube.home_recommendations_result(
                max(1, min(int(payload.get("limit", 30)), 50)))
        if action == "youtube_history":
            from . import innertube
            tracks = innertube.account_history(max(1, min(int(payload.get("limit", 50)), 100)))
            return {"success": True, "tracks": tracks, "count": len(tracks)}
        if action == "youtube_playlists":
            from . import innertube
            playlists = innertube.account_playlists(max(1, min(int(payload.get("limit", 100)), 200)))
            return {"success": True, "playlists": playlists, "count": len(playlists)}
        if action == "youtube_artist":
            from . import innertube
            if payload.get("summary"):
                return innertube.artist_summary(
                    str(payload.get("name", "")),
                    str(payload.get("browseId", "")))
            return innertube.artist_page(
                str(payload.get("name", "")), str(payload.get("browseId", "")))
        if action == "youtube_artist_subscribe":
            from . import innertube
            return innertube.artist_subscribe(
                str(payload.get("browseId", "")),
                payload.get("subscribe") is not False)
        if action == "youtube_playlist":
            from . import innertube
            return innertube.account_playlist(str(payload.get("id", "")))

        if action == "cache_cleanup":
            return cache_api.cleanup_cache(payload.get("files"))

        if action == "offline_delete_files":
            return download_api.delete_offline_files(payload.get("files"))

        if action == "offline_download":
            return download_api.download_offline_track(
                str(payload.get("url", "")).strip(),
                payload.get("artworkUrl"),
                payload.get("downloadDir"),
                payload.get("downloadId"),
            )

        if action == "offline_download_status":
            return download_api.offline_download_status(payload.get("downloadId"))

        if action == "offline_download_cancel":
            return download_api.offline_download_cancel(payload.get("downloadId"))

        if action == "offline_artwork":
            return download_api.download_offline_artwork(
                payload.get("filePath"), payload.get("artworkUrl"))

        if action == "offline_list_files":
            return download_api.list_offline_files(payload.get("downloadDir"))

        url = str(payload.get("url", "")).strip()
        # Extraction purpose: "prefetch" is anonymous-only in
        # Python (no account reserve; second anonymous pass); anything
        # else is a track actually playing/downloading.
        purpose = ("prefetch" if payload.get("purpose") == "prefetch"
                   else "playback")
        # Optional caller deadline (seconds, clamped): extraction
        # and preparation honour it instead of running unbounded.
        # Forwarded only when present so existing call shapes and
        # the JS contract are unchanged by default.
        deadline_kwargs = {}
        raw_deadline = payload.get("deadlineSeconds",
                                   payload.get("deadlineMs"))
        if raw_deadline is not None:
            try:
                seconds = float(raw_deadline)
                if payload.get("deadlineMs") is not None and \
                        payload.get("deadlineSeconds") is None:
                    seconds /= 1000.0
                # No minimum grant: the caller deadline is the
                # budget (JS 230 s vs its 240 s bridge timeout).
                deadline_kwargs["deadline"] = max(0.0, min(600.0, seconds))
            except (TypeError, ValueError):
                pass
        if not url:
            return {"success": False, "code": "INVALID_URL", "error": "URL do vídeo não informada."}
        expected_video_id = str(payload.get("expectedVideoId") or payload.get("videoId") or "").strip()

        if action == "info":
            return {"success": True, "info": search_api.extract_info(
                url, expected_video_id=expected_video_id)}
        if action == "audio_formats":
            formats = search_api.get_audio_formats(
                url, expected_video_id=expected_video_id)
            return {"success": True, "formats": formats, "count": len(formats)}
        if action == "video_formats":
            formats = search_api.get_video_formats(
                url, expected_video_id=expected_video_id)
            return {"success": True, "formats": formats, "count": len(formats)}
        if action == "stream_url":
            # platform='windows' + type='video' must never return
            # HLS/incompatible formats; no
            # platform keeps the existing Android behaviour.
            return stream_api.get_stream_url(
                url, payload.get("formatId"), payload.get("type", "audio"),
                platform=str(payload.get("platform", "") or "") or None,
                quality=str(payload.get("quality", "1080p")),
                alternate_client=payload.get("alternateClient") is True,
                purpose=purpose, expected_video_id=expected_video_id, **deadline_kwargs)
        if action == "audio_stream":
            return stream_api.get_audio_stream_url(url, str(payload.get("quality", "high")), alternate_client=payload.get("alternateClient") is True, purpose=purpose, expected_video_id=expected_video_id, **deadline_kwargs)
        if action == "video_stream":
            # alternateClient rotates the extraction client/format on a
            # flip retry (ANDROID_VR muxed MP4 before VISIONOS HLS),
            # exactly like audio_stream; it used to be dropped here, so
            # a rejected clip could only retry the identical source.
            # platform='windows' selects the MP4-only preparation
            # (progressive muxed or local ffmpeg remux, never HLS);
            # without it the Android path is unchanged.
            if str(payload.get("platform", "") or "") == "windows":
                return stream_api.get_windows_video_stream_url(
                    url, str(payload.get("quality", "1080p")),
                    alternate_client=payload.get("alternateClient") is True,
                    allow_remux=payload.get("allowRemux") is not False,
                    purpose=purpose, expected_video_id=expected_video_id,
                    **deadline_kwargs)
            return stream_api.get_video_stream_url(
                url, str(payload.get("quality", "1080p")),
                alternate_client=payload.get("alternateClient") is True,
                purpose=purpose, expected_video_id=expected_video_id,
                **deadline_kwargs)
        if action == "video_file":
            return stream_api.get_video_file(
                url,
                str(payload.get("quality", "720p")),
                payload.get("downloadDir"),
                platform=str(payload.get("platform", "") or "") or None,
                expected_video_id=expected_video_id, **deadline_kwargs,
            )
        if action == "audio_file":
            return stream_api.get_audio_file(
                url,
                str(payload.get("quality", "high")),
                payload.get("downloadDir"),
                expected_video_id=expected_video_id, **deadline_kwargs,
            )
        if action == "stream_info":
            return stream_api.get_stream_info(url, expected_video_id=expected_video_id)

        raise ValueError(f"Ação desconhecida: {action}")
    except KeyboardInterrupt:
        # Async cancellation must surface as CANCELLED, never as a
        # generic Python error the player retries as a failure.
        return {"success": False, "code": "CANCELLED", "cancelled": True,
                "category": "cancelled", "httpStatus": 0, "stage": "PYTHON",
                "source": "PYTHON", "exceptionClass": "KeyboardInterrupt",
                "exceptionMessage": "Operação cancelada",
                "originalError": "Operação cancelada",
                "error": "Operação cancelada", "message": "Operação cancelada",
                "extraction_attempts": []}
    except Exception as exc:
        message = str(exc) or "Erro desconhecido ao executar o provedor InnerTube."
        safe_message = stream_api._safe_message(message)
        # An InnerTubeError already carries its classified code and
        # per-client attempts; re-deriving the code from the message
        # text lost both (a bare PYTHON_ERROR/INNERTUBE_ERROR with
        # attempts=null in the log). Preserve them, with the safe
        # category label, and only classify unclassified exceptions
        # from their message.
        code = str(getattr(exc, "code", "") or "") or _error_code(safe_message)
        # Recovery errors keep their HTTP status even when it only
        # survives in the message text or the post metadata.
        http_status = stream_api._http_status_of(exc, safe_message)
        return {
            "success": False,
            "code": code,
            "cancelled": code == "CANCELLED",
            "category": innertube_api.error_category(code, exc),
            "httpStatus": http_status,
            "stage": "PYTHON",
            "source": "PYTHON",
            "exceptionClass": type(exc).__name__,
            "exceptionMessage": safe_message,
            "originalError": safe_message,
            "error": safe_message,
            "message": safe_message,
            "extraction_attempts": list(getattr(exc, "attempts", []) or []),
        }


def native_request(action: str, payload_json: str = "{}"):
    """Native-only actions carrying the captured web-session jar.

    Only the Windows C++ / Android Kotlin capture code calls this;
    the JS bridge uses request() and cannot reach these actions, so
    cookie values never cross into JavaScript.
    """
    try:
        payload = json.loads(payload_json or "{}")
        if not isinstance(payload, dict):
            raise ValueError("Payload inválido")
        from . import auth, innertube
        if action == "youtube_web_session_begin":
            return auth.begin_web_capture(payload.get("profileId", ""))
        if action == "youtube_web_session_validate":
            return innertube.validate_web_session_candidate(payload)
        if action == "youtube_web_session_commit":
            result = innertube.commit_web_session_candidate(payload)
            if result.get("success"):
                return {**innertube.account_status(), **result}
            return result
        if action == "youtube_web_session_cancel":
            return auth.cancel_web_capture()
        return {"success": False, "code": "UNKNOWN_NATIVE_ACTION",
                "error": "Ação nativa desconhecida."}
    except KeyboardInterrupt:
        return {"success": False, "code": "CANCELLED", "cancelled": True,
                "category": "cancelled", "httpStatus": 0,
                "error": "Operação cancelada",
                "exceptionClass": "KeyboardInterrupt",
                "extraction_attempts": []}
    except Exception as exc:
        code = str(getattr(exc, "code", "") or "") or "WEB_SESSION_ERROR"
        return {"success": False, "code": code,
                "cancelled": code == "CANCELLED",
                "category": innertube_api.error_category(code, exc),
                "httpStatus": stream_api._http_status_of(exc, str(exc)),
                "error": "Não foi possível concluir o login web.",
                "exceptionClass": type(exc).__name__,
                "extraction_attempts": list(
                    getattr(exc, "attempts", []) or [])}


def native_request_json(action: str, payload_json: str = "{}") -> str:
    started = time.monotonic()
    result = native_request(action, payload_json)
    elapsed_ms = int((time.monotonic() - started) * 1000)
    # Action/success/timing only: never payload, cookies or headers.
    print(f"[PYTHON] action={action} success={result.get('success')} "
          f"ms={elapsed_ms}", flush=True)
    return json.dumps(result, ensure_ascii=False)


def request_json(action: str, payload_json: str = "{}") -> str:
    """JSON transport boundary for Kotlin/React Native.

    Also prints the time spent inside Python/InnerTube, split by stage
    ([SEARCH] for search and [EXTRACT] for info/direct-URL retrieval), so
    the bottleneck (search vs extraction vs network vs player) is explicit.
    """
    started = time.monotonic()
    result = request(action, payload_json)
    elapsed_ms = int((time.monotonic() - started) * 1000)
    if action == "search":
        tag = "SEARCH"
    elif action in ("audio_stream", "video_stream", "stream_url", "info", "stream_info"):
        tag = "EXTRACT"
    else:
        tag = "PYTHON"
    print(
        f"[{tag}] action={action} success={result.get('success')} ms={elapsed_ms}",
        flush=True,
    )
    return json.dumps(result, ensure_ascii=False)


# Backwards-compatible convenience functions for local Python callers.
def search(query: str, max_results: int = 15):
    return search_api.search_youtube(query, max_results)


def extract_info(url: str, expected_video_id: str = ""):
    return search_api.extract_info(
        url, expected_video_id=expected_video_id)


def get_audio_stream(url: str, quality: str = "high"):
    return stream_api.get_audio_stream_url(url, quality)


def get_video_stream(url: str, quality: str = "720p"):
    return stream_api.get_video_stream_url(url, quality)


def download_audio(url: str, output_path: str, format_id=None):
    return download_api.start_download(url, output_path, format_id, "audio", "manual", None)


def download_video(url: str, output_path: str, format_id=None):
    return download_api.start_download(url, output_path, format_id, "video", "manual", None)


if __name__ == "__main__":
    print("LomaTunes Python Module v" + get_version())
    print(json.dumps(get_info(), ensure_ascii=False, indent=2))
