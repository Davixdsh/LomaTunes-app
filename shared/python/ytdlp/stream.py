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
import struct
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
        elif "forbidden" in lowered or "http 403" in lowered \
                or "http 429" in lowered:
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
        # Recovery errors keep their HTTP status: from the typed
        # attribute when present, else the status embedded in the
        # message ("CDN recusou ... (HTTP 403)") that older wrapped
        # errors only carried as text.
        "httpStatus": _http_status_of(exception, safe),
        "exceptionClass": type(exception).__name__ if exception else "InnerTubeError",
        "exceptionMessage": safe, "originalError": safe, "providerError": safe,
        "error": safe, "message": safe, "url": "",
        # Per-client extraction diagnostics (client/code/format only).
        # Always a list: the JS log used to show attempts=null when a
        # bridge-level PYTHON_ERROR carried no field at all.
        "extraction_attempts": list(getattr(exception, "attempts", []) or []),
        "cancelled": code == "CANCELLED",
    }

def _http_status_of(exception, message: str = "") -> int:
    status = int(getattr(exception, "http_status", 0) or 0)
    if status:
        return status
    code = getattr(exception, "code", None)
    if isinstance(code, int) and 100 <= code <= 599:
        return code
    meta = getattr(exception, "meta", None)
    if isinstance(meta, dict):
        try:
            meta_status = int(meta.get("httpStatus") or 0)
        except (TypeError, ValueError):
            meta_status = 0
        if meta_status >= 400:
            return meta_status
    match = re.search(r"\bHTTP\s+(\d{3})\b", str(message or ""))
    return int(match.group(1)) if match else 0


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
                         purpose: str = "playback", deadline=None,
                         cancelled=None) -> Dict[str, Any]:
    try:
        return innertube.get_stream(url, "audio", quality, alternate_first=alternate_client,
                                    purpose=purpose, deadline=deadline,
                                    cancelled=cancelled)
    except Exception as exc:
        return _error(str(exc), exc)

def get_video_stream_url(url: str, quality: str = "1080p", alternate_client: bool = False,
                         purpose: str = "playback", deadline=None,
                         cancelled=None) -> Dict[str, Any]:
    try:
        return innertube.get_stream(url, "video", quality, alternate_first=alternate_client,
                                    purpose=purpose, deadline=deadline,
                                    cancelled=cancelled)
    except Exception as exc:
        return _error(str(exc), exc)

def get_windows_video_stream_url(url: str, quality: str = "1080p",
                                 alternate_client: bool = False,
                                 allow_remux: bool = True,
                                 purpose: str = "playback",
                                 progress=None, cancelled=None,
                                 cache_dir: Optional[str] = None,
                                 ffmpeg_path: Optional[str] = None,
                                 deadline=None) -> Dict[str, Any]:
    """Windows videoclip: progressive muxed MP4, or a locally
    remuxed MP4 file. Never HLS/WebM/VP9/AV1; Android keeps
    get_video_stream_url.

    Recovery: a remux plan that cannot be prepared (ffmpeg
    unavailable, a side refused mid-download, invalid output)
    falls back to the plan's HEAD-validated muxed MP4 from the
    same extraction, and failing that to one alternate extraction
    (truly different candidate) whose progressive result -- or a
    different remux plan -- is tried once. Cancellation never
    recovers into more work, and the original error's code and
    httpStatus survive when recovery also fails.
    """
    started = time.monotonic()
    deadline_at = (started + float(deadline)) if deadline else None

    def _remaining_deadline():
        if deadline_at is None:
            return None
        return max(1.0, deadline_at - time.monotonic())

    def _extract(alternate):
        return innertube.get_windows_video_stream(
            url, quality, alternate_first=alternate, purpose=purpose,
            deadline=_remaining_deadline(), cancelled=cancelled)

    def _progressive(plan):
        # Defence in depth: the selection already rejects manifests.
        if plan.get("protocol") == "m3u8" or str(
                plan.get("url", "")).split("?")[0].lower().endswith(".m3u8"):
            return None
        return plan

    def _no_mp4():
        return _error(
            "Nenhum MP4 compatível encontrado para o videoclipe",
            innertube.InnerTubeError(
                "Nenhum MP4 compatível encontrado para o videoclipe",
                "WINDOWS_MP4_NOT_FOUND"))

    try:
        plan = _extract(alternate_client)
    except Exception as exc:
        return _error(str(exc), exc)

    from . import windows_video
    recovery_error = None
    for round_number in range(2):
        if plan.get("preparation") == "progressive-mp4":
            result = _progressive(plan)
            if result is not None:
                if recovery_error is not None:
                    result = dict(result)
                    result["recoveredFrom"] = recovery_error.get("code", "")
                    if recovery_error.get("httpStatus"):
                        result["recoveryHttpStatus"] = \
                            recovery_error["httpStatus"]
                return result
            return _no_mp4()
        if plan.get("preparation") != "ffmpeg-remux":
            return _no_mp4()
        if not allow_remux:
            # Prefetch: a separate-stream clip would need a whole
            # download+remux during playback. Skip it; the flip
            # itself extracts and remuxes on demand. The muxed
            # fallback, when the plan carries one, is progressive
            # and prefetch-safe, so it is used instead of skipping.
            fallback = plan.get("fallback_muxed")
            if isinstance(fallback, dict):
                result = _progressive(fallback)
                if result is not None:
                    return result
            return _error(
                "Videoclipe separado não é pré-carregado",
                innertube.InnerTubeError(
                    "Videoclipe separado não é pré-carregado",
                    "WINDOWS_MP4_PREFETCH_REMUX_SKIPPED"))
        try:
            return windows_video.prepare_remux(
                plan, progress=progress, cancelled=cancelled,
                cache_directory=cache_dir, ffmpeg_path=ffmpeg_path,
                deadline=(deadline_at if deadline_at is not None
                          else time.monotonic() + 900.0))
        except Exception as exc:
            # Keep the per-client extraction diagnostics with the
            # preparation failure; the plan's signed URLs never
            # leave (fallback_muxed is a progressive result shape).
            if not getattr(exc, "attempts", None):
                try:
                    exc.attempts = list(
                        plan.get("extraction_attempts") or [])
                except Exception:
                    pass
            error = _error(str(exc), exc)
            if error.get("code") == "CANCELLED" or (
                    cancelled and cancelled()):
                return error
            # Fallback muxed plan from the same extraction first:
            # no new antibot surface, plays immediately.
            fallback = plan.get("fallback_muxed")
            if isinstance(fallback, dict):
                result = _progressive(fallback)
                if result is not None:
                    result = dict(result)
                    result["recoveredFrom"] = error.get("code", "")
                    if error.get("httpStatus"):
                        result["recoveryHttpStatus"] = error["httpStatus"]
                    return result
            if round_number == 1 or alternate_client \
                    or purpose == "prefetch":
                return error
            # One alternate extraction: a truly different candidate
            # (innertube defers the exact failed identity). Its
            # progressive result wins; a different remux plan is
            # prepared in the next round; the same plan identity
            # means recovery has nothing new to try.
            recovery_error = error
            try:
                alternate_plan = _extract(True)
            except Exception as alt_exc:
                alt_error = _error(str(alt_exc), alt_exc)
                if not alt_error.get("httpStatus") and \
                        error.get("httpStatus"):
                    alt_error["httpStatus"] = error["httpStatus"]
                return alt_error
            if alternate_plan.get("preparation") == "ffmpeg-remux" \
                    and alternate_plan.get("format_id") == \
                    plan.get("format_id") \
                    and alternate_plan.get("player_client") == \
                    plan.get("player_client"):
                return error
            plan = alternate_plan
    return recovery_error or _no_mp4()

def get_stream_url(url: str, format_id: Optional[str] = None, media_type: str = "audio",
                   platform: Optional[str] = None,
                   quality: str = "1080p",
                   alternate_client: bool = False,
                   purpose: str = "playback", deadline=None,
                   cancelled=None) -> Dict[str, Any]:
    try:
        if platform == "windows" and media_type == "video":
            if not format_id:
                return get_windows_video_stream_url(
                    url, quality, alternate_client=alternate_client,
                    purpose=purpose, deadline=deadline,
                    cancelled=cancelled)
            # An exact-format request on Windows must still never
            # hand the Windows clip a manifest or an incompatible
            # codec/container: only a muxed AVC+AAC MP4 passes.
            result = innertube.get_stream_by_format(
                url, format_id, media_type, purpose=purpose,
                deadline=deadline, cancelled=cancelled)
            if (result.get("protocol") == "m3u8"
                    or str(result.get("url", "")).split("?")[0]
                    .lower().endswith(".m3u8")
                    or result.get("ext") != "mp4"
                    or not str(result.get("vcodec", "")).startswith(
                        ("avc1", "avc3", "h264"))
                    or not str(result.get("acodec", "")).startswith(
                        ("aac", "mp4a"))
                    # HE-AAC / High10 exact formats are not the
                    # decodable AVC+AAC-LC pair Windows is promised.
                    or str(result.get("acodec", "")) in (
                        "mp4a.40.5", "mp4a.40.29")
                    or any(codec in ("mp4a.40.5", "mp4a.40.29")
                           for codec in str(
                               result.get("codecs", "")).split(","))
                    or str(result.get("vcodec", ""))[:7] in (
                        "avc1.6e", "avc1.7a", "avc1.f4")):
                raise innertube.InnerTubeError(
                    "Formato incompatível com o videoclipe do Windows",
                    "WINDOWS_MP4_NOT_FOUND")
            result.update({"preparation": "progressive-mp4",
                           "protocol": "https", "playback_ext": "mp4",
                           "container": "mp4", "mime_type": "video/mp4"})
            return result
        if format_id:
            return innertube.get_stream_by_format(
                url, format_id, media_type, purpose=purpose,
                deadline=deadline, cancelled=cancelled)
        return (get_audio_stream_url(url, alternate_client=alternate_client,
                                     purpose=purpose, deadline=deadline,
                                     cancelled=cancelled)
                if media_type == "audio"
                else get_video_stream_url(
                    url, quality, alternate_client=alternate_client,
                    purpose=purpose, deadline=deadline,
                    cancelled=cancelled))
    except Exception as exc:
        return _error(str(exc), exc)

def _video_id(url: str) -> str:
    video_id = innertube.video_id_from_url(url)
    if video_id:
        return video_id
    import hashlib
    return "vid_" + hashlib.sha1(url.encode("utf-8")).hexdigest()[:12]

def _mp4_boxes(path: str):
    """Top-level ISO-BMFF boxes [(type, start, size, payload)] if
    they tile the file exactly, else None. A truncated download
    declares box sizes past EOF and fails here even when its moov
    survived -- the old ftyp+moov scan called it downloaded."""
    try:
        size = os.path.getsize(path)
        if size < 16:
            return None
        boxes = []
        offset = 0
        with open(path, "rb") as handle:
            while offset < size:
                if size - offset < 8:
                    return None
                handle.seek(offset)
                raw = handle.read(8)
                if len(raw) != 8:
                    return None
                box_size, box_type = struct.unpack(">I4s", raw)
                header = 8
                if box_size == 1:
                    raw = handle.read(8)
                    if len(raw) != 8:
                        return None
                    box_size = struct.unpack(">Q", raw)[0]
                    header = 16
                elif box_size == 0:
                    box_size = size - offset
                if box_size < header or offset + box_size > size:
                    return None
                try:
                    name = box_type.decode("ascii")
                except UnicodeDecodeError:
                    return None
                boxes.append((name, offset, box_size, offset + header))
                offset += box_size
        return boxes if offset == size else None
    except OSError:
        return None


def mp4_duration(path: str) -> float:
    """mvhd duration in seconds, or 0 when absent/malformed."""
    boxes = _mp4_boxes(path)
    if not boxes:
        return 0.0
    moov = next((b for b in boxes if b[0] == "moov"), None)
    if not moov:
        return 0.0
    try:
        with open(path, "rb") as handle:
            handle.seek(moov[3])
            data = handle.read(min(moov[2] - (moov[3] - moov[1]),
                                   4 * 1024 * 1024))
    except OSError:
        return 0.0
    offset = 0
    while offset + 8 <= len(data):
        box_size, box_type = struct.unpack_from(">I4s", data, offset)
        if box_size < 8 or offset + box_size > len(data):
            # mvhd is normally the first moov child; a moov larger
            # than the read window still yields it before this.
            break
        if box_type == b"mvhd" and box_size >= 28:
            payload = offset + 8
            version = data[payload]
            try:
                if version == 1 and box_size >= 40:
                    timescale, duration = struct.unpack_from(
                        ">IQ", data, payload + 20)
                elif version == 0:
                    timescale, duration = struct.unpack_from(
                        ">II", data, payload + 12)
                else:
                    return 0.0
            except struct.error:
                return 0.0
            return duration / timescale if timescale > 0 else 0.0
        offset += box_size
    return 0.0


def valid_audio_file(path: str, expected_duration: float = 0) -> bool:
    """A downloaded/cached audio file is real: non-trivial size, a
    container structure matching its extension, and (for MP4) box
    sizes tiling the file with moov+mdat and a duration agreeing
    with the track when known. A truncated or HTML error body
    renamed to .m4a must never count as downloaded."""
    try:
        size = os.path.getsize(path)
        if size < 512:
            return False
        ext = os.path.splitext(path)[1].lower()
        if ext in (".m4a", ".mp4"):
            boxes = _mp4_boxes(path)
            if not boxes or boxes[0][0] != "ftyp":
                return False
            names = [box[0] for box in boxes]
            if "moov" not in names or "mdat" not in names:
                return False
            mdat_bytes = sum(box[2] - (box[3] - box[1])
                             for box in boxes if box[0] == "mdat")
            if mdat_bytes <= 0:
                return False
            duration = mp4_duration(path)
            if expected_duration and (duration <= 0 or abs(
                    duration - float(expected_duration)) > max(
                        2.0, float(expected_duration) * 0.02)):
                return False
            return True
        with open(path, "rb") as handle:
            head = handle.read(64)
            if ext == ".aac":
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
# Direct-download size cap: a song/clip file is bounded; an
# unbounded declared or streamed total must not fill the disk.
_MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024


def _download_direct(result: Dict[str, Any], path: str,
                     progress: Optional[Callable[[int, int], None]] = None,
                     cancelled: Optional[Callable[[], bool]] = None,
                     deadline: Optional[float] = None,
                     max_bytes: int = _MAX_DOWNLOAD_BYTES) -> str:
    """Download a direct CDN URL to path atomically (.part then rename).

    Speed and reliability, measured against the old single full-body
    GET: googlevideo throttles/refuses some plain GETs even when
    extraction and its HEAD check succeeded -- the exact shape of a
    download that saved lyrics but no audio, slowly. Fetch 1 MiB
    Range chunks with the extraction headers, four in parallel once
    the total is known (the same trick the Windows clip download
    uses), validate every chunk length and the final total, and
    only rename a complete file. A server that answers 200 to a
    Range request gets the plain stream path. Chunk/probe retries
    back off (Retry-After honoured, capped) instead of hammering a
    429/503 edge, the total is size-capped, and an optional
    deadline bounds the whole transfer.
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
    if expected > max_bytes:
        raise innertube.InnerTubeError(
            "Download excede o tamanho máximo (%d bytes)" % expected,
            "NETWORK_ERROR")
    part = path + ".part"
    state = {"downloaded": 0, "total": expected}
    import threading
    lock = threading.Lock()
    abort = threading.Event()

    def check_cancelled():
        if cancelled and cancelled():
            abort.set()
            raise InterruptedError("Download cancelado")
        if deadline is not None and time.monotonic() > deadline:
            abort.set()
            raise innertube.InnerTubeError(
                "Download excedeu o tempo limite", "INNERTUBE_TIMEOUT")

    def _timeout():
        if deadline is None:
            return 20
        return max(1.0, min(20.0, deadline - time.monotonic()))

    def _backoff(attempt, retry_after=None):
        delay = min(4.0, 0.4 * (2 ** attempt))
        try:
            if retry_after is not None:
                delay = max(delay, min(5.0, float(retry_after)))
        except (TypeError, ValueError):
            pass
        end = time.monotonic() + delay
        while time.monotonic() < end:
            check_cancelled()
            time.sleep(min(0.05, end - time.monotonic()))

    def _retry_after(exc):
        try:
            return exc.headers.get("Retry-After")
        except Exception:
            return None

    def report(amount):
        with lock:
            state["downloaded"] += amount
            downloaded, total = state["downloaded"], state["total"]
        if progress:
            progress(downloaded, total)

    def fetch_chunk(start, end):
        """One validated Range chunk: (data, total_or_0)."""
        last_error = None
        for attempt in range(3):
            check_cancelled()
            if abort.is_set():
                raise last_error or innertube.InnerTubeError(
                    "Download abortado", "NETWORK_ERROR")
            try:
                request_headers = dict(headers)
                request_headers["Range"] = f"bytes={start}-{end}"
                request = urllib.request.Request(
                    result["url"], headers=request_headers)
                with urllib.request.urlopen(request, timeout=_timeout()) as response:
                    status = int(getattr(response, "status", 200) or 200)
                    if status != 206:
                        raise innertube.InnerTubeError(
                            f"CDN recusou o download do áudio (HTTP {status})",
                            "NETWORK_ERROR", http_status=status)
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
                    if total > max_bytes:
                        raise innertube.InnerTubeError(
                            "Download excede o tamanho máximo",
                            "NETWORK_ERROR")
                    return data, total
            except InterruptedError:
                raise
            except urllib.error.HTTPError as exc:
                code = ("INNERTUBE_PROVIDER_BLOCKED"
                        if exc.code in (403, 410, 429) else "NETWORK_ERROR")
                last_error = innertube.InnerTubeError(
                    f"CDN recusou o download do áudio (HTTP {exc.code})",
                    code, http_status=int(exc.code or 0))
                if exc.code in (400, 401, 403, 404, 410, 416):
                    raise last_error
                if attempt < 2:
                    _backoff(attempt, _retry_after(exc))
            except innertube.InnerTubeError as exc:
                last_error = exc
                if attempt < 2 and exc.code != "INNERTUBE_TIMEOUT":
                    _backoff(attempt)
            except OSError as exc:
                last_error = innertube.InnerTubeError(
                    "Falha de rede ao baixar o áudio", "NETWORK_ERROR")
                last_error.__cause__ = exc
                if attempt < 2:
                    _backoff(attempt)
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
            response = None
            for attempt in range(3):
                check_cancelled()
                probe = urllib.request.Request(
                    result["url"], headers=probe_headers)
                try:
                    candidate = urllib.request.urlopen(
                        probe, timeout=_timeout())
                except urllib.error.HTTPError as exc:
                    code = ("INNERTUBE_PROVIDER_BLOCKED"
                            if exc.code in (403, 410, 429)
                            else "NETWORK_ERROR")
                    error = innertube.InnerTubeError(
                        f"CDN recusou o download do áudio (HTTP {exc.code})",
                        code, http_status=int(exc.code or 0))
                    if exc.code in (400, 401, 403, 404, 410, 416) \
                            or attempt == 2:
                        raise error
                    _backoff(attempt, _retry_after(exc))
                    continue
                except OSError as exc:
                    if attempt == 2:
                        raise innertube.InnerTubeError(
                            "Falha de rede ao baixar o áudio",
                            "NETWORK_ERROR") from exc
                    _backoff(attempt)
                    continue
                status = int(getattr(candidate, "status", 200) or 200)
                if (status == 429 or status >= 500) and attempt < 2:
                    retry_after = None
                    try:
                        retry_after = candidate.headers.get("Retry-After")
                    except Exception:
                        pass
                    candidate.close()
                    _backoff(attempt, retry_after)
                    continue
                response = candidate
                break
            with response:
                status = int(getattr(response, "status", 200) or 200)
                if status == 200:
                    state["total"] = int(
                        response.headers.get("Content-Length") or expected or 0)
                    if state["total"] > max_bytes:
                        raise innertube.InnerTubeError(
                            "Download excede o tamanho máximo",
                            "NETWORK_ERROR")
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
                        if state["downloaded"] + len(chunk) > max_bytes:
                            raise innertube.InnerTubeError(
                                "Download excede o tamanho máximo",
                                "NETWORK_ERROR")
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
                        if state["total"] > max_bytes:
                            raise innertube.InnerTubeError(
                                "Download excede o tamanho máximo",
                                "NETWORK_ERROR")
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
                                try:
                                    for future in futures:
                                        future.result()
                                except BaseException:
                                    abort.set()
                                    for future in futures:
                                        future.cancel()
                                    raise
                    elif not total:
                        # Total unknown: sequential chunks until a
                        # short one marks EOF.
                        offset = len(data)
                        while len(data) == _RANGE_CHUNK:
                            if offset > max_bytes:
                                raise innertube.InnerTubeError(
                                    "Download excede o tamanho máximo",
                                    "NETWORK_ERROR")
                            data, _ = fetch_chunk(
                                offset, offset + _RANGE_CHUNK - 1)
                            if offset + len(data) > max_bytes:
                                raise innertube.InnerTubeError(
                                    "Download excede o tamanho máximo",
                                    "NETWORK_ERROR")
                            write_at(handle, offset, data)
                            report(len(data))
                            offset += len(data)
                else:
                    raise innertube.InnerTubeError(
                        f"CDN recusou o download do áudio (HTTP {status})",
                        "NETWORK_ERROR", http_status=status)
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
                   cleanup: bool = True, progress=None, cancelled=None,
                   deadline=None) -> Dict[str, Any]:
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
                result = _file_result(cached, "audio", from_cache=True)
                duration = mp4_duration(cached)
                if duration:
                    result["duration"] = int(round(duration))
                return result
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
    deadline_at = (time.monotonic() + float(deadline)) if deadline else None
    for attempt, alternate in enumerate((False, True)):
        if cancelled and cancelled():
            return {"success": False, "code": "CANCELLED", "cancelled": True,
                    "error": "Download cancelado."}
        if deadline_at is not None and time.monotonic() > deadline_at:
            last_result = _error(
                "Download excedeu o tempo limite",
                innertube.InnerTubeError(
                    "Download excedeu o tempo limite", "INNERTUBE_TIMEOUT"))
            break
        extract_started = time.monotonic()
        stream = get_audio_stream_url(
            url, quality, alternate_client=alternate,
            deadline=(max(1.0, deadline_at - time.monotonic())
                      if deadline_at is not None else None),
            cancelled=cancelled)
        extraction_ms = int((time.monotonic() - extract_started) * 1000)
        if not stream.get("success"):
            # Recovery error keeps the original httpStatus when the
            # alternate attempt fails without one of its own.
            if last_result is not None and not stream.get("httpStatus") \
                    and last_result.get("httpStatus"):
                stream = dict(stream)
                stream["httpStatus"] = last_result["httpStatus"]
            last_result = stream
            if stream.get("code") in ("INNERTUBE_VIDEO_UNAVAILABLE", "CANCELLED"):
                break
            continue
        path = base + "." + (stream.get("ext") or "m4a")
        download_started = time.monotonic()
        try:
            _download_direct(stream, path, progress=progress,
                             cancelled=cancelled, deadline=deadline_at)
        except InterruptedError:
            # _download_direct already removed the .part file.
            return {"success": False, "code": "CANCELLED", "cancelled": True,
                    "error": "Download cancelado."}
        except Exception as exc:
            error = _error(str(exc), exc)
            if last_result is not None and not error.get("httpStatus") \
                    and last_result.get("httpStatus"):
                error["httpStatus"] = last_result["httpStatus"]
            last_result = error
            last_result["stage"] = "OFFLINE_DOWNLOAD"
            if last_result.get("code") in (
                    "OFFLINE_WRITE_ERROR", "CANCELLED"):
                break
            continue
        # Duration identity: a complete-looking file of the wrong
        # length (truncated tail, wrong cut) is not this track.
        if not valid_audio_file(
                path, expected_duration=float(stream.get("duration") or 0)):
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

def _mp4_looks_complete(path: str, min_bytes: int = 256 * 1024,
                        expected_duration: float = 0) -> bool:
    """Android muxed MP4 cache proof: boxes tile the file exactly
    (truncation fails), ftyp/moov/mdat present, duration agrees
    when known. Not faststart/AVC-specific like the Windows gate:
    Android plays non-faststart and other codecs."""
    try:
        if os.path.getsize(path) < min_bytes:
            return False
    except OSError:
        return False
    boxes = _mp4_boxes(path)
    if not boxes or boxes[0][0] != "ftyp":
        return False
    names = [box[0] for box in boxes]
    if "moov" not in names or "mdat" not in names:
        return False
    if expected_duration:
        duration = mp4_duration(path)
        if duration <= 0 or abs(duration - float(expected_duration)) > max(
                2.0, float(expected_duration) * 0.02):
            return False
    return True

def get_video_file(url: str, quality: str = "720p",
                   download_dir: Optional[str] = None,
                   platform: Optional[str] = None,
                   cancelled=None, deadline=None) -> Dict[str, Any]:
    # Android: muxed InnerTube source, no merge. Windows: the same
    # MP4-only selection as playback (progressive muxed download or
    # local AVC+AAC remux), never HLS/WebM.
    # One shared deadline for extraction + download (like
    # get_audio_file): `deadline` is a duration in seconds for
    # the WHOLE call. Extraction gets only what remains and
    # _download_direct gets the absolute deadline_at -- the old
    # code handed extraction the full duration and then started
    # a second full duration for the download, doubling the
    # bound the caller asked for.
    deadline_at = (time.monotonic() + float(deadline)) if deadline else None

    def _remaining():
        if deadline_at is None:
            return None
        return max(1.0, deadline_at - time.monotonic())

    if platform == "windows":
        if not url.startswith(("https://", "http://")):
            return _error("Unsupported URL")
        stream = get_windows_video_stream_url(
            url, quality, cancelled=cancelled, deadline=_remaining())
        if not stream.get("success"):
            return stream
        if stream.get("preparation") == "ffmpeg-remux":
            return stream
        download_dir = download_dir or os.path.expanduser("~")
        os.makedirs(download_dir, exist_ok=True)
        # Cache identity includes dimensions/duration/format: a
        # same-video file at another height or cut is not this
        # download, and _cache_matches proves duration/dimensions.
        from . import windows_video
        identity = dict(stream)
        identity.setdefault("video_id", _video_id(url))
        path = os.path.join(
            download_dir, windows_video.cache_key(identity) + ".mp4")
        if os.path.isfile(path) and windows_video._cache_matches(
                identity, path):
            return _file_result(path, "video", from_cache=True, stream=stream)
        try:
            _download_direct(
                stream, path, cancelled=cancelled, deadline=deadline_at)
        except InterruptedError:
            return {"success": False, "code": "CANCELLED",
                    "cancelled": True, "error": "Download cancelado."}
        except Exception as exc:
            return _error(str(exc), exc)
        if not windows_video._cache_matches(identity, path):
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
    stream = get_video_stream_url(url, quality, cancelled=cancelled,
                                  deadline=_remaining())
    if not stream.get("success"):
        return stream
    path = base + "." + (stream.get("ext") or "mp4")
    try:
        _download_direct(
            stream, path, cancelled=cancelled, deadline=deadline_at)
    except InterruptedError:
        return {"success": False, "code": "CANCELLED", "cancelled": True,
                "error": "Download cancelado."}
    except Exception as exc:
        return _error(str(exc), exc)
    if (stream.get("ext") or "mp4") == "mp4" and not _mp4_looks_complete(
            path, min_bytes=0,
            expected_duration=float(stream.get("duration") or 0)):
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
