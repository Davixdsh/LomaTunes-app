"""Windows-only videoclip preparation: separate AVC+AAC DASH -> local MP4.

The Windows clip is progressive MP4 only: HLS manifests and
VP9/AV1/WebM variants the anonymous clients offer are rejected, so
the clip path never hands the player a manifest: innertube.py picks
either a progressive muxed MP4 (played straight from the CDN) or a
separate avc1 video + mp4a audio pair, and this module downloads
that pair and remuxes it -- stream copy only, never a recode --
into a local faststart MP4 with the bundled ffmpeg.

Nothing here logs or returns a signed URL or a request header; error
messages carry only the side (video/audio), the stage and, for
ffmpeg, a sanitized stderr tail with URLs and local paths removed.
"""
import hashlib
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Callable, Dict, Optional

# Cache bounds: a prepared clip is a few MB to a few hundred MB, so
# keep only the newest few and drop anything older than a week.
_MAX_CACHED = 8
_CACHE_MAX_AGE = 7 * 24 * 3600
# Operation dirs (partial downloads / remux output) abandoned by a
# crash are removed once they are clearly not a live preparation.
_OP_MAX_AGE = 24 * 3600
# A cache file touched this recently may be open in the player (or
# just handed to it by another process): cleanup never deletes it,
# even past the count/age bounds above.
_IN_USE_GRACE = 3600
_DOWNLOAD_TIMEOUT = 30
_FFMPEG_TIMEOUT = 600
# The CDN throttles a single connection hard (measured ~100 s for a
# 79 MB clip), so a side whose length is known is fetched as
# parallel Range chunks written at their offsets.
_RANGE_WORKERS = 8
_RANGE_CHUNK = 4 * 1024 * 1024


class WindowsVideoError(Exception):
    """Preparation failure with a stable machine-readable code."""

    def __init__(self, message: str, code: str):
        super().__init__(message)
        self.code = code


def _cancelled_error() -> WindowsVideoError:
    return WindowsVideoError("Preparação do videoclipe cancelada", "CANCELLED")


# ---------------------------------------------------------------------------
# ffmpeg discovery
# ---------------------------------------------------------------------------

def _ffmpeg_candidates():
    """Ordered candidate paths, most explicit first.

    The installer places ffmpeg/ffmpeg.exe beside LomaTunes.exe.
    Embedded CPython usually reports sys.executable as the host exe,
    but argv[0] is checked too in case the host launches Python
    under a different program name; the working directory and the
    per-user install root cover dev runs. shutil.which is the last
    resort (developer machines), never the shipped path.
    """
    override = os.environ.get("LOMATUNES_FFMPEG_PATH", "").strip()
    if override:
        # An explicit override that points nowhere is a broken
        # install/config, not a reason to silently use another
        # binary: report FFMPEG_UNAVAILABLE instead.
        return [override]
    dirs = []
    for raw in (sys.executable, sys.argv[0] if sys.argv else ""):
        if raw:
            dirs.append(os.path.dirname(os.path.abspath(raw)))
    dirs.append(os.getcwd())
    local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app_data:
        dirs.append(os.path.join(local_app_data, os.environ.get("LOMATUNES_DATA_DIR_NAME", "LomaTunes")))
    names = ("ffmpeg.exe", "ffmpeg") if os.name == "nt" else ("ffmpeg", "ffmpeg.exe")
    candidates = []
    for directory in dirs:
        if not directory:
            continue
        for name in names:
            candidates.append(os.path.join(directory, "ffmpeg", name))
            candidates.append(os.path.join(directory, name))
    return candidates


def find_ffmpeg(explicit: Optional[str] = None) -> Optional[str]:
    """Locate ffmpeg, or None. ``explicit`` is a test/dev override."""
    candidates = [explicit] if explicit else _ffmpeg_candidates()
    for candidate in candidates:
        if candidate and os.path.isfile(candidate) and (
                os.name == "nt" or os.access(candidate, os.X_OK)):
            return candidate
    if explicit or os.environ.get("LOMATUNES_FFMPEG_PATH", "").strip():
        return None
    return shutil.which("ffmpeg")


# ---------------------------------------------------------------------------
# Cache layout / validation
# ---------------------------------------------------------------------------

def cache_dir(explicit: Optional[str] = None) -> str:
    if explicit:
        return explicit
    local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app_data:
        return os.path.join(local_app_data, os.environ.get("LOMATUNES_DATA_DIR_NAME", "LomaTunes"), "cache", "video-remux")
    return os.path.join(tempfile.gettempdir(), "LomaTunes", "cache", "video-remux")


def _box_header(handle, offset: int, limit: int):
    """(type, start, size, payload_start) for one ISO-BMFF box."""
    if offset < 0 or limit - offset < 8:
        return None
    handle.seek(offset)
    raw = handle.read(8)
    if len(raw) != 8:
        return None
    size, box_type = struct.unpack(">I4s", raw)
    header = 8
    if size == 1:
        raw = handle.read(8)
        if len(raw) != 8:
            return None
        size = struct.unpack(">Q", raw)[0]
        header = 16
    elif size == 0:
        size = limit - offset
    if size < header or offset + size > limit:
        return None
    try:
        name = box_type.decode("ascii")
    except UnicodeDecodeError:
        return None
    return name, offset, size, offset + header


def _child_boxes(data: bytes, start: int, end: int):
    """Direct children of a container box held in memory."""
    children = []
    offset = start
    while offset < end:
        if end - offset < 8:
            return None
        size, box_type = struct.unpack_from(">I4s", data, offset)
        header = 8
        if size == 1:
            if end - offset < 16:
                return None
            size = struct.unpack_from(">Q", data, offset + 8)[0]
            header = 16
        elif size == 0:
            size = end - offset
        if size < header or offset + size > end:
            return None
        try:
            name = box_type.decode("ascii")
        except UnicodeDecodeError:
            return None
        children.append((name, offset, size, offset + header))
        offset += size
    return children if offset == end else None


def _find_child(data: bytes, start: int, end: int, name: str):
    children = _child_boxes(data, start, end)
    if children is None:
        return None
    for child in children:
        if child[0] == name:
            return child
    return None


def _duration_fields(data: bytes, box) -> bool:
    """mvhd/mdhd: version-aware timescale + duration, both > 0."""
    _name, _start, size, payload = box
    if size < 8 + 20 or payload + 20 > len(data):
        return False
    version = data[payload]
    if version == 1:
        if payload + 32 > len(data):
            return False
        timescale, duration = struct.unpack_from(">IQ", data, payload + 20)
    elif version == 0:
        timescale, duration = struct.unpack_from(">II", data, payload + 12)
    else:
        return False
    return timescale > 0 and duration > 0


def _valid_track(data: bytes, trak, mdat_payload: int,
                 file_size: int) -> Optional[str]:
    """Handler type ('vide'/'soun') for a structurally sound track."""
    _name, start, size, payload = trak
    mdia = _find_child(data, payload, start + size, "mdia")
    if not mdia:
        return None
    _n, mdia_start, mdia_size, mdia_payload = mdia
    mdia_end = mdia_start + mdia_size
    mdhd = _find_child(data, mdia_payload, mdia_end, "mdhd")
    hdlr = _find_child(data, mdia_payload, mdia_end, "hdlr")
    minf = _find_child(data, mdia_payload, mdia_end, "minf")
    if not mdhd or not _duration_fields(data, mdhd) or not hdlr or not minf:
        return None
    # hdlr payload: version/flags(4) + pre_defined(4) + handler(4).
    if hdlr[3] + 12 > len(data):
        return None
    handler = data[hdlr[3] + 8:hdlr[3] + 12]
    expected_entry = {b"vide": b"avc1", b"soun": b"mp4a"}.get(handler)
    if expected_entry is None:
        return None
    stbl = _find_child(data, minf[3], minf[1] + minf[2], "stbl")
    if not stbl:
        return None
    stbl_end = stbl[1] + stbl[2]
    stsd = _find_child(data, stbl[3], stbl_end, "stsd")
    stts = _find_child(data, stbl[3], stbl_end, "stts")
    stsz = _find_child(data, stbl[3], stbl_end, "stsz")
    offsets_box = (_find_child(data, stbl[3], stbl_end, "stco")
                   or _find_child(data, stbl[3], stbl_end, "co64"))
    if not stsd or not stts or not stsz or not offsets_box:
        return None
    # stsd: version/flags + entry_count, then the first sample
    # entry box. The codec must be exactly the MP4 pair Chromium is
    # promised (avc1 video, mp4a audio), never a renamed WebM/VP9.
    if stsd[3] + 16 > len(data):
        return None
    entry_count = struct.unpack_from(">I", data, stsd[3] + 4)[0]
    entry_size, entry_type = struct.unpack_from(">I4s", data, stsd[3] + 8)
    if entry_count < 1 or entry_type != expected_entry \
            or entry_size < 8 or stsd[3] + 8 + entry_size > stsd[1] + stsd[2]:
        return None
    # stts: at least one entry with samples and a nonzero delta.
    if stts[3] + 8 > len(data):
        return None
    stts_count = struct.unpack_from(">I", data, stts[3] + 4)[0]
    if stts_count < 1 or stts[3] + 8 + stts_count * 8 > stts[1] + stts[2]:
        return None
    total_samples = 0
    total_duration = 0
    for index in range(stts_count):
        count, delta = struct.unpack_from(
            ">II", data, stts[3] + 8 + index * 8)
        total_samples += count
        total_duration += count * delta
    if total_samples <= 0 or total_duration <= 0:
        return None
    # stsz: sample_count > 0 (and a table that fits when sizes vary).
    if stsz[3] + 12 > len(data):
        return None
    sample_size, sample_count = struct.unpack_from(
        ">II", data, stsz[3] + 4)
    if sample_count <= 0:
        return None
    if sample_size == 0 and \
            stsz[3] + 12 + sample_count * 4 > stsz[1] + stsz[2]:
        return None
    # Chunk offsets must land inside this file's mdat payload: an
    # offset table pointing elsewhere is exactly the kind of remux
    # Chromium rejects with a bare MEDIA_ERR_SRC_NOT_SUPPORTED.
    if offsets_box[3] + 8 > len(data):
        return None
    offset_count = struct.unpack_from(">I", data, offsets_box[3] + 4)[0]
    width = 8 if offsets_box[0] == "co64" else 4
    if offset_count < 1 or offsets_box[3] + 8 + offset_count * width \
            > offsets_box[1] + offsets_box[2]:
        return None
    fmt = ">Q" if width == 8 else ">I"
    for index in range(offset_count):
        offset = struct.unpack_from(
            fmt, data, offsets_box[3] + 8 + index * width)[0]
        if offset < mdat_payload or offset >= file_size:
            return None
    return handler.decode("ascii")


def valid_mp4(path: str) -> bool:
    """Structural proof a remuxed clip is the faststart H.264/AAC
    MP4 the Windows page is promised.

    FFmpeg exiting 0 is not enough, and neither was the old check
    (ftyp + the bytes 'moov' somewhere): a truncated, non-faststart,
    wrong-codec or bad-offset file passed it and Chromium answered
    with a generic code4. This parses the box tree instead: ftyp
    first, moov before a non-empty mdat, movie/track durations, one
    avc1 video track and one mp4a audio track whose sample tables
    and chunk offsets all land inside the file. The bundled minimal
    ffmpeg has no decoders/ffprobe, so structural validation here
    is the decode-adjacent gate; actual decode stays Chromium's.
    """
    try:
        file_size = os.path.getsize(path)
        if file_size <= 0:
            return False
        with open(path, "rb") as handle:
            top = []
            offset = 0
            while offset < file_size:
                box = _box_header(handle, offset, file_size)
                if box is None:
                    return False
                top.append(box)
                offset += box[2]
            if offset != file_size or not top or top[0][0] != "ftyp":
                return False
            moov = next((b for b in top if b[0] == "moov"), None)
            mdat = next((b for b in top if b[0] == "mdat"), None)
            if not moov or not mdat:
                return False
            # Faststart: metadata before media, so the element can
            # read duration/seek from the first range slice.
            if moov[1] > mdat[1] or mdat[2] <= (mdat[3] - mdat[1]):
                return False
            if moov[2] > 128 * 1024 * 1024:
                return False
            handle.seek(moov[1])
            data = handle.read(moov[2])
            if len(data) != moov[2]:
                return False
        # Rebase: moov payload inside `data` starts at its header.
        moov_local = ("moov", 0, moov[2], moov[3] - moov[1])
        children = _child_boxes(data, moov_local[3], moov_local[2])
        if children is None:
            return False
        mvhd = next((b for b in children if b[0] == "mvhd"), None)
        if not mvhd or not _duration_fields(data, mvhd):
            return False
        handlers = []
        for child in children:
            if child[0] == "trak":
                handler = _valid_track(data, child, mdat[3], file_size)
                if handler is None:
                    return False
                handlers.append(handler)
        return "vide" in handlers and "soun" in handlers
    except (OSError, struct.error, IndexError):
        return False


def _safe_key_part(value: Any, fallback: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "-", str(value or "")).strip("-")
    return cleaned[:64] or fallback


def cache_key(plan: Dict[str, Any]) -> str:
    """videoId + height + format ids. Never the signed URL: it
    rotates per extraction and must not leak into a file name."""
    video_id = _safe_key_part(plan.get("video_id") or plan.get("videoId"), "")
    if not video_id:
        seed = "%s|%s|%s" % (plan.get("title", ""), plan.get("height", 0),
                              plan.get("format_id", ""))
        video_id = "vid-" + hashlib.sha1(seed.encode("utf-8")).hexdigest()[:16]
    height = int(plan.get("height") or 0)
    formats = _safe_key_part(plan.get("format_id"), "remux")
    return "%s-%dp-%s" % (video_id, height, formats)


def cleanup_cache(directory: str, protect: Optional[str] = None) -> None:
    """Bound the cache and drop abandoned operation dirs.

    Best-effort: every failure is swallowed, cleanup must never
    break playback. The file about to be returned (``protect``) and
    anything touched within the in-use grace window are kept even
    past the bounds; a later run collects them.
    """
    now = time.time()
    protected = os.path.abspath(protect) if protect else ""
    try:
        entries = []
        for name in os.listdir(directory):
            path = os.path.join(directory, name)
            if name.endswith(".mp4") and os.path.isfile(path):
                entries.append((os.path.getmtime(path), path))
        entries.sort(reverse=True)
        for index, (mtime, path) in enumerate(entries):
            if os.path.abspath(path) == protected:
                continue
            if now - mtime < _IN_USE_GRACE:
                continue
            if index >= _MAX_CACHED or now - mtime > _CACHE_MAX_AGE:
                try:
                    os.remove(path)
                except OSError:
                    pass
        ops = os.path.join(directory, ".ops")
        if os.path.isdir(ops):
            for name in os.listdir(ops):
                path = os.path.join(ops, name)
                try:
                    if now - os.path.getmtime(path) > _OP_MAX_AGE:
                        shutil.rmtree(path, ignore_errors=True)
                except OSError:
                    pass
        # Stray partials outside an operation dir (older layouts).
        for name in os.listdir(directory):
            path = os.path.join(directory, name)
            try:
                if name.endswith(".part") and os.path.isfile(path) \
                        and now - os.path.getmtime(path) > _OP_MAX_AGE:
                    os.remove(path)
            except OSError:
                pass
    except OSError:
        pass


# ---------------------------------------------------------------------------
# Download + remux
# ---------------------------------------------------------------------------

class _RangeFallback(Exception):
    """Range download cannot be trusted for this URL (unsupported,
    refused, or no usable total): restart as a single plain GET."""


def _download_side(side: str, url: str, headers: Dict[str, Any], path: str,
                   report: Callable[[int, int], None],
                   cancelled: Optional[Callable[[], bool]],
                   opener) -> int:
    """Download one DASH side to ``path``; specific error per side.

    A ranged probe (first chunk) decides the strategy, because a
    HEAD is not trustworthy here -- edges that refuse HEAD can still
    serve GET. 206 with a Content-Range total means the rest is
    fetched as parallel Range chunks (8 workers, 4 MiB each) into a
    preallocated file at their offsets; a 200 answer means Range is
    unsupported and that very response is streamed sequentially
    into a restarted file; a refused/invalid ranged answer falls
    back to one plain GET, whose outcome decides the error. Every
    chunk is validated (206, exact Content-Range, exact length)
    and retried once on a network/invalid-response error; refusal
    statuses (401/403/404/410) are not retried per chunk.
    """
    label = "vídeo" if side == "video" else "áudio"
    unavailable = ("WINDOWS_VIDEO_STREAM_UNAVAILABLE" if side == "video"
                   else "WINDOWS_AUDIO_STREAM_UNAVAILABLE")
    base_headers = {str(k): str(v) for k, v in (headers or {}).items()}

    def check_cancelled():
        if cancelled and cancelled():
            raise _cancelled_error()

    def refused_error(status):
        return WindowsVideoError(
            "Stream de %s recusado pelo provedor (HTTP %d)" % (label, status),
            unavailable)

    def network_error(detail):
        return WindowsVideoError(
            "Falha de rede ao baixar o %s (%s)" % (label, detail),
            "NETWORK_ERROR")

    def make_request(range_header=None):
        request_headers = dict(base_headers)
        if range_header:
            request_headers["Range"] = range_header
        return urllib.request.Request(url, headers=request_headers)

    def header(response, name):
        try:
            value = response.headers.get(name)
            if value is None:
                value = response.headers.get(name.lower())
            return value
        except Exception:
            return None

    def status_of(response):
        status = getattr(response, "status", None)
        if status is None and hasattr(response, "getcode"):
            try:
                status = response.getcode()
            except Exception:
                status = None
        return int(status or 200)

    # Aggregated progress: per-chunk confirmed bytes summed under a
    # lock, so parallel workers report a monotonic total and a
    # retried chunk resets only its own contribution.
    progress_lock = threading.Lock()
    progress_parts = {}
    progress_total = [0]

    def set_progress(key, downloaded, total=None):
        with progress_lock:
            if total is not None:
                progress_total[0] = int(total or 0)
            progress_parts[key] = int(downloaded)
            # Report under the lock: concurrent workers must not
            # deliver a smaller sum after a larger one. The sink
            # must not call back into the download.
            report(sum(progress_parts.values()), progress_total[0])

    def reset_progress(total=0):
        with progress_lock:
            progress_parts.clear()
            progress_total[0] = int(total or 0)

    def read_exact(response, length, key):
        data = bytearray()
        while len(data) < length:
            check_cancelled()
            piece = response.read(min(256 * 1024, length - len(data) + 1))
            if not piece:
                raise ValueError("short chunk")
            data += piece
            if len(data) > length:
                raise ValueError("overlong chunk")
            set_progress(key, len(data))
        return bytes(data)

    def parse_content_range(response):
        match = re.match(
            r"bytes\s+(\d+)-(\d+)/(\d+|\*)",
            str(header(response, "Content-Range") or "").strip())
        if not match:
            return None
        total = None if match.group(3) == "*" else int(match.group(3))
        return int(match.group(1)), int(match.group(2)), total

    def single_stream(response=None):
        """Sequential download into a restarted (truncated) file."""
        reset_progress()
        downloaded = 0
        total = 0
        try:
            if response is None:
                check_cancelled()
                response = opener(make_request(), timeout=_DOWNLOAD_TIMEOUT)
            with response:
                status = status_of(response)
                if status in (401, 403, 404, 410):
                    raise refused_error(status)
                if status >= 400:
                    raise network_error("HTTP %d" % status)
                try:
                    total = int(header(response, "Content-Length") or 0)
                except (TypeError, ValueError):
                    total = 0
                with open(path, "wb") as handle:
                    while True:
                        check_cancelled()
                        chunk = response.read(256 * 1024)
                        if not chunk:
                            break
                        handle.write(chunk)
                        downloaded += len(chunk)
                        set_progress("single", downloaded, total)
        except WindowsVideoError:
            raise
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403, 404, 410):
                raise refused_error(exc.code)
            raise network_error("HTTP %d" % exc.code)
        except Exception as exc:
            raise network_error(type(exc).__name__)
        if total > 0 and downloaded != total:
            raise network_error("download truncado")
        return downloaded

    def fetch_chunk(start, end, total, write_at):
        """One Range chunk, retried once on network/invalid errors."""
        length = end - start + 1
        last_error = None
        for _attempt in range(2):
            check_cancelled()
            set_progress(start, 0, total)
            try:
                with opener(make_request("bytes=%d-%d" % (start, end)),
                            timeout=_DOWNLOAD_TIMEOUT) as response:
                    status = status_of(response)
                    if status == 200:
                        raise _RangeFallback()
                    if status in (401, 403, 404, 410):
                        raise _RangeFallback()
                    if status != 206:
                        raise ValueError("HTTP %d" % status)
                    if parse_content_range(response) != (start, end, total):
                        raise ValueError("Content-Range inválido")
                    declared = header(response, "Content-Length")
                    if declared is not None and int(declared) != length:
                        raise ValueError("Content-Length inválido")
                    data = read_exact(response, length, start)
                write_at(start, data)
                return length
            except (_RangeFallback, WindowsVideoError):
                raise
            except urllib.error.HTTPError as exc:
                if exc.code in (401, 403, 404, 410):
                    raise _RangeFallback()
                last_error = network_error("HTTP %d" % exc.code)
            except Exception as exc:
                last_error = network_error(type(exc).__name__)
        raise last_error or network_error("chunk")

    def parallel_stream(probe_response, first_range):
        _start, first_end, total = first_range
        if not total or total <= 0:
            raise _RangeFallback()
        chunk_size = _RANGE_CHUNK
        # Preallocate: chunk workers write at their offsets into
        # this file; success requires every chunk exact, so no
        # zero-filled hole can survive to the validation below.
        with open(path, "wb") as handle:
            handle.truncate(total)
        reset_progress(total)
        pending = [(start, min(start + chunk_size, total) - 1)
                   for start in range(0, total, chunk_size)]
        # One shared handle, writes serialized by a lock (network
        # stays parallel): several write handles on one file is
        # exactly what Windows sharing modes like to refuse. The
        # handle is closed before any single-stream restart.
        write_lock = threading.Lock()
        with open(path, "r+b") as handle:
            def write_at(start, data):
                with write_lock:
                    handle.seek(start)
                    handle.write(data)

            # The probe already holds the first chunk: use it
            # instead of wasting the transfer. If reading it fails,
            # the pool refetches that chunk (its retry).
            try:
                with probe_response:
                    declared = header(probe_response, "Content-Length")
                    if declared is not None \
                            and int(declared) != first_end + 1:
                        raise ValueError("Content-Length inválido")
                    data = read_exact(probe_response, first_end + 1, 0)
                write_at(0, data)
                pending = pending[1:]
            except WindowsVideoError:
                raise
            except Exception:
                set_progress(0, 0, total)
            if pending:
                errors = []
                with ThreadPoolExecutor(
                        max_workers=min(_RANGE_WORKERS,
                                        len(pending))) as pool:
                    futures = [pool.submit(fetch_chunk, start, end,
                                           total, write_at)
                               for start, end in pending]
                    for future in as_completed(futures):
                        error = future.exception()
                        if error is not None:
                            errors.append(error)
                            for other in futures:
                                other.cancel()
                for error in errors:
                    if isinstance(error, WindowsVideoError) \
                            and error.code == "CANCELLED":
                        raise error
                if any(isinstance(error, _RangeFallback)
                       for error in errors):
                    raise _RangeFallback()
                if errors:
                    raise errors[0]
        if os.path.getsize(path) != total:
            raise network_error("download truncado")
        set_progress("complete", 0, total)  # flush the final sum
        return total

    check_cancelled()
    downloaded = None
    probe = None
    probe_error = None
    for _attempt in range(2):
        try:
            candidate = opener(
                make_request("bytes=0-%d" % (_RANGE_CHUNK - 1)),
                timeout=_DOWNLOAD_TIMEOUT)
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403, 404, 410):
                probe_error = None
                break  # probe stays None: plain-GET fallback below
            probe_error = network_error("HTTP %d" % exc.code)
            continue
        except Exception as exc:
            probe_error = network_error(type(exc).__name__)
            continue
        if status_of(candidate) >= 500:
            candidate.close()
            probe_error = network_error("HTTP %d" % status_of(candidate))
            continue
        probe = candidate
        probe_error = None
        break
    if probe is None and probe_error is not None:
        raise probe_error
    if probe is None:
        # Ranged GET refused: a plain GET may still be served.
        downloaded = single_stream()
    else:
        status = status_of(probe)
        if status == 200:
            # Range unsupported: this is the full body; stream it
            # sequentially into the restarted file.
            downloaded = single_stream(probe)
        elif status in (401, 403, 404, 410):
            probe.close()
            downloaded = single_stream()
        elif status != 206:
            probe.close()
            raise network_error("HTTP %d" % status)
        else:
            first_range = parse_content_range(probe)
            if first_range is None or first_range[0] != 0 \
                    or first_range[2] is None \
                    or first_range[1] != min(_RANGE_CHUNK,
                                             first_range[2]) - 1:
                # No usable total/bounds: do not guess offsets.
                probe.close()
                downloaded = single_stream()
            else:
                try:
                    downloaded = parallel_stream(probe, first_range)
                except _RangeFallback:
                    check_cancelled()
                    downloaded = single_stream()
    if not downloaded or downloaded <= 0:
        raise WindowsVideoError("Download de %s vazio" % label, unavailable)
    # Both DASH sides are MP4-family files (ftyp box). An error page
    # or a manifest saved under a media name must not reach ffmpeg.
    try:
        with open(path, "rb") as handle:
            head = handle.read(12)
    except OSError:
        head = b""
    if b"ftyp" not in head:
        raise WindowsVideoError(
            "Stream de %s não é MP4" % label, unavailable)
    return downloaded


def _sanitize_ffmpeg_tail(text: str, op_dir: str) -> str:
    cleaned = re.sub(r"https?://[^\s\"'<>]+", "<url>", str(text or ""))
    if op_dir:
        cleaned = cleaned.replace(op_dir, "<op>")
        cleaned = cleaned.replace(op_dir.replace("\\", "/"), "<op>")
    lines = [line.strip() for line in cleaned.splitlines() if line.strip()]
    return " | ".join(lines[-6:])[:600]


def _no_window_kwargs(platform_name: Optional[str] = None) -> Dict[str, Any]:
    """Subprocess kwargs that keep a console child invisible.

    The host app is a GUI process with no console of its own, so a
    plain Popen of the console-subsystem ffmpeg.exe makes Windows
    allocate a visible Command Prompt showing the executable path
    (Davi, 0.6.3). CREATE_NO_WINDOW prevents the console entirely;
    the hidden STARTUPINFO is belt-and-braces for any window the
    child might still try to show. Same pattern auth.py already
    uses for icacls.
    """
    if (platform_name or sys.platform) != "win32":
        return {}
    kwargs: Dict[str, Any] = {
        "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
    }
    startupinfo = getattr(subprocess, "STARTUPINFO", None)
    if startupinfo is not None:
        info = startupinfo()
        info.dwFlags |= getattr(subprocess, "STARTF_USESHOWWINDOW", 0x1)
        info.wShowWindow = getattr(subprocess, "SW_HIDE", 0)
        kwargs["startupinfo"] = info
    return kwargs


def _run_ffmpeg(ffmpeg: str, video_path: str, audio_path: str,
                out_path: str, op_dir: str,
                cancelled: Optional[Callable[[], bool]],
                timeout: float) -> None:
    """Stream-copy remux only. No recode fallback: if the codecs
    cannot be copied into MP4, that is a selection bug to surface,
    not something to paper over with a slow transcode."""
    command = [ffmpeg, "-hide_banner", "-nostdin", "-y",
               "-i", video_path, "-i", audio_path,
               "-map", "0:v:0", "-map", "1:a:0",
               "-c:v", "copy", "-c:a", "copy",
               "-movflags", "+faststart", "-f", "mp4", out_path]
    stderr_path = os.path.join(op_dir, "ffmpeg.stderr")
    with open(stderr_path, "wb") as stderr_handle:
        try:
            process = subprocess.Popen(
                command, stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=stderr_handle,
                **_no_window_kwargs())
        except OSError as exc:
            raise WindowsVideoError(
                "Não foi possível executar o ffmpeg (%s)" % type(exc).__name__,
                "FFMPEG_UNAVAILABLE")
        deadline = time.monotonic() + max(1.0, float(timeout))
        failure = None
        while process.poll() is None:
            if cancelled and cancelled():
                failure = _cancelled_error()
                break
            if time.monotonic() > deadline:
                failure = WindowsVideoError(
                    "ffmpeg excedeu o tempo limite ao preparar o videoclipe",
                    "FFMPEG_TIMEOUT")
                break
            time.sleep(0.05)
        if failure is not None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
            raise failure
    if process.returncode != 0:
        tail = ""
        try:
            with open(stderr_path, "rb") as handle:
                handle.seek(0, os.SEEK_END)
                handle.seek(max(0, handle.tell() - 8192))
                tail = _sanitize_ffmpeg_tail(
                    handle.read().decode("utf-8", "replace"), op_dir)
        except OSError:
            pass
        raise WindowsVideoError(
            "ffmpeg falhou ao preparar o videoclipe (código %s)%s"
            % (process.returncode, (": " + tail) if tail else ""),
            "FFMPEG_REMUX_FAILED")


def _result(plan: Dict[str, Any], path: str, from_cache: bool) -> Dict[str, Any]:
    absolute = os.path.abspath(path)
    result = {
        "success": True,
        "url": Path(absolute).as_uri(),
        "filePath": absolute,
        "protocol": "local-file",
        "playback_ext": "mp4",
        "ext": "mp4",
        "container": "mp4",
        "mime_type": "video/mp4",
        "preparation": "ffmpeg-remux",
        "type": "video",
        "http_headers": {},
        "fromCache": bool(from_cache),
        "fileSize": os.path.getsize(absolute) if os.path.isfile(absolute) else 0,
    }
    for key in ("title", "duration", "format", "format_id", "height",
                "width", "fps", "vcodec", "acodec", "abr", "player_client",
                "extraction_attempts", "extraction_ms", "video_id"):
        if key in plan:
            result[key] = plan[key]
    result.setdefault("format", result.get("format_id", ""))
    return result


def _prepare_once(plan, directory, key, final_path, ffmpeg,
                  progress, cancelled, opener, timeout):
    if valid_mp4(final_path):
        try:
            os.utime(final_path, None)  # LRU touch for cleanup bounds
        except OSError:
            pass
        return _result(plan, final_path, from_cache=True)
    if cancelled and cancelled():
        raise _cancelled_error()
    if not ffmpeg:
        raise WindowsVideoError(
            "ffmpeg não encontrado para preparar o videoclipe",
            "FFMPEG_UNAVAILABLE")
    ops_dir = os.path.join(directory, ".ops")
    os.makedirs(ops_dir, exist_ok=True)
    op_dir = os.path.join(ops_dir, "%s-%s" % (key, uuid.uuid4().hex[:12]))
    os.makedirs(op_dir)
    # Aggregate progress across both sides; totals may be unknown
    # (0) until a side reports Content-Length.
    progress_state = {"video": (0, 0), "audio": (0, 0)}
    progress_lock = threading.Lock()

    def _report(side):
        def report(downloaded, total):
            if not progress:
                return
            with progress_lock:
                progress_state[side] = (downloaded, total)
                done = sum(item[0] for item in progress_state.values())
                expected = sum(item[1] for item in progress_state.values())
            try:
                progress(done, expected)
            except Exception:
                pass  # a broken progress sink must not kill playback
        return report

    try:
        video_path = os.path.join(op_dir, "video.part.mp4")
        audio_path = os.path.join(op_dir, "audio.part.m4a")
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [
                pool.submit(_download_side, "video", plan["video_url"],
                            plan.get("video_headers") or {}, video_path,
                            _report("video"), cancelled, opener),
                pool.submit(_download_side, "audio", plan["audio_url"],
                            plan.get("audio_headers") or {}, audio_path,
                            _report("audio"), cancelled, opener),
            ]
            errors = []
            for future in futures:
                try:
                    future.result()
                except BaseException as exc:  # keep the other side's error too
                    errors.append(exc)
            if errors:
                # Cancellation wins; otherwise the video side is the
                # more specific diagnosis for a clip that cannot play.
                for exc in errors:
                    if isinstance(exc, WindowsVideoError) and exc.code == "CANCELLED":
                        raise exc
                raise errors[0]
        out_path = os.path.join(op_dir, "out.part.mp4")
        _run_ffmpeg(ffmpeg, video_path, audio_path, out_path, op_dir,
                    cancelled, timeout)
        if not valid_mp4(out_path):
            raise WindowsVideoError(
                "ffmpeg produziu um MP4 inválido",
                "WINDOWS_MP4_INVALID_OUTPUT")
        if valid_mp4(final_path):
            # Another process prepared the same clip meanwhile; do
            # not overwrite a file the player may already have open.
            return _result(plan, final_path, from_cache=True)
        os.replace(out_path, final_path)  # atomic, same filesystem
        return _result(plan, final_path, from_cache=False)
    finally:
        shutil.rmtree(op_dir, ignore_errors=True)


# In-process dedupe: concurrent preparations of the same clip share
# one download+remux. Followers wait for the leader's outcome; only
# the leader's progress callback fires. A follower that cancels
# stops waiting without disturbing the leader, and if the leader
# itself was cancelled a still-interested follower retries as the
# new leader instead of inheriting someone else's cancellation.
_REGISTRY = {}
_REGISTRY_LOCK = threading.Lock()


def prepare_remux(plan: Dict[str, Any], progress=None, cancelled=None,
                  cache_directory: Optional[str] = None,
                  ffmpeg_path: Optional[str] = None,
                  opener=None, timeout: float = _FFMPEG_TIMEOUT
                  ) -> Dict[str, Any]:
    """Prepare (or reuse) the local MP4 for an ffmpeg-remux plan."""
    if not plan.get("video_url") or not plan.get("audio_url"):
        raise WindowsVideoError(
            "Plano de videoclipe incompleto", "WINDOWS_MP4_NOT_FOUND")
    directory = cache_dir(cache_directory)
    os.makedirs(directory, exist_ok=True)
    key = cache_key(plan)
    final_path = os.path.join(directory, key + ".mp4")
    registry_key = (os.path.abspath(directory), key)
    opener = opener or urllib.request.urlopen

    while True:
        with _REGISTRY_LOCK:
            entry = _REGISTRY.get(registry_key)
            if entry is None:
                entry = {"event": threading.Event(), "result": None,
                         "error": None}
                _REGISTRY[registry_key] = entry
                leader = True
            else:
                leader = False
        if leader:
            try:
                result = _prepare_once(
                    plan, directory, key, final_path,
                    find_ffmpeg(ffmpeg_path), progress, cancelled,
                    opener, timeout)
                entry["result"] = result
                cleanup_cache(directory, protect=final_path)
                return dict(result)
            except BaseException as exc:
                entry["error"] = exc
                cleanup_cache(directory)
                raise
            finally:
                with _REGISTRY_LOCK:
                    if _REGISTRY.get(registry_key) is entry:
                        del _REGISTRY[registry_key]
                entry["event"].set()
        # Follower: poll so its own cancellation is honoured.
        while not entry["event"].wait(0.05):
            if cancelled and cancelled():
                raise _cancelled_error()
        if entry["result"] is not None:
            return dict(entry["result"])
        error = entry["error"]
        if isinstance(error, WindowsVideoError) and error.code == "CANCELLED" \
                and not (cancelled and cancelled()):
            continue  # become the new leader
        if error is not None:
            raise error
        raise WindowsVideoError(
            "Preparação do videoclipe falhou", "FFMPEG_REMUX_FAILED")
