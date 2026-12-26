"""Direct InnerTube streams and direct HTTP file downloads.

No third-party extractor: stream URLs come from innertube.py and files are
downloaded from those URLs with the standard library. Video files are the
muxed source the player uses; separate HD audio/video are not merged here,
except on the Windows videoclip path (get_windows_video_stream_url),
where an AVC+AAC pair is remuxed to a local MP4 by windows_video.py
because the Windows clip is progressive MP4 only.
"""
import os
import re
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, Optional
from . import innertube

def _safe_message(message: str) -> str:
    # Never surface the raw provider login-required token as the
    # final error text (see innertube.scrub_provider_text).
    text = innertube.scrub_provider_text(str(message or ""))
    text = re.sub(r"https?://[^\s\"'<>]+", lambda m: re.sub(r"\?.*$", "", m.group(0)), text)
    return text[:4000]

def _error(message: str, exception: Optional[BaseException] = None) -> Dict[str, Any]:
    safe = _safe_message(message)
    code = getattr(exception, "code", None) or "INNERTUBE_EXTRACTION_ERROR"
    lowered = safe.lower()
    if code == "INNERTUBE_EXTRACTION_ERROR":
        # Bot/captcha before sign-in: "Sign in to confirm you're not
        # a bot" is an antibot block, not a missing account (same
        # order as innertube._playability_error and main._error_code).
        if "captcha" in lowered or "bot" in lowered:
            code = "INNERTUBE_PROVIDER_BLOCKED"
        elif "sign in" in lowered or "login" in lowered:
            code = "INNERTUBE_AUTH_REQUIRED"
        elif "private" in lowered or "unavailable" in lowered or "not available" in lowered:
            code = "INNERTUBE_VIDEO_UNAVAILABLE"
        elif "forbidden" in lowered or "http 403" in lowered:
            code = "INNERTUBE_PROVIDER_BLOCKED"
        elif "timed out" in lowered or "timeout" in lowered:
            code = "INNERTUBE_TIMEOUT"
        elif "ffmpeg" in lowered and ("não encontrado" in lowered
                                      or "not found" in lowered
                                      or "unavailable" in lowered):
            code = "FFMPEG_UNAVAILABLE"
        elif "format" in lowered or "formato" in lowered:
            code = "INNERTUBE_FORMAT_NOT_FOUND"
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
        "cancelled": code == "CANCELLED",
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

def get_audio_stream_url(url: str, quality: str = "high", alternate_client: bool = False,
                         purpose: str = "playback") -> Dict[str, Any]:
    try:
        return innertube.get_stream(url, "audio", quality, alternate_first=alternate_client,
                                    purpose=purpose)
    except Exception as exc:
        return _error(str(exc), exc)

def get_video_stream_url(url: str, quality: str = "1080p", alternate_client: bool = False,
                         purpose: str = "playback") -> Dict[str, Any]:
    try:
        return innertube.get_stream(url, "video", quality, alternate_first=alternate_client,
                                    purpose=purpose)
    except Exception as exc:
        return _error(str(exc), exc)

def get_windows_video_stream_url(url: str, quality: str = "1080p",
                                 alternate_client: bool = False,
                                 allow_remux: bool = True,
                                 purpose: str = "playback",
                                 progress=None, cancelled=None,
                                 cache_dir: Optional[str] = None,
                                 ffmpeg_path: Optional[str] = None) -> Dict[str, Any]:
    """Windows videoclip: progressive muxed MP4, or a locally
    remuxed MP4 file. Never HLS/WebM/VP9/AV1; Android keeps
    get_video_stream_url."""
    try:
        plan = innertube.get_windows_video_stream(
            url, quality, alternate_first=alternate_client, purpose=purpose)
    except Exception as exc:
        return _error(str(exc), exc)
    if plan.get("preparation") == "progressive-mp4":
        # Defence in depth: the selection already rejects manifests.
        if plan.get("protocol") == "m3u8" or str(
                plan.get("url", "")).split("?")[0].lower().endswith(".m3u8"):
            return _error(
                "Nenhum MP4 compatível encontrado para o videoclipe",
                innertube.InnerTubeError(
                    "Nenhum MP4 compatível encontrado para o videoclipe",
                    "WINDOWS_MP4_NOT_FOUND"))
        return plan
    if plan.get("preparation") != "ffmpeg-remux":
        return _error(
            "Nenhum MP4 compatível encontrado para o videoclipe",
            innertube.InnerTubeError(
                "Nenhum MP4 compatível encontrado para o videoclipe",
                "WINDOWS_MP4_NOT_FOUND"))
    if not allow_remux:
        # Prefetch: a separate-stream clip would need a whole
        # download+remux during playback. Skip it; the flip itself
        # extracts and remuxes on demand.
        return _error(
            "Videoclipe separado não é pré-carregado",
            innertube.InnerTubeError(
                "Videoclipe separado não é pré-carregado",
                "WINDOWS_MP4_PREFETCH_REMUX_SKIPPED"))
    from . import windows_video
    try:
        return windows_video.prepare_remux(
            plan, progress=progress, cancelled=cancelled,
            cache_directory=cache_dir, ffmpeg_path=ffmpeg_path)
    except Exception as exc:
        # Keep the per-client extraction diagnostics with the
        # preparation failure; the plan's signed URLs never leave.
        if not getattr(exc, "attempts", None):
            exc.attempts = list(plan.get("extraction_attempts") or [])
        return _error(str(exc), exc)

def get_stream_url(url: str, format_id: Optional[str] = None, media_type: str = "audio",
                   platform: Optional[str] = None,
                   quality: str = "1080p",
                   alternate_client: bool = False,
                   purpose: str = "playback") -> Dict[str, Any]:
    try:
        if platform == "windows" and media_type == "video":
            if not format_id:
                return get_windows_video_stream_url(
                    url, quality, alternate_client=alternate_client,
                    purpose=purpose)
            # An exact-format request on Windows must still never
            # hand the Windows clip a manifest or an incompatible
            # codec/container: only a muxed AVC+AAC MP4 passes.
            result = innertube.get_stream_by_format(url, format_id, media_type, purpose=purpose)
            if (result.get("protocol") == "m3u8"
                    or str(result.get("url", "")).split("?")[0]
                    .lower().endswith(".m3u8")
                    or result.get("ext") != "mp4"
                    or not str(result.get("vcodec", "")).startswith(
                        ("avc1", "avc3", "h264"))
                    or not str(result.get("acodec", "")).startswith(
                        ("aac", "mp4a"))):
                raise innertube.InnerTubeError(
                    "Formato incompatível com o videoclipe do Windows",
                    "WINDOWS_MP4_NOT_FOUND")
            result.update({"preparation": "progressive-mp4",
                           "protocol": "https", "playback_ext": "mp4",
                           "container": "mp4", "mime_type": "video/mp4"})
            return result
        if format_id:
            return innertube.get_stream_by_format(url, format_id, media_type,
                                                  purpose=purpose)
        return (get_audio_stream_url(url, purpose=purpose)
                if media_type == "audio"
                else get_video_stream_url(url, purpose=purpose))
    except Exception as exc:
        return _error(str(exc), exc)

def _video_id(url: str) -> str:
    video_id = innertube.video_id_from_url(url)
    if video_id:
        return video_id
    import hashlib
    return "vid_" + hashlib.sha1(url.encode("utf-8")).hexdigest()[:12]

def valid_audio_file(path: str) -> bool:
    """A downloaded/cached audio file is real: non-trivial size and a
    container signature matching its extension. A truncated or HTML
    error body renamed to .m4a must never count as downloaded."""
    try:
        size = os.path.getsize(path)
        if size < 512:
            return False
        with open(path, "rb") as handle:
            head = handle.read(64)
            ext = os.path.splitext(path)[1].lower()
            if ext in (".m4a", ".mp4", ".aac"):
                if len(head) >= 8 and head[4:8] == b"ftyp":
                    # moov may sit at the end (non-faststart): scan
                    # head + tail instead of trusting size alone.
                    if b"moov" in head:
                        return True
                    tail = min(4 * 1024 * 1024, size)
                    handle.seek(size - tail)
                    return b"moov" in handle.read()
                # Raw ADTS AAC.
                return len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xF6) == 0xF0
            if ext in (".webm", ".opus"):
                return head[:4] in (b"\x1a\x45\xdf\xa3", b"OggS")
            if ext == ".mp3":
                return head[:3] == b"ID3" or (
                    len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xE0) == 0xE0)
            return size > 0
    except OSError:
        return False


_RANGE_CHUNK = 1024 * 1024
_RANGE_WORKERS = 4


def _download_direct(result: Dict[str, Any], path: str,
                     progress: Optional[Callable[[int, int], None]] = None,
                     cancelled: Optional[Callable[[], bool]] = None) -> str:
    """Download a direct CDN URL to path atomically (.part then rename).

    Speed and reliability, measured against the old single full-body
    GET: googlevideo throttles/refuses some plain GETs even when
    extraction and its HEAD check succeeded -- the exact shape of a
    download that saved lyrics but no audio, slowly. Fetch 1 MiB
    Range chunks with the extraction headers, four in parallel once
    the total is known (the same trick the Windows clip download
    uses), validate every chunk length and the final total, and
    only rename a complete file. A server that answers 200 to a
    Range request gets the plain stream path.
    """
    if result.get("protocol") == "m3u8" or str(result.get("url", "")).split("?")[0].endswith(".m3u8"):
        raise innertube.InnerTubeError("Formato de stream não encontrado para download direto",
                                       "INNERTUBE_FORMAT_NOT_FOUND")
    headers = {str(k): str(v) for k, v in (result.get("http_headers") or {}).items()}
    expected = 0
    for field in ("filesize", "fileSize", "contentLength"):
        try:
            expected = int(result.get(field) or 0)
        except (TypeError, ValueError):
            expected = 0
        if expected:
            break
    part = path + ".part"
    state = {"downloaded": 0, "total": expected}
    import threading
    lock = threading.Lock()

    def check_cancelled():
        if cancelled and cancelled():
            raise InterruptedError("Download cancelado")

    def report(amount):
        with lock:
            state["downloaded"] += amount
            downloaded, total = state["downloaded"], state["total"]
        if progress:
            progress(downloaded, total)

    def fetch_chunk(start, end):
        """One validated Range chunk: (data, total_or_0)."""
        last_error = None
        for _attempt in range(3):
            check_cancelled()
            try:
                request_headers = dict(headers)
                request_headers["Range"] = f"bytes={start}-{end}"
                request = urllib.request.Request(
                    result["url"], headers=request_headers)
                with urllib.request.urlopen(request, timeout=20) as response:
                    status = int(getattr(response, "status", 200) or 200)
                    if status != 206:
                        raise innertube.InnerTubeError(
                            f"CDN recusou o download do áudio (HTTP {status})",
                            "NETWORK_ERROR")
                    match = re.match(
                        r"bytes\s+(\d+)-(\d+)/(\d+|\*)",
                        str(response.headers.get("Content-Range") or ""))
                    if not match or int(match.group(1)) != start:
                        raise innertube.InnerTubeError(
                            "CDN devolveu um trecho inválido do áudio",
                            "NETWORK_ERROR")
                    want = int(match.group(2)) - start + 1
                    data = response.read(want + 1)
                    if len(data) != want:
                        raise innertube.InnerTubeError(
                            "Download do áudio veio truncado", "NETWORK_ERROR")
                    total = int(match.group(3)) if match.group(3) != "*" else 0
                    return data, total
            except InterruptedError:
                raise
            except urllib.error.HTTPError as exc:
                code = ("INNERTUBE_PROVIDER_BLOCKED"
                        if exc.code in (403, 410) else "NETWORK_ERROR")
                last_error = innertube.InnerTubeError(
                    f"CDN recusou o download do áudio (HTTP {exc.code})", code)
                if exc.code in (400, 401, 403, 404, 410, 416):
                    raise last_error
            except innertube.InnerTubeError as exc:
                last_error = exc
            except OSError as exc:
                last_error = innertube.InnerTubeError(
                    "Falha de rede ao baixar o áudio", "NETWORK_ERROR")
                last_error.__cause__ = exc
        raise last_error

    def write_at(handle, offset, data):
        with lock:
            try:
                handle.seek(offset)
                handle.write(data)
            except OSError as exc:
                raise innertube.InnerTubeError(
                    "Não foi possível gravar o áudio no disco",
                    "OFFLINE_WRITE_ERROR") from exc

    try:
        check_cancelled()
        with open(part, "wb") as handle:
            # First chunk doubles as the Range probe. A 200 answer
            # means Range is ignored and this body IS the file.
            first_end = _RANGE_CHUNK - 1
            if expected:
                first_end = min(first_end, expected - 1)
            probe_headers = dict(headers)
            probe_headers["Range"] = f"bytes=0-{first_end}"
            probe = urllib.request.Request(result["url"], headers=probe_headers)
            try:
                response = urllib.request.urlopen(probe, timeout=20)
            except urllib.error.HTTPError as exc:
                code = ("INNERTUBE_PROVIDER_BLOCKED"
                        if exc.code in (403, 410) else "NETWORK_ERROR")
                raise innertube.InnerTubeError(
                    f"CDN recusou o download do áudio (HTTP {exc.code})", code)
            except OSError as exc:
                raise innertube.InnerTubeError(
                    "Falha de rede ao baixar o áudio", "NETWORK_ERROR") from exc
            with response:
                status = int(getattr(response, "status", 200) or 200)
                if status == 200:
                    state["total"] = int(
                        response.headers.get("Content-Length") or expected or 0)
                    while True:
                        check_cancelled()
                        try:
                            chunk = response.read(256 * 1024)
                        except OSError as exc:
                            raise innertube.InnerTubeError(
                                "Falha de rede ao baixar o áudio",
                                "NETWORK_ERROR") from exc
                        if not chunk:
                            break
                        write_at(handle, state["downloaded"], chunk)
                        report(len(chunk))
                elif status == 206:
                    match = re.match(
                        r"bytes\s+(\d+)-(\d+)/(\d+|\*)",
                        str(response.headers.get("Content-Range") or ""))
                    if not match or int(match.group(1)) != 0:
                        raise innertube.InnerTubeError(
                            "CDN devolveu um trecho inválido do áudio",
                            "NETWORK_ERROR")
                    if match.group(3) != "*":
                        state["total"] = int(match.group(3))
                    want = int(match.group(2)) + 1
                    data = response.read(want + 1)
                    if len(data) != want:
                        raise innertube.InnerTubeError(
                            "Download do áudio veio truncado", "NETWORK_ERROR")
                    write_at(handle, 0, data)
                    report(len(data))
                    total = state["total"]
                    if total and len(data) < total:
                        handle.truncate(total)
                        ranges = []
                        offset = len(data)
                        while offset < total:
                            ranges.append(
                                (offset, min(offset + _RANGE_CHUNK, total) - 1))
                            offset += _RANGE_CHUNK
                        if len(ranges) == 1:
                            chunk, _ = fetch_chunk(*ranges[0])
                            write_at(handle, ranges[0][0], chunk)
                            report(len(chunk))
                        else:
                            from concurrent.futures import ThreadPoolExecutor
                            def fetch_and_write(bounds):
                                chunk, _ = fetch_chunk(*bounds)
                                write_at(handle, bounds[0], chunk)
                                report(len(chunk))
                            with ThreadPoolExecutor(
                                    max_workers=_RANGE_WORKERS) as pool:
                                futures = [pool.submit(fetch_and_write, bounds)
                                           for bounds in ranges]
                                for future in futures:
                                    future.result()
                    elif not total:
                        # Total unknown: sequential chunks until a
                        # short one marks EOF.
                        offset = len(data)
                        while len(data) == _RANGE_CHUNK:
                            data, _ = fetch_chunk(
                                offset, offset + _RANGE_CHUNK - 1)
                            write_at(handle, offset, data)
                            report(len(data))
                            offset += len(data)
                else:
                    raise innertube.InnerTubeError(
                        f"CDN recusou o download do áudio (HTTP {status})",
                        "NETWORK_ERROR")
            handle.flush()
            os.fsync(handle.fileno())
        downloaded, total = state["downloaded"], state["total"]
        if downloaded <= 0:
            raise innertube.InnerTubeError("Download do áudio veio vazio",
                                           "NETWORK_ERROR")
        if total and downloaded != total:
            raise innertube.InnerTubeError(
                "Download do áudio veio truncado", "NETWORK_ERROR")
        if expected and downloaded != expected:
            raise innertube.InnerTubeError(
                "Download do áudio veio com tamanho diferente do esperado",
                "NETWORK_ERROR")
        os.replace(part, path)
        return path
    except (InterruptedError, innertube.InnerTubeError):
        try:
            os.remove(part)
        except OSError:
            pass
        raise
    except OSError as exc:
        try:
            os.remove(part)
        except OSError:
            pass
        raise innertube.InnerTubeError(
            "Não foi possível gravar o áudio no disco",
            "OFFLINE_WRITE_ERROR") from exc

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
    try:
        os.makedirs(download_dir, exist_ok=True)
    except OSError as exc:
        result = _error(
            "Não foi possível criar a pasta de downloads offline",
            innertube.InnerTubeError(
                "Não foi possível criar a pasta de downloads offline",
                "OFFLINE_WRITE_ERROR"))
        result["stage"] = "OFFLINE_DOWNLOAD"
        result["exceptionClass"] = type(exc).__name__
        return result
    base = os.path.join(download_dir, _video_id(url))
    for ext in _AUDIO_EXTS:
        cached = base + ext
        if os.path.isfile(cached):
            if valid_audio_file(cached):
                return _file_result(cached, "audio", from_cache=True)
            # A zero/truncated/error-body file is not a download:
            # remove it so this attempt really re-downloads instead
            # of the registry claiming a song that cannot play.
            try:
                os.remove(cached)
            except OSError:
                pass
    if cleanup:
        _cleanup_old(download_dir, base, _AUDIO_EXTS)
    if cancelled and cancelled():
        return {"success": False, "code": "CANCELLED", "cancelled": True,
                "error": "Download cancelado."}
    # One fresh extraction with the alternate client order when the
    # first extraction OR its CDN download fails: a refused/expired
    # signed URL must not end the user's download while another
    # client can serve the same studio audio. Permanent refusals
    # (private/unavailable) and disk-write failures do not retry.
    last_result = None
    for attempt, alternate in enumerate((False, True)):
        if cancelled and cancelled():
            return {"success": False, "code": "CANCELLED", "cancelled": True,
                    "error": "Download cancelado."}
        extract_started = time.monotonic()
        stream = get_audio_stream_url(url, quality, alternate_client=alternate)
        extraction_ms = int((time.monotonic() - extract_started) * 1000)
        if not stream.get("success"):
            last_result = stream
            if stream.get("code") in ("INNERTUBE_VIDEO_UNAVAILABLE", "CANCELLED"):
                break
            continue
        path = base + "." + (stream.get("ext") or "m4a")
        download_started = time.monotonic()
        try:
            _download_direct(stream, path, progress=progress, cancelled=cancelled)
        except InterruptedError:
            # _download_direct already removed the .part file.
            return {"success": False, "code": "CANCELLED", "cancelled": True,
                    "error": "Download cancelado."}
        except Exception as exc:
            last_result = _error(str(exc), exc)
            last_result["stage"] = "OFFLINE_DOWNLOAD"
            if last_result.get("code") == "OFFLINE_WRITE_ERROR":
                break
            continue
        if not valid_audio_file(path):
            try:
                os.remove(path)
            except OSError:
                pass
            last_result = _error(
                "O áudio baixado veio incompleto ou inválido",
                innertube.InnerTubeError(
                    "O áudio baixado veio incompleto ou inválido",
                    "OFFLINE_AUDIO_INVALID"))
            last_result["stage"] = "OFFLINE_DOWNLOAD"
            continue
        result = _file_result(path, "audio", stream=stream)
        result["downloadAttempts"] = attempt + 1
        result["extractionMs"] = extraction_ms
        result["cdnDownloadMs"] = int(
            (time.monotonic() - download_started) * 1000)
        return result
    if last_result is not None:
        last_result.setdefault("stage", "OFFLINE_DOWNLOAD")
        return last_result
    return _error("Não foi possível baixar o áudio")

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
                   download_dir: Optional[str] = None,
                   platform: Optional[str] = None) -> Dict[str, Any]:
    # Android: muxed InnerTube source, no merge. Windows: the same
    # MP4-only selection as playback (progressive muxed download or
    # local AVC+AAC remux), never HLS/WebM.
    if platform == "windows":
        if not url.startswith(("https://", "http://")):
            return _error("Unsupported URL")
        stream = get_windows_video_stream_url(url, quality)
        if not stream.get("success"):
            return stream
        if stream.get("preparation") == "ffmpeg-remux":
            return stream
        download_dir = download_dir or os.path.expanduser("~")
        os.makedirs(download_dir, exist_ok=True)
        path = os.path.join(download_dir, _video_id(url) + ".mp4")
        from . import windows_video
        if os.path.isfile(path) and windows_video.valid_mp4(path):
            return _file_result(path, "video", from_cache=True, stream=stream)
        try:
            _download_direct(stream, path)
        except Exception as exc:
            return _error(str(exc), exc)
        if not windows_video.valid_mp4(path):
            try:
                os.remove(path)
            except OSError:
                pass
            return _error(
                "MP4 do videoclipe incompleto ou inválido",
                innertube.InnerTubeError(
                    "MP4 do videoclipe incompleto ou inválido",
                    "LOCAL_MP4_INVALID"))
        return _file_result(path, "video", stream=stream)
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
