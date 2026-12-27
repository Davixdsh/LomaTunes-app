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
# Size caps per side: a clip side is bounded by the requested
# height and a song-length duration; an unbounded total (live
# stream, wrong URL, hostile Content-Length) must not fill the
# disk. Generous enough for a long 1080p clip / lossless-length
# audio, finite enough to stop a runaway download.
_MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024
_MAX_AUDIO_BYTES = 512 * 1024 * 1024
# Whole-preparation budget (both downloads + remux) when the
# caller does not impose one.
_PREPARE_DEADLINE = 900.0


class WindowsVideoError(Exception):
    """Preparation failure with a stable machine-readable code.

    http_status carries the CDN status when a download side was
    refused, so the recovery diagnostic in JS sees the real
    403/429/503 instead of httpStatus=0.
    """

    def __init__(self, message: str, code: str, http_status: int = 0):
        super().__init__(message)
        self.code = code
        self.http_status = int(http_status or 0)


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


_FFMPEG_VALIDATED = {}
_FFMPEG_VALIDATED_LOCK = threading.Lock()


def _ffmpeg_looks_executable(candidate: str) -> bool:
    """Cheap shape check before running anything: a real file,
    non-empty, executable, with a binary/script signature. A
    truncated installer payload or a text file named ffmpeg.exe
    must not be "found" and then fail as a remux error."""
    try:
        if not candidate or not os.path.isfile(candidate):
            return False
        if os.path.getsize(candidate) <= 0:
            return False
        if os.name != "nt" and not os.access(candidate, os.X_OK):
            return False
        with open(candidate, "rb") as handle:
            magic = handle.read(4)
    except OSError:
        return False
    if os.name == "nt":
        return magic[:2] == b"MZ"
    return magic[:2] == b"#!" or magic[:4] in (
        b"\x7fELF", b"\xfe\xed\xfa\xce", b"\xce\xfa\xed\xfe",
        b"\xfe\xed\xfa\xcf", b"\xcf\xfa\xed\xfe",
        b"\xca\xfe\xba\xbe")


def _validate_ffmpeg(candidate: str) -> bool:
    """Run ``-version`` once per (path, mtime, size): the binary
    must answer as ffmpeg, not merely exist. A wrong/corrupt
    binary is FFMPEG_UNAVAILABLE at discovery time, where the
    fallback muxed plan can still save the clip, instead of a
    cryptic remux failure after both sides downloaded."""
    if not _ffmpeg_looks_executable(candidate):
        return False
    try:
        stat = os.stat(candidate)
        key = (os.path.abspath(candidate), stat.st_mtime_ns,
               stat.st_size)
    except OSError:
        return False
    with _FFMPEG_VALIDATED_LOCK:
        cached = _FFMPEG_VALIDATED.get(key)
    if cached is not None:
        return cached
    valid = False
    try:
        completed = subprocess.run(
            [candidate, "-hide_banner", "-version"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, timeout=5,
            **_no_window_kwargs())
        output = (completed.stdout or b"").decode("utf-8", "replace")
        valid = completed.returncode == 0 and "ffmpeg version" in output
    except Exception:
        valid = False
    with _FFMPEG_VALIDATED_LOCK:
        if len(_FFMPEG_VALIDATED) > 16:
            _FFMPEG_VALIDATED.clear()
        _FFMPEG_VALIDATED[key] = valid
    return valid


def find_ffmpeg(explicit: Optional[str] = None) -> Optional[str]:
    """Locate a validated ffmpeg, or None.

    ``explicit`` is a test/dev override. Candidates are deduped
    (the host exe dir, argv[0] dir and cwd are often the same
    folder) and each must pass _validate_ffmpeg; an explicit or
    env override that does not validate is a broken install and
    reports unavailable instead of silently using another binary.
    """
    if explicit:
        return explicit if _validate_ffmpeg(explicit) else None
    seen = set()
    for candidate in _ffmpeg_candidates():
        absolute = os.path.abspath(candidate)
        if absolute in seen:
            continue
        seen.add(absolute)
        if _validate_ffmpeg(candidate):
            return candidate
    if os.environ.get("LOMATUNES_FFMPEG_PATH", "").strip():
        return None
    found = shutil.which("ffmpeg")
    return found if found and _validate_ffmpeg(found) else None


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


def _duration_seconds(data: bytes, box) -> float:
    """mvhd/mdhd duration in seconds, or 0 when malformed."""
    _name, _start, size, payload = box
    if size < 8 + 20 or payload + 20 > len(data):
        return 0.0
    version = data[payload]
    if version == 1:
        if payload + 32 > len(data):
            return 0.0
        timescale, duration = struct.unpack_from(">IQ", data, payload + 20)
    elif version == 0:
        timescale, duration = struct.unpack_from(">II", data, payload + 12)
    else:
        return 0.0
    if timescale <= 0 or duration <= 0:
        return 0.0
    return duration / timescale


def _duration_fields(data: bytes, box) -> bool:
    return _duration_seconds(data, box) > 0


def _entry_has_child(data: bytes, entry_start: int, entry_size: int,
                     fixed_bytes: int, child_name: bytes) -> bool:
    """avcC inside avc1 / esds inside mp4a, as a tiling child box
    after the sample entry's fixed fields. An entry without its
    codec configuration is exactly what Chromium rejects while a
    box-name scan still calls the file valid."""
    offset = entry_start + 8 + fixed_bytes
    end = entry_start + entry_size
    if offset > end:
        return False
    while offset < end:
        if end - offset < 8:
            return False
        size, box_type = struct.unpack_from(">I4s", data, offset)
        if size < 8 or offset + size > end:
            return False
        if box_type == child_name:
            return size > 8
        offset += size
    return False


def _valid_track(data: bytes, trak, mdat_start: int, mdat_end: int,
                 mdat_bytes: int) -> Optional[Dict[str, Any]]:
    """Track info for a structurally sound track, or None.

    Beyond presence: stts sample count must equal stsz count, stts
    duration must agree with mdhd, sample sizes must fit inside
    mdat (a truncated remux whose moov survived fails here), stsc
    must account for every sample across the chunk offsets, chunk
    offsets increase inside mdat, the sample entry carries its
    codec configuration (avcC/esds), and a video track's tkhd
    dimensions are real.
    """
    _name, start, size, payload = trak
    trak_end = start + size
    mdia = _find_child(data, payload, trak_end, "mdia")
    if not mdia:
        return None
    _n, mdia_start, mdia_size, mdia_payload = mdia
    mdia_end = mdia_start + mdia_size
    mdhd = _find_child(data, mdia_payload, mdia_end, "mdhd")
    hdlr = _find_child(data, mdia_payload, mdia_end, "hdlr")
    minf = _find_child(data, mdia_payload, mdia_end, "minf")
    track_duration = _duration_seconds(data, mdhd) if mdhd else 0.0
    if not mdhd or track_duration <= 0 or not hdlr or not minf:
        return None
    # hdlr payload: version/flags(4) + pre_defined(4) + handler(4).
    if hdlr[3] + 12 > len(data):
        return None
    handler = data[hdlr[3] + 8:hdlr[3] + 12]
    expected_entry = {b"vide": b"avc1", b"soun": b"mp4a"}.get(handler)
    if expected_entry is None:
        return None
    width = height = 0
    tkhd = _find_child(data, payload, trak_end, "tkhd")
    if handler == b"vide":
        if not tkhd or tkhd[3] + 8 > len(data):
            return None
        # tkhd ends with width/height as 16.16 fixed point.
        tkhd_end = tkhd[1] + tkhd[2]
        if tkhd_end - tkhd[3] < 8:
            return None
        width, height = struct.unpack_from(">II", data, tkhd_end - 8)
        width >>= 16
        height >>= 16
        if width <= 0 or height <= 0:
            return None
    stbl = _find_child(data, minf[3], minf[1] + minf[2], "stbl")
    if not stbl:
        return None
    stbl_end = stbl[1] + stbl[2]
    stsd = _find_child(data, stbl[3], stbl_end, "stsd")
    stts = _find_child(data, stbl[3], stbl_end, "stts")
    stsc = _find_child(data, stbl[3], stbl_end, "stsc")
    stsz = _find_child(data, stbl[3], stbl_end, "stsz")
    offsets_box = (_find_child(data, stbl[3], stbl_end, "stco")
                   or _find_child(data, stbl[3], stbl_end, "co64"))
    if not stsd or not stts or not stsc or not stsz or not offsets_box:
        return None
    # stsd: version/flags + entry_count, then the first sample
    # entry box. The codec must be exactly the MP4 pair Chromium is
    # promised (avc1 video, mp4a audio), never a renamed WebM/VP9,
    # and it must carry avcC/esds after its fixed fields (78 bytes
    # for a visual entry, 28 for a version-0 audio entry; some
    # muxers write the 36-byte QuickTime audio entry).
    if stsd[3] + 16 > len(data):
        return None
    entry_count = struct.unpack_from(">I", data, stsd[3] + 4)[0]
    entry_start = stsd[3] + 8
    entry_size, entry_type = struct.unpack_from(">I4s", data, entry_start)
    if entry_count < 1 or entry_type != expected_entry \
            or entry_size < 8 or entry_start + entry_size > stsd[1] + stsd[2]:
        return None
    if handler == b"vide":
        if not _entry_has_child(data, entry_start, entry_size, 78, b"avcC"):
            return None
    elif not (_entry_has_child(data, entry_start, entry_size, 28, b"esds")
              or _entry_has_child(data, entry_start, entry_size, 36,
                                  b"esds")):
        return None
    # stts: entries with samples and nonzero deltas, agreeing with
    # mdhd duration (edit lists can shift a track a little, not a
    # lot: a truncated track disagrees by its missing tail).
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
        if count <= 0 or delta <= 0:
            return None
        total_samples += count
        total_duration += count * delta
    if total_samples <= 0 or total_duration <= 0:
        return None
    mdhd_timescale = 0
    version = data[mdhd[3]]
    if version == 1:
        mdhd_timescale = struct.unpack_from(">I", data, mdhd[3] + 20)[0]
    elif version == 0:
        mdhd_timescale = struct.unpack_from(">I", data, mdhd[3] + 12)[0]
    if mdhd_timescale > 0:
        stts_seconds = total_duration / mdhd_timescale
        if abs(stts_seconds - track_duration) > max(
                2.0, track_duration * 0.05):
            return None
    # stsz: same sample count as stts, and the samples must fit in
    # mdat -- the truncated-file check a moov scan cannot make.
    if stsz[3] + 12 > len(data):
        return None
    sample_size, sample_count = struct.unpack_from(
        ">II", data, stsz[3] + 4)
    if sample_count <= 0 or sample_count != total_samples:
        return None
    if sample_size > 0:
        samples_bytes = sample_size * sample_count
    else:
        if stsz[3] + 12 + sample_count * 4 > stsz[1] + stsz[2]:
            return None
        samples_bytes = sum(struct.unpack_from(
            ">%dI" % sample_count, data, stsz[3] + 12))
    if samples_bytes <= 0 or samples_bytes > mdat_bytes:
        return None
    # Chunk offsets must land inside mdat and increase: an offset
    # table pointing elsewhere is exactly the kind of remux
    # Chromium rejects with a bare MEDIA_ERR_SRC_NOT_SUPPORTED.
    if offsets_box[3] + 8 > len(data):
        return None
    offset_count = struct.unpack_from(">I", data, offsets_box[3] + 4)[0]
    offset_width = 8 if offsets_box[0] == "co64" else 4
    if offset_count < 1 or offsets_box[3] + 8 + offset_count * offset_width \
            > offsets_box[1] + offsets_box[2]:
        return None
    fmt = ">Q" if offset_width == 8 else ">I"
    offsets = [struct.unpack_from(
        fmt, data, offsets_box[3] + 8 + index * offset_width)[0]
        for index in range(offset_count)]
    if any(offset < mdat_start or offset >= mdat_end
           for offset in offsets):
        return None
    if offsets != sorted(offsets) or len(set(offsets)) != len(offsets):
        return None
    # stsc: samples-per-chunk runs must account for every sample
    # across exactly the chunk offsets above.
    if stsc[3] + 8 > len(data):
        return None
    stsc_count = struct.unpack_from(">I", data, stsc[3] + 4)[0]
    if stsc_count < 1 or stsc[3] + 8 + stsc_count * 12 > stsc[1] + stsc[2]:
        return None
    runs = [struct.unpack_from(">III", data, stsc[3] + 8 + index * 12)
            for index in range(stsc_count)]
    accounted = 0
    for index, (first_chunk, per_chunk, _desc) in enumerate(runs):
        if first_chunk < 1 or per_chunk < 1:
            return None
        next_first = (runs[index + 1][0] if index + 1 < len(runs)
                      else offset_count + 1)
        if next_first <= first_chunk or next_first > offset_count + 1:
            return None
        accounted += (next_first - first_chunk) * per_chunk
    if runs[0][0] != 1 or accounted != sample_count:
        return None
    return {"handler": handler.decode("ascii"),
            "duration": track_duration,
            "width": width, "height": height,
            "samples": sample_count}


def mp4_info(path: str) -> Optional[Dict[str, Any]]:
    """Structural proof + identity of a remuxed clip, or None.

    FFmpeg exiting 0 is not enough, and neither was the old check
    (ftyp + the bytes 'moov' somewhere): a truncated, non-faststart,
    wrong-codec or bad-offset file passed it and Chromium answered
    with a generic code4. This parses the box tree instead: known
    ftyp brand first, exactly one moov before non-empty mdat,
    movie/track durations agreeing with each other, one avc1 video
    track (avcC, real tkhd dimensions) and one mp4a audio track
    (esds) whose sample tables are mutually consistent, fit inside
    mdat, and whose chunk offsets land inside mdat. The bundled
    minimal ffmpeg has no decoders/ffprobe, so structural
    validation here is the decode-adjacent gate; actual decode
    stays Chromium's. The returned duration/dimensions let the
    cache prove a hit is this clip, not a truncated or different
    file under the same name.
    """
    try:
        file_size = os.path.getsize(path)
        if file_size <= 0:
            return None
        with open(path, "rb") as handle:
            top = []
            offset = 0
            while offset < file_size:
                box = _box_header(handle, offset, file_size)
                if box is None:
                    return None
                top.append(box)
                offset += box[2]
            if offset != file_size or not top or top[0][0] != "ftyp":
                return None
            ftyp = top[0]
            if ftyp[2] < 16:
                return None
            handle.seek(ftyp[3])
            brand = handle.read(4)
            if brand not in (b"isom", b"iso2", b"iso5", b"iso6",
                             b"avc1", b"mp41", b"mp42", b"dash",
                             b"M4V ", b"M4A "):
                return None
            moovs = [b for b in top if b[0] == "moov"]
            mdats = [b for b in top if b[0] == "mdat"]
            if len(moovs) != 1 or not mdats:
                return None
            moov = moovs[0]
            # Faststart: metadata before media, so the element can
            # read duration/seek from the first range slice.
            if moov[1] > mdats[0][1]:
                return None
            mdat_bytes = sum(b[2] - (b[3] - b[1]) for b in mdats)
            if mdat_bytes <= 0 or moov[2] > 128 * 1024 * 1024:
                return None
            handle.seek(moov[1])
            data = handle.read(moov[2])
            if len(data) != moov[2]:
                return None
        # Rebase: moov payload inside `data` starts at its header.
        moov_local = ("moov", 0, moov[2], moov[3] - moov[1])
        children = _child_boxes(data, moov_local[3], moov_local[2])
        if children is None:
            return None
        mvhd = next((b for b in children if b[0] == "mvhd"), None)
        movie_duration = _duration_seconds(data, mvhd) if mvhd else 0.0
        if movie_duration <= 0:
            return None
        tracks = []
        for child in children:
            if child[0] == "trak":
                track = _valid_track(
                    data, child, mdats[0][3],
                    mdats[-1][1] + mdats[-1][2], mdat_bytes)
                if track is None:
                    return None
                # Track and movie durations agree within edit-list
                # slack; a truncated track disagrees by its tail.
                if abs(track["duration"] - movie_duration) > max(
                        2.0, movie_duration * 0.05):
                    return None
                tracks.append(track)
        handlers = [track["handler"] for track in tracks]
        if handlers.count("vide") != 1 or handlers.count("soun") != 1:
            return None
        video = next(t for t in tracks if t["handler"] == "vide")
        return {"duration": movie_duration,
                "width": video["width"], "height": video["height"],
                "fileSize": file_size}
    except (OSError, struct.error, IndexError, OverflowError):
        return None


def valid_mp4(path: str) -> bool:
    return mp4_info(path) is not None


def _safe_key_part(value: Any, fallback: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "-", str(value or "")).strip("-")
    return cleaned[:64] or fallback


def cache_key(plan: Dict[str, Any]) -> str:
    """videoId + dimensions + duration + format ids.

    Never the signed URL: it rotates per extraction and must not
    leak into a file name. Duration and width are part of the
    identity so a same-height file for a different cut (or a
    portrait/landscape pair at one height) can never be served as
    this clip; _cache_matches then proves the file on disk really
    has that duration/dimensions before reuse.
    """
    video_id = _safe_key_part(plan.get("video_id") or plan.get("videoId"), "")
    if not video_id:
        seed = "%s|%s|%s" % (plan.get("title", ""), plan.get("height", 0),
                              plan.get("format_id", ""))
        video_id = "vid-" + hashlib.sha1(seed.encode("utf-8")).hexdigest()[:16]
    height = int(plan.get("height") or 0)
    width = int(plan.get("width") or 0)
    duration = int(plan.get("duration") or 0)
    formats = _safe_key_part(plan.get("format_id"), "remux")
    return "%s-%dx%d-%ds-%s" % (video_id, width, height, duration, formats)


def _cache_matches(plan: Dict[str, Any], path: str) -> bool:
    """A cache hit must be this clip: structurally valid, with the
    plan's duration (within container slack) and dimensions. A
    truncated remux that kept its moov, or another clip's file
    under this name, is reprepared instead of played."""
    info = mp4_info(path)
    if info is None:
        return False
    duration = float(plan.get("duration") or 0)
    if duration > 0 and abs(info["duration"] - duration) > max(
            2.0, duration * 0.02):
        return False
    width = int(plan.get("width") or 0)
    height = int(plan.get("height") or 0)
    if width and info["width"] and info["width"] != width:
        return False
    if height and info["height"] and info["height"] != height:
        return False
    return True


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

class _ChunkHttpError(Exception):
    def __init__(self, status, retry_after=None):
        super().__init__("HTTP %d" % status)
        self.status = int(status or 0)
        self.retry_after = retry_after


def _retry_after(exc):
    try:
        return exc.headers.get("Retry-After")
    except Exception:
        return None


class _RangeFallback(Exception):
    """Range download cannot be trusted for this URL (unsupported,
    refused, or no usable total): restart as a single plain GET."""


def _download_side(side: str, url: str, headers: Dict[str, Any], path: str,
                   report: Callable[[int, int], None],
                   cancelled: Optional[Callable[[], bool]],
                   opener, deadline: Optional[float] = None,
                   max_bytes: Optional[int] = None) -> int:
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
    and retried with backoff on a network/invalid-response error
    (Retry-After honoured, capped); refusal statuses
    (401/403/404/410) are not retried per chunk. The side is
    size-capped and deadline-bound: neither a huge declared total
    nor a trickling connection can run forever.
    """
    label = "vídeo" if side == "video" else "áudio"
    unavailable = ("WINDOWS_VIDEO_STREAM_UNAVAILABLE" if side == "video"
                   else "WINDOWS_AUDIO_STREAM_UNAVAILABLE")
    base_headers = {str(k): str(v) for k, v in (headers or {}).items()}
    if max_bytes is None:
        max_bytes = _MAX_VIDEO_BYTES if side == "video" else _MAX_AUDIO_BYTES
    abort = threading.Event()

    def check_cancelled():
        if cancelled and cancelled():
            abort.set()
            raise _cancelled_error()
        if deadline is not None and time.monotonic() > deadline:
            abort.set()
            raise WindowsVideoError(
                "Download do %s excedeu o tempo limite" % label,
                "NETWORK_ERROR")

    def refused_error(status):
        return WindowsVideoError(
            "Stream de %s recusado pelo provedor (HTTP %d)" % (label, status),
            unavailable, http_status=int(status or 0))

    def network_error(detail, status=0):
        return WindowsVideoError(
            "Falha de rede ao baixar o %s (%s)" % (label, detail),
            "NETWORK_ERROR", http_status=int(status or 0))

    def too_large_error(total):
        return WindowsVideoError(
            "Stream de %s excede o tamanho máximo (%d bytes)"
            % (label, int(total or 0)), unavailable)

    def backoff(attempt, retry_after=None):
        """Sleep between retries, honouring cancel/deadline and a
        capped Retry-After. Immediate retries against a 429/503
        edge only deepen the throttle."""
        delay = min(4.0, 0.4 * (2 ** attempt))
        try:
            if retry_after is not None:
                delay = max(delay, min(5.0, float(retry_after)))
        except (TypeError, ValueError):
            pass
        end = time.monotonic() + delay
        while time.monotonic() < end:
            check_cancelled()
            if abort.is_set():
                raise network_error("abortado")
            time.sleep(min(0.05, end - time.monotonic()))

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

    def _opener_timeout():
        if deadline is None:
            return _DOWNLOAD_TIMEOUT
        return max(1.0, min(float(_DOWNLOAD_TIMEOUT),
                            deadline - time.monotonic()))

    def single_stream(response=None):
        """Sequential download into a restarted (truncated) file."""
        reset_progress()
        downloaded = 0
        total = 0
        try:
            if response is None:
                check_cancelled()
                response = opener(make_request(),
                                  timeout=_opener_timeout())
            with response:
                status = status_of(response)
                if status in (401, 403, 404, 410):
                    raise refused_error(status)
                if status >= 400:
                    raise network_error("HTTP %d" % status, status)
                try:
                    total = int(header(response, "Content-Length") or 0)
                except (TypeError, ValueError):
                    total = 0
                if total > max_bytes:
                    raise too_large_error(total)
                with open(path, "wb") as handle:
                    while True:
                        check_cancelled()
                        chunk = response.read(256 * 1024)
                        if not chunk:
                            break
                        downloaded += len(chunk)
                        if downloaded > max_bytes:
                            raise too_large_error(downloaded)
                        handle.write(chunk)
                        set_progress("single", downloaded, total)
        except WindowsVideoError:
            raise
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403, 404, 410):
                raise refused_error(exc.code)
            raise network_error("HTTP %d" % exc.code, exc.code)
        except Exception as exc:
            raise network_error(type(exc).__name__)
        if total > 0 and downloaded != total:
            raise network_error("download truncado")
        return downloaded

    def fetch_chunk(start, end, total, write_at):
        """One Range chunk, retried with backoff on network,
        throttling (429/5xx) or invalid-response errors."""
        length = end - start + 1
        last_error = None
        for attempt in range(3):
            check_cancelled()
            if abort.is_set():
                raise last_error or network_error("abortado")
            set_progress(start, 0, total)
            try:
                with opener(make_request("bytes=%d-%d" % (start, end)),
                            timeout=_opener_timeout()) as response:
                    status = status_of(response)
                    if status == 200:
                        raise _RangeFallback()
                    if status in (401, 403, 404, 410):
                        raise _RangeFallback()
                    if status != 206:
                        raise _ChunkHttpError(status, header(
                            response, "Retry-After"))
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
            except _ChunkHttpError as exc:
                last_error = network_error("HTTP %d" % exc.status,
                                           exc.status)
                if attempt < 2:
                    backoff(attempt, exc.retry_after)
            except urllib.error.HTTPError as exc:
                if exc.code in (401, 403, 404, 410):
                    raise _RangeFallback()
                last_error = network_error("HTTP %d" % exc.code, exc.code)
                if attempt < 2:
                    backoff(attempt, _retry_after(exc))
            except Exception as exc:
                last_error = network_error(type(exc).__name__)
                if attempt < 2:
                    backoff(attempt)
        raise last_error or network_error("chunk")

    def parallel_stream(probe_response, first_range):
        _start, first_end, total = first_range
        if not total or total <= 0:
            raise _RangeFallback()
        if total > max_bytes:
            raise too_large_error(total)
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
                            # Stop sibling chunks retrying against
                            # a side that already failed/cancelled.
                            abort.set()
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
    for attempt in range(3):
        check_cancelled()
        try:
            candidate = opener(
                make_request("bytes=0-%d" % (_RANGE_CHUNK - 1)),
                timeout=_opener_timeout())
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403, 404, 410):
                probe_error = None
                break  # probe stays None: plain-GET fallback below
            probe_error = network_error("HTTP %d" % exc.code, exc.code)
            if attempt < 2:
                backoff(attempt, _retry_after(exc))
            continue
        except WindowsVideoError:
            raise
        except Exception as exc:
            probe_error = network_error(type(exc).__name__)
            if attempt < 2:
                backoff(attempt)
            continue
        if status_of(candidate) == 429 or status_of(candidate) >= 500:
            status = status_of(candidate)
            retry_after = header(candidate, "Retry-After")
            candidate.close()
            probe_error = network_error("HTTP %d" % status, status)
            if attempt < 2:
                backoff(attempt, retry_after)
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
            raise network_error("HTTP %d" % status, status)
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
    not something to paper over with a slow transcode.

    Sync: the two DASH sides carry independent start timestamps
    (edit lists / priming samples), so genpts + avoid_negative_ts
    rebase both to a common zero instead of letting the muxer
    keep an offset that plays as lip-sync drift; max_muxing_queue
    keeps a burst of one side from aborting the copy. loglevel
    error keeps stderr to the sanitized failure tail.
    """
    command = [ffmpeg, "-hide_banner", "-loglevel", "error",
               "-nostdin", "-y",
               "-fflags", "+genpts", "-i", video_path,
               "-fflags", "+genpts", "-i", audio_path,
               "-map", "0:v:0", "-map", "1:a:0",
               "-c:v", "copy", "-c:a", "copy",
               "-avoid_negative_ts", "make_zero",
               "-max_muxing_queue_size", "1024",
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


def _prepare_once(plan, directory, key, final_path, ffmpeg_path,
                  progress, cancelled, opener, timeout,
                  deadline=None):
    if _cache_matches(plan, final_path):
        try:
            os.utime(final_path, None)  # LRU touch for cleanup bounds
        except OSError:
            pass
        return _result(plan, final_path, from_cache=True)
    if cancelled and cancelled():
        raise _cancelled_error()
    if deadline is not None and time.monotonic() > deadline:
        raise WindowsVideoError(
            "Preparação do videoclipe excedeu o tempo limite",
            "FFMPEG_TIMEOUT")
    # ffmpeg is discovered/validated only on a cache miss: a valid
    # cached clip plays even if the binary later broke, and the
    # -version validation never delays a cache hit.
    ffmpeg = find_ffmpeg(ffmpeg_path)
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
                            _report("video"), cancelled, opener,
                            deadline=deadline),
                pool.submit(_download_side, "audio", plan["audio_url"],
                            plan.get("audio_headers") or {}, audio_path,
                            _report("audio"), cancelled, opener,
                            deadline=deadline),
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
        ffmpeg_timeout = timeout
        if deadline is not None:
            ffmpeg_timeout = min(
                float(timeout), max(1.0, deadline - time.monotonic()))
        _run_ffmpeg(ffmpeg, video_path, audio_path, out_path, op_dir,
                    cancelled, ffmpeg_timeout)
        if not _cache_matches(plan, out_path):
            raise WindowsVideoError(
                "ffmpeg produziu um MP4 inválido",
                "WINDOWS_MP4_INVALID_OUTPUT")
        if _cache_matches(plan, final_path):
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


def _clone_leader_error(error):
    """A follower gets its own copy of the leader's failure.

    Raising the leader's exception object in another thread shares
    its traceback and lets one caller's mutation (stream.py stamps
    extraction attempts onto it) leak into the other's error.
    """
    if isinstance(error, WindowsVideoError):
        clone = WindowsVideoError(
            str(error), error.code,
            http_status=getattr(error, "http_status", 0))
        attempts = getattr(error, "attempts", None)
        if attempts:
            clone.attempts = list(attempts)
        return clone
    return WindowsVideoError(
        "Preparação do videoclipe falhou", "FFMPEG_REMUX_FAILED")


def prepare_remux(plan: Dict[str, Any], progress=None, cancelled=None,
                  cache_directory: Optional[str] = None,
                  ffmpeg_path: Optional[str] = None,
                  opener=None, timeout: float = _FFMPEG_TIMEOUT,
                  deadline: Optional[float] = None
                  ) -> Dict[str, Any]:
    """Prepare (or reuse) the local MP4 for an ffmpeg-remux plan.

    ``deadline`` is an absolute monotonic bound for the whole
    preparation (downloads + remux, and a follower's wait); the
    default bounds it to _PREPARE_DEADLINE from entry.
    """
    if not plan.get("video_url") or not plan.get("audio_url"):
        raise WindowsVideoError(
            "Plano de videoclipe incompleto", "WINDOWS_MP4_NOT_FOUND")
    directory = cache_dir(cache_directory)
    os.makedirs(directory, exist_ok=True)
    key = cache_key(plan)
    final_path = os.path.join(directory, key + ".mp4")
    registry_key = (os.path.abspath(directory), key)
    opener = opener or urllib.request.urlopen
    if deadline is None:
        deadline = time.monotonic() + _PREPARE_DEADLINE
    leader_rounds = 0
    follower_retries = 0

    while True:
        with _REGISTRY_LOCK:
            entry = _REGISTRY.get(registry_key)
            if entry is None:
                entry = {"event": threading.Event(), "result": None,
                         "error": None, "ffmpeg_path": ffmpeg_path,
                         "format_id": str(plan.get("format_id") or "")}
                _REGISTRY[registry_key] = entry
                leader = True
            else:
                leader = False
        if leader:
            leader_rounds += 1
            try:
                result = _prepare_once(
                    plan, directory, key, final_path,
                    ffmpeg_path, progress, cancelled,
                    opener, timeout, deadline=deadline)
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
        # Follower: poll so its own cancellation/deadline is honoured
        # without disturbing the leader.
        while not entry["event"].wait(0.05):
            if cancelled and cancelled():
                raise _cancelled_error()
            if time.monotonic() > deadline:
                raise WindowsVideoError(
                    "Preparação do videoclipe excedeu o tempo limite",
                    "FFMPEG_TIMEOUT")
        if entry["result"] is not None:
            result = dict(entry["result"])
            if isinstance(result.get("extraction_attempts"), list):
                result["extraction_attempts"] = list(
                    result["extraction_attempts"])
            return result
        error = entry["error"]
        # Retry as the new leader instead of inheriting a failure
        # that was specific to the leader: its cancellation, its
        # ffmpeg path (this caller may have a working one), or a
        # different format identity under a colliding cache key.
        # Bounded rounds keep a deterministic failure from looping.
        leader_specific = (
            (isinstance(error, WindowsVideoError)
             and error.code == "CANCELLED"
             and not (cancelled and cancelled()))
            or (isinstance(error, WindowsVideoError)
                and error.code == "FFMPEG_UNAVAILABLE"
                and entry.get("ffmpeg_path") != ffmpeg_path)
            or entry.get("format_id") != str(plan.get("format_id") or ""))
        if leader_specific and leader_rounds < 2 \
                and follower_retries < 3 \
                and time.monotonic() <= deadline:
            follower_retries += 1
            continue
        if error is not None:
            raise _clone_leader_error(error)
        raise WindowsVideoError(
            "Preparação do videoclipe falhou", "FFMPEG_REMUX_FAILED")
