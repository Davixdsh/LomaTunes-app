"""Local yt-dlp API used by the Android Chaquopy bridge.

Every request returns JSON so the Kotlin bridge can keep the React Native API
small and consistent. No credentials, cookies, or account state are used.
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
    # Real version of the yt-dlp bundled in the runtime (safe diagnostics; does not expose
    # URL, credentials or tokens).
    try:
        import yt_dlp
        info["yt_dlp_version"] = yt_dlp.version.__version__
    except Exception:
        info["yt_dlp_version"] = None
    return info


def check_dependencies() -> Dict[str, Any]:
    try:
        import yt_dlp
        return {"yt_dlp": {"installed": True, "version": yt_dlp.version.__version__}}
    except ImportError:
        return {"yt_dlp": {"installed": False, "version": None}}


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
            return {"success": True, "results": tracks, "tracks": tracks, "count": len(tracks), "query": query}

        if action == "search_suggestions":
            query = str(payload.get("query", "")).strip()
            if len(query) < 2:
                return {"success": True, "suggestions": [], "query": query}
            limit = max(1, min(int(payload.get("limit", 6)), 10))
            suggestions = search_api.get_search_suggestions(query, limit)
            return {"success": True, "suggestions": suggestions, "count": len(suggestions), "query": query}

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
        message = str(exc) or "Erro desconhecido ao executar yt-dlp."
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

    Also prints the time spent inside Python/yt-dlp, split by stage
    ([SEARCH] for search and [EXTRACT] for info/direct-URL retrieval), so
    the bottleneck (search vs extraction vs network vs player) is explicit.
    """
    started = time.monotonic()
    result = request(action, payload_json)
    elapsed_ms = int((time.monotonic() - started) * 1000)
    if action == "search":
        tag = "SEARCH"
    elif action == "search_suggestions":
        tag = "SUGGESTIONS"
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
