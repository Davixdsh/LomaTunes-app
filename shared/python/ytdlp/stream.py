"""Direct InnerTube streams and direct HTTP file downloads.

No third-party extractor: stream URLs come from innertube.py and files are
downloaded from those URLs with the standard library. Video files are the
muxed source the player uses; separate HD audio/video are not merged here.
"""
import os
import re
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, Optional
from . import innertube

def _safe_message(message: str) -> str:
    text = str(message or "")
    text = re.sub(r"https?://[^\s\"'<>]+", lambda m: re.sub(r"\?.*$", "", m.group(0)), text)
    return text[:4000]

def _error(message: str, exception: Optional[BaseException] = None) -> Dict[str, Any]:
    safe = _safe_message(message)
    code = getattr(exception, "code", None) or "YTDLP_EXTRACTION_ERROR"
    lowered = safe.lower()
    if code == "YTDLP_EXTRACTION_ERROR":
        # Bot/captcha before sign-in: "Sign in to confirm you're not
        # a bot" is an antibot block, not a missing account (same
        # order as innertube._playability_error and main._error_code).
        if "captcha" in lowered or "bot" in lowered:
            code = "YTDLP_PROVIDER_BLOCKED"
        elif "sign in" in lowered or "login" in lowered:
            code = "YTDLP_AUTH_REQUIRED"
        elif "private" in lowered or "unavailable" in lowered or "not available" in lowered:
            code = "YTDLP_VIDEO_UNAVAILABLE"
        elif "forbidden" in lowered or "http 403" in lowered:
            code = "YTDLP_PROVIDER_BLOCKED"
        elif "timed out" in lowered or "timeout" in lowered:
            code = "YTDLP_TIMEOUT"
        elif "format" in lowered or "formato" in lowered:
            code = "YTDLP_FORMAT_NOT_FOUND"
    return {
        "success": False, "code": code, "stage": "INNERTUBE_EXTRACTION",
        "source": "INNERTUBE", "provider": "YOUTUBE",
        # Safe cause label (bot/auth/format/...) so a bare PYTHON_ERROR
        # or PROVIDER_BLOCKED in the log still says which kind of
        # refusal it was; never the raw provider text.
        "category": innertube.error_category(code, exception),
        "httpStatus": int(getattr(exception, "http_status", 0) or 0),
        "exceptionClass": type(exception).__name__ if exception else "InnerTubeError",
        "exceptionMessage": safe, "originalError": safe, "providerError": safe,
        "error": safe, "message": safe, "url": "",
        # Per-client extraction diagnostics (client/code/format only).
        # Always a list: the JS log used to show attempts=null when a
        # bridge-level PYTHON_ERROR carried no field at all.
        "extraction_attempts": list(getattr(exception, "attempts", []) or []),
    }

def _detect_mime_type(ext: str, media_type: str) -> str:
    ext = (ext or "").lower().lstrip(".")
    if media_type == "audio":
        return {"m4a": "audio/mp4", "mp4": "audio/mp4", "aac": "audio/mp4",
                "opus": "audio/webm", "webm": "audio/webm", "ogg": "audio/ogg"}.get(ext, "audio/mp4")
    return {"mp4": "video/mp4", "webm": "video/webm", "mkv": "video/x-matroska"}.get(ext, "video/mp4")

def _acodec_for_ext(ext: str) -> str:
    ext = (ext or "").lower().lstrip(".")
    return "aac" if ext in ("m4a", "mp4", "aac") else "opus" if ext in ("opus", "webm") else ext or "unknown"

def get_audio_stream_url(url: str, quality: str = "high", alternate_client: bool = False) -> Dict[str, Any]:
    try:
        return innertube.get_stream(url, "audio", quality, alternate_first=alternate_client)
    except Exception as exc:
        return _error(str(exc), exc)

def get_video_stream_url(url: str, quality: str = "1080p", alternate_client: bool = False) -> Dict[str, Any]:
    try:
        return innertube.get_stream(url, "video", quality, alternate_first=alternate_client)
    except Exception as exc:
        return _error(str(exc), exc)

def get_stream_url(url: str, format_id: Optional[str] = None, media_type: str = "audio") -> Dict[str, Any]:
    try:
        if format_id:
            return innertube.get_stream_by_format(url, format_id, media_type)
        return get_audio_stream_url(url) if media_type == "audio" else get_video_stream_url(url)
    except Exception as exc:
        return _error(str(exc), exc)

def _video_id(url: str) -> str:
    video_id = innertube.video_id_from_url(url)
    if video_id:
        return video_id
    import hashlib
    return "vid_" + hashlib.sha1(url.encode("utf-8")).hexdigest()[:12]

def _download_direct(result: Dict[str, Any], path: str,
                     progress: Optional[Callable[[int, int], None]] = None,
                     cancelled: Optional[Callable[[], bool]] = None) -> str:
    """Stream a direct CDN URL to path atomically (.part then rename)."""
    if result.get("protocol") == "m3u8" or str(result.get("url", "")).split("?")[0].endswith(".m3u8"):
        raise innertube.InnerTubeError("Formato de stream não encontrado para download direto",
                                       "YTDLP_FORMAT_NOT_FOUND")
    headers = {str(k): str(v) for k, v in (result.get("http_headers") or {}).items()}
    request = urllib.request.Request(result["url"], headers=headers)
    part = path + ".part"
    downloaded = 0
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            total = int(response.headers.get("Content-Length") or 0)
            with open(part, "wb") as handle:
                while True:
                    if cancelled and cancelled():
                        raise InterruptedError("Download cancelado")
                    chunk = response.read(256 * 1024)
                    if not chunk:
                        break
                    handle.write(chunk)
                    downloaded += len(chunk)
                    if progress:
                        progress(downloaded, total)
        if downloaded <= 0:
            raise innertube.InnerTubeError("Download vazio", "NETWORK_ERROR")
        os.replace(part, path)
        return path
    except BaseException:
        try:
            os.remove(part)
        except OSError:
            pass
        raise

def _cleanup_old(download_dir: str, keep_prefix: str, exts) -> None:
    try:
        now = time.time()
        for name in os.listdir(download_dir):
            path = os.path.join(download_dir, name)
            if (os.path.isfile(path) and not path.startswith(keep_prefix)
                    and (name.endswith(exts) or name.endswith(".part"))
                    and now - os.path.getmtime(path) > 7 * 24 * 3600):
                try:
                    os.remove(path)
                except OSError:
                    pass
    except OSError:
        pass

def _file_result(path: str, media_type: str, from_cache: bool = False,
                 stream: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    ext = os.path.splitext(path)[1].lstrip(".") or ("m4a" if media_type == "audio" else "mp4")
    result = {
        "success": True, "filePath": path, "ext": ext, "container": ext,
        "protocol": "local-file", "type": media_type, "fromCache": from_cache,
        "url": "", "fileSize": os.path.getsize(path) if os.path.isfile(path) else 0,
        "mime_type": _detect_mime_type(ext, media_type),
    }
    if stream:
        for key in ("acodec", "vcodec", "abr", "height", "width", "fps", "format_id", "title", "duration"):
            if key in stream:
                result[key] = stream[key]
    if media_type == "audio":
        result.setdefault("acodec", _acodec_for_ext(ext))
    return result

_AUDIO_EXTS = (".m4a", ".mp4", ".webm", ".opus", ".aac")

def get_audio_file(url: str, quality: str = "high", download_dir: Optional[str] = None,
                   cleanup: bool = True, progress=None, cancelled=None) -> Dict[str, Any]:
    if not url.startswith(("https://", "http://")):
        return _error("Unsupported URL")
    download_dir = download_dir or os.path.expanduser("~")
    os.makedirs(download_dir, exist_ok=True)
    base = os.path.join(download_dir, _video_id(url))
    for ext in _AUDIO_EXTS:
        cached = base + ext
        if os.path.isfile(cached) and os.path.getsize(cached) > 0:
            return _file_result(cached, "audio", from_cache=True)
    if cleanup:
        _cleanup_old(download_dir, base, _AUDIO_EXTS)
    if cancelled and cancelled():
        return {"success": False, "code": "CANCELLED", "cancelled": True,
                "error": "Download cancelado."}
    stream = get_audio_stream_url(url, quality)
    if not stream.get("success"):
        return stream
    path = base + "." + (stream.get("ext") or "m4a")
    try:
        _download_direct(stream, path, progress=progress, cancelled=cancelled)
    except InterruptedError:
        # _download_direct already removed the .part file.
        return {"success": False, "code": "CANCELLED", "cancelled": True,
                "error": "Download cancelado."}
    except Exception as exc:
        return _error(str(exc), exc)
    return _file_result(path, "audio", stream=stream)

def _mp4_looks_complete(path: str, min_bytes: int = 256 * 1024) -> bool:
    try:
        size = os.path.getsize(path)
        if size < min_bytes:
            return False
        with open(path, "rb") as handle:
            head = handle.read(16)
            if b"ftyp" not in head[:12]:
                return False
            if b"moov" in head:
                return True
            tail = min(4 * 1024 * 1024, size)
            handle.seek(size - tail)
            return b"moov" in handle.read()
    except OSError:
        return False

def get_video_file(url: str, quality: str = "720p",
                   download_dir: Optional[str] = None) -> Dict[str, Any]:
    # Muxed InnerTube source needs no merge. HD separate streams are
    # intentionally not merged.
    if not url.startswith(("https://", "http://")):
        return _error("Unsupported URL")
    download_dir = download_dir or os.path.expanduser("~")
    os.makedirs(download_dir, exist_ok=True)
    base = os.path.join(download_dir, _video_id(url))
    for ext in (".mp4", ".webm"):
        cached = base + ext
        if os.path.isfile(cached) and os.path.getsize(cached) > 0 and (ext != ".mp4" or _mp4_looks_complete(cached)):
            return _file_result(cached, "video", from_cache=True)
        if os.path.isfile(cached):
            try:
                os.remove(cached)
            except OSError:
                pass
    _cleanup_old(download_dir, base, (".mp4", ".webm"))
    stream = get_video_stream_url(url, quality)
    if not stream.get("success"):
        return stream
    path = base + "." + (stream.get("ext") or "mp4")
    try:
        _download_direct(stream, path)
    except Exception as exc:
        return _error(str(exc), exc)
    return _file_result(path, "video", stream=stream)

def get_stream_info(url: str) -> Dict[str, Any]:
    try:
        info = innertube.extract_info(url)
        audio_formats, video_formats = [], []
        for fmt in innertube.list_formats(url):
            mime = str(fmt.get("mimeType") or "")
            audio = mime.startswith("audio/")
            ext = innertube._ext_for(mime, "audio" if audio else "video")
            item = {
                "format_id": str(fmt.get("itag", "")), "ext": ext, "url": fmt.get("url", ""),
                "filesize": int(fmt["contentLength"]) if str(fmt.get("contentLength", "")).isdigit() else 0,
                "acodec": innertube._codec(mime, "audio"),
                "vcodec": innertube._codec(mime, "video"),
                "abr": round(int(fmt.get("bitrate") or 0) / 1000),
                "height": int(fmt.get("height") or 0), "width": int(fmt.get("width") or 0),
                "fps": int(fmt.get("fps") or 0),
                "mime_type": mime.split(";")[0] or _detect_mime_type(ext, "audio" if audio else "video"),
            }
            (audio_formats if audio else video_formats).append(item)
        return {
            "success": True, "title": info.get("title", ""), "duration": info.get("duration", 0),
            "thumbnail": info.get("thumbnail", ""), "audio_formats": audio_formats,
            "video_formats": video_formats, "audio_count": len(audio_formats),
            "video_count": len(video_formats),
        }
    except Exception as exc:
        return _error(str(exc), exc)
