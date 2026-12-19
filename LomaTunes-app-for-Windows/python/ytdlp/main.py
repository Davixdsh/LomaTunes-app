"""Local InnerTube API used by the native bridges.

Every request returns JSON so the Kotlin bridge can keep the React Native API
small and consistent. Account cookie, when the user signs in, stays encrypted on-device.
"""

import json
import sys
import time
from typing import Any, Dict

from . import download as download_api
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
        return "YTDLP_EXTRACTION_ERROR"
    if "sign in" in text or "login" in text or "authentication" in text:
        return "YTDLP_AUTH_REQUIRED"
    if "unavailable" in text or "private video" in text or "not available" in text:
        return "YTDLP_VIDEO_UNAVAILABLE"
    if "captcha" in text or "bot" in text or "confirm you're not" in text:
        return "YTDLP_PROVIDER_BLOCKED"
    if "timed out" in text or "timeout" in text:
        return "YTDLP_TIMEOUT"
    if "format" in text:
        return "YTDLP_FORMAT_NOT_FOUND"
    if "python" in text or "chaquopy" in text:
        return "PYTHON_ERROR"
    if "network" in text or "connection" in text or "http error" in text:
        return "NETWORK_ERROR"
    return "YTDLP_ERROR"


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
            tracks = search_api.search_youtube(query, max_results, search_type)
            return {"success": True, "results": tracks, "tracks": tracks, "count": len(tracks),
                    "query": query, "accountSearch": search_api.last_search_info()}


        if action == "youtube_auth_set_profile":
            from . import auth
            return auth.set_profile(payload.get("profileId", "principal"))
        if action == "youtube_auth_status":
            from . import innertube
            return innertube.account_status()
        if action == "youtube_auth_set_cookie":
            from . import auth, innertube
            result = auth.set_cookie(payload.get("cookie", ""))
            if not result.get("success"):
                return result
            status = innertube.account_status()
            # Profile data enriches the result; it must never override a
            # completed login back to signed-out.
            return {**status, **result,
                    "accountName": status.get("accountName", ""),
                    "avatarUrl": status.get("avatarUrl", "")}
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
            from . import auth
            return auth.clear_all()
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
            tracks = innertube.home_recommendations(max(1, min(int(payload.get("limit", 30)), 50)))
            return {"success": True, "tracks": tracks, "count": len(tracks)}
        if action == "youtube_history":
            from . import innertube
            tracks = innertube.account_history(max(1, min(int(payload.get("limit", 50)), 100)))
            return {"success": True, "tracks": tracks, "count": len(tracks)}
        if action == "youtube_playlists":
            from . import innertube
            playlists = innertube.account_playlists(max(1, min(int(payload.get("limit", 100)), 200)))
            return {"success": True, "playlists": playlists, "count": len(playlists)}
        if action == "youtube_playlist":
            from . import innertube
            return innertube.account_playlist(str(payload.get("id", "")))

        if action == "cache_cleanup":
            return cache_api.cleanup_cache(payload.get("files"))

        if action == "offline_download":
            return download_api.download_offline_track(
                str(payload.get("url", "")).strip(),
                payload.get("artworkUrl"),
                payload.get("downloadDir"),
            )

        url = str(payload.get("url", "")).strip()
        if not url:
            return {"success": False, "code": "INVALID_URL", "error": "URL do vídeo não informada."}

        if action == "info":
            return {"success": True, "info": search_api.extract_info(url)}
        if action == "audio_formats":
            formats = search_api.get_audio_formats(url)
            return {"success": True, "formats": formats, "count": len(formats)}
        if action == "video_formats":
            formats = search_api.get_video_formats(url)
            return {"success": True, "formats": formats, "count": len(formats)}
        if action == "stream_url":
            return stream_api.get_stream_url(url, payload.get("formatId"), payload.get("type", "audio"))
        if action == "audio_stream":
            return stream_api.get_audio_stream_url(url, str(payload.get("quality", "high")), alternate_client=payload.get("alternateClient") is True)
        if action == "video_stream":
            return stream_api.get_video_stream_url(url, str(payload.get("quality", "1080p")))
        if action == "video_file":
            return stream_api.get_video_file(
                url,
                str(payload.get("quality", "720p")),
                payload.get("downloadDir"),
                payload.get("ffmpegDir"),
            )
        if action == "audio_file":
            return stream_api.get_audio_file(
                url,
                str(payload.get("quality", "high")),
                payload.get("downloadDir"),
            )
        if action == "stream_info":
            return stream_api.get_stream_info(url)

        raise ValueError(f"Ação desconhecida: {action}")
    except Exception as exc:
        message = str(exc) or "Erro desconhecido ao executar o provedor InnerTube."
        safe_message = stream_api._safe_message(message)
        return {
            "success": False,
            "code": _error_code(safe_message),
            "stage": "PYTHON",
            "source": "PYTHON",
            "exceptionClass": type(exc).__name__,
            "exceptionMessage": safe_message,
            "originalError": safe_message,
            "error": safe_message,
            "message": safe_message,
        }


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


def extract_info(url: str):
    return search_api.extract_info(url)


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
