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
import errno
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

from . import innertube as _innertube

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
_FFMPEG_TIMEOUT = 180
# The CDN throttles a single connection hard (measured ~100 s for a
# 79 MB clip), so a side whose length is known is fetched as
# parallel Range chunks written at their offsets. Workers/chunk
# are sized for the aggregate, not one side: two sides in parallel
# at 8 workers x 4 MiB was 16 CDN connections and ~64 MiB of chunk
# buffers -- antibot pressure and memory for no extra throughput.
# 4 workers x 2 MiB per side, chunk bodies streamed to disk in
# 256 KiB pieces, and a process-wide semaphore caps concurrent
# CDN fetches across sides and preparations alike.
_RANGE_WORKERS = 4
_RANGE_CHUNK = 2 * 1024 * 1024
_CDN_SEMAPHORE = threading.BoundedSemaphore(6)
# Size caps per side: a clip side is bounded by the requested
# height and a song-length duration; an unbounded total (live
# stream, wrong URL, hostile Content-Length) must not fill the
# disk. Generous enough for a long 1080p clip / lossless-length
# audio, finite enough to stop a runaway download.
_MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024
_MAX_AUDIO_BYTES = 512 * 1024 * 1024
# Whole-preparation budget (both downloads + remux) when the
# caller does not impose one. stream.py imposes a much shorter
# soft budget when a validated muxed fallback exists; this is the
# hard bound with no fallback, not a 900 s flip stall.
_PREPARE_DEADLINE = 240.0
# Cache-key/parameter version: bump when preparation parameters
# (ffmpeg flags, validation, ranking identity) change what a
# cached file means, so an old file is never served under new
# rules.
_CACHE_PARAMS_VERSION = 2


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


def is_disk_full(exc: BaseException) -> bool:
    """ENOSPC / Windows ERROR_DISK_FULL, however it was wrapped."""
    if isinstance(exc, OSError):
        if exc.errno == errno.ENOSPC:
            return True
        if getattr(exc, "winerror", None) in (112, 39):
            return True
    return False


def _disk_full_error(what: str = "videoclipe") -> WindowsVideoError:
    # Disk full is storage, not network: classifying it as a
    # network failure sent the recovery ladder re-extracting and
    # re-downloading into the same full disk.
    return WindowsVideoError(
        "Sem espaço em disco para preparar o %s" % what, "DISK_FULL")


# Cache files handed to the player in this process. Cleanup must
# never delete a clip that is playing/paused, however old its
# mtime is: the in-use grace window alone lost a clip paused for
# over an hour. Entries expire after 12 h without a hand-out.
_IN_USE = {}
_IN_USE_LOCK = threading.Lock()
_IN_USE_TTL = 12 * 3600


def mark_cache_in_use(path: str) -> None:
    if path:
        with _IN_USE_LOCK:
            _IN_USE[os.path.abspath(path)] = time.time()


def _in_use_paths():
    now = time.time()
    with _IN_USE_LOCK:
        stale = [path for path, at in _IN_USE.items()
                 if now - at > _IN_USE_TTL]
        for path in stale:
            del _IN_USE[path]
        return set(_IN_USE)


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


def _ffmpeg_component_present(output: str, names, bare: bool = False) -> bool:
    """A component name in a -muxers/-demuxers/-protocols listing.

    Muxer/demuxer lines are ``flags name description``: only the
    name column counts, never the description (substring matching
    would let "mp4" inside a description pass for a binary without
    the mp4 muxer); comma-joined demuxer aliases count individually.
    Protocol lines are a bare name (``bare=True``): only a
    single-token line counts, because the listing header itself is
    "Supported file protocols:" -- matching its second token made
    the file-protocol check vacuous for every binary.
    """
    wanted = set(names)
    for line in output.splitlines():
        parts = line.split()
        if bare:
            if len(parts) != 1:
                continue
            candidates = parts
        elif len(parts) == 1:
            candidates = parts
        elif len(parts) >= 2:
            candidates = parts[1:2]
        else:
            continue
        for part in candidates:
            if wanted.intersection(part.split(",")):
                return True
    return False


def _validate_ffmpeg(candidate: str, deadline: Optional[float] = None) -> bool:
    """Validate once per (path, mtime, size): the binary must
    answer as ffmpeg AND carry the components the remux needs
    (mp4 muxer, mov/mp4 demuxer, file protocol). ``-version``
    alone passed a substituted/minimal binary missing those,
    which then failed only after both sides downloaded. A broken
    binary is FFMPEG_UNAVAILABLE at discovery time, where the
    fallback muxed plan can still save the clip.

    ``deadline`` (absolute monotonic) bounds the four queries
    together: discovery used to spend up to 4x5 s past the
    preparation budget before a byte downloaded. A validation cut
    short by that deadline is NOT cached -- the binary was never
    proven broken, and caching False would poison every later
    preparation in this process.
    """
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
    definitive = True

    def _remaining():
        if deadline is None:
            return 5.0
        return deadline - time.monotonic()

    try:
        def _query(flag):
            nonlocal definitive
            remaining = _remaining()
            if remaining <= 0:
                definitive = False
                return ""
            if remaining < 5.0:
                # This query gets less than its full budget: a
                # timeout here proves nothing about the binary.
                definitive = False
            completed = subprocess.run(
                [candidate, "-hide_banner", flag],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                timeout=min(5.0, remaining),
                **_no_window_kwargs())
            if completed.returncode != 0:
                return ""
            return (completed.stdout or b"").decode("utf-8", "replace")

        valid = ("ffmpeg version" in _query("-version")
                 and _ffmpeg_component_present(_query("-muxers"),
                                               ("mp4",))
                 and _ffmpeg_component_present(
                     _query("-demuxers"), ("mov", "mp4"))
                 and _ffmpeg_component_present(_query("-protocols"),
                                               ("file",), bare=True))
        if not valid and _remaining() <= 0:
            definitive = False
    except Exception:
        valid = False
    if definitive:
        with _FFMPEG_VALIDATED_LOCK:
            if len(_FFMPEG_VALIDATED) > 16:
                _FFMPEG_VALIDATED.clear()
            _FFMPEG_VALIDATED[key] = valid
    return valid


def find_ffmpeg(explicit: Optional[str] = None,
                deadline: Optional[float] = None) -> Optional[str]:
    """Locate a validated ffmpeg, or None.

    ``explicit`` is a test/dev override. Candidates are deduped
    (the host exe dir, argv[0] dir and cwd are often the same
    folder) and each must pass _validate_ffmpeg inside
    ``deadline``; an explicit or env override that does not
    validate is a broken install and reports unavailable instead
    of silently using another binary.
    """
    if explicit:
        return explicit if _validate_ffmpeg(
            explicit, deadline=deadline) else None
    seen = set()
    for candidate in _ffmpeg_candidates():
        if deadline is not None and time.monotonic() > deadline:
            return None
        absolute = os.path.abspath(candidate)
        if absolute in seen:
            continue
        seen.add(absolute)
        if _validate_ffmpeg(candidate, deadline=deadline):
            return candidate
    if os.environ.get("LOMATUNES_FFMPEG_PATH", "").strip():
        return None
    found = shutil.which("ffmpeg")
    return found if found and _validate_ffmpeg(
        found, deadline=deadline) else None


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


def _entry_child(data: bytes, entry_start: int, entry_size: int,
                 fixed_bytes: int, child_name: bytes):
    """(payload_start, payload_size) of a sample-entry child box."""
    offset = entry_start + 8 + fixed_bytes
    end = entry_start + entry_size
    if offset > end:
        return None
    while offset < end:
        if end - offset < 8:
            return None
        size, box_type = struct.unpack_from(">I4s", data, offset)
        if size < 8 or offset + size > end:
            return None
        if box_type == child_name:
            return offset + 8, size - 8
        offset += size
    return None


class _BitReader:
    """Exp-Golomb reader for SPS validation (RBSP unescaped)."""

    def __init__(self, data: bytes):
        rbsp = bytearray()
        zeros = 0
        for byte in data:
            if zeros >= 2 and byte == 0x03:
                zeros = 0
                continue
            rbsp.append(byte)
            zeros = zeros + 1 if byte == 0 else 0
        self.data = bytes(rbsp)
        self.pos = 0

    def bit(self):
        if self.pos >= len(self.data) * 8:
            raise ValueError("sps truncated")
        value = (self.data[self.pos // 8] >> (7 - self.pos % 8)) & 1
        self.pos += 1
        return value

    def bits(self, count):
        value = 0
        for _ in range(count):
            value = (value << 1) | self.bit()
        return value

    def ue(self):
        zeros = 0
        while self.bit() == 0:
            zeros += 1
            if zeros > 31:
                raise ValueError("sps golomb")
        return (1 << zeros) - 1 + self.bits(zeros)


def _valid_sps(sps: bytes, profile: int, level: int) -> bool:
    """SPS NAL: type, profile/level agreement, and the fields that
    decide decodability here (chroma format, bit depth). A High10
    or 4:2:2 SPS inside an avcC claiming High is exactly a black
    picture with valid-looking boxes."""
    if len(sps) < 4 or (sps[0] & 0x1F) != 7:
        return False
    if sps[1] != profile or sps[3] != level:
        return False
    try:
        reader = _BitReader(sps[4:])
        reader.ue()  # seq_parameter_set_id
        if profile in (100, 110, 122, 244, 44, 83, 86, 118, 128,
                       138, 139, 134, 135):
            chroma = reader.ue()
            if chroma == 3:
                reader.bit()  # separate_colour_plane_flag
            elif chroma not in (0, 1, 2):
                return False
            if reader.ue() != 0:  # bit_depth_luma_minus8
                return False
            if reader.ue() != 0:  # bit_depth_chroma_minus8
                return False
            reader.bit()  # qpprime_y_zero_transform_bypass_flag
            if reader.bit():  # seq_scaling_matrix_present_flag
                return True  # deeper fields not needed for the gate
        reader.ue()  # log2_max_frame_num_minus4
        poc_type = reader.ue()
        if poc_type == 0:
            reader.ue()
        elif poc_type == 1:
            reader.bit()
            reader.ue()
            reader.ue()
            for _ in range(reader.ue()):
                reader.ue()
        elif poc_type != 2:
            return False
        reader.ue()  # max_num_ref_frames
        reader.bit()  # gaps_in_frame_num_value_allowed_flag
        width_mbs = reader.ue() + 1
        height_map = reader.ue() + 1
        if not (1 <= width_mbs <= 512 and 1 <= height_map <= 512):
            return False
        return True
    except (ValueError, IndexError):
        return False


def _avcc_info(data: bytes, entry_start: int, entry_size: int):
    """(profile, level) from a valid avcC, or None.

    avcC presence alone proved nothing: profile/level inside it
    (and in the SPS it carries) decide whether Chromium decodes
    the track at all.
    """
    child = _entry_child(data, entry_start, entry_size, 78, b"avcC")
    if not child:
        return None
    start, size = child
    if size < 7:
        return None
    version, profile, _compat, level = data[start:start + 4]
    if version != 1 or profile not in (66, 77, 88, 100) or level > 51:
        return None
    offset = start + 5
    end = start + size
    if offset >= end:
        return None
    sps_count = data[offset] & 0x1F
    offset += 1
    if sps_count < 1:
        return None
    for _ in range(sps_count):
        if offset + 2 > end:
            return None
        length = struct.unpack_from(">H", data, offset)[0]
        offset += 2
        if length < 4 or offset + length > end:
            return None
        if not _valid_sps(data[offset:offset + length], profile, level):
            return None
        offset += length
    if offset >= end:
        return None
    pps_count = data[offset]
    offset += 1
    if pps_count < 1:
        return None
    for _ in range(pps_count):
        if offset + 2 > end:
            return None
        length = struct.unpack_from(">H", data, offset)[0]
        offset += 2
        if length < 1 or offset + length > end:
            return None
        if (data[offset] & 0x1F) != 8:  # PPS NAL type
            return None
        offset += length
    return profile, level


def _esds_aac_object_type(data: bytes, entry_start: int,
                          entry_size: int):
    """AAC AudioObjectType from esds, or 0 when not proven AAC.

    Walks the descriptor tree: DecoderConfigDescriptor must declare
    MPEG-4 Audio (objectTypeIndication 0x40, not MP3 0x6B/0x69 or
    AC-3 0xA5) and the DecoderSpecificInfo AudioSpecificConfig
    must name LC (2) or HE-AAC/HEv2 (5/29). AAC Main/SSR/LTP
    inside an mp4a entry is not decodable here.

    The DecoderSpecificInfo (tag 0x05) lives INSIDE the
    DecoderConfigDescriptor body, after its 13 fixed bytes -- it
    is not a sibling in the ES_Descriptor (the sibling after the
    config is SLConfigDescriptor 0x06). Reading it as a sibling
    rejected every real ffmpeg/YouTube esds while synthetic
    sibling-shaped fixtures passed.
    """
    child = None
    for fixed in (28, 36):
        child = _entry_child(data, entry_start, entry_size, fixed,
                             b"esds")
        if child:
            break
    if not child:
        return 0
    start, size = child
    if size < 4:
        return 0
    payload = data[start + 4:start + size]  # skip version/flags

    def read_descriptor(buf, offset):
        if offset >= len(buf):
            return None
        tag = buf[offset]
        offset += 1
        length = 0
        for _ in range(4):
            if offset >= len(buf):
                return None
            byte = buf[offset]
            offset += 1
            length = (length << 7) | (byte & 0x7F)
            if not byte & 0x80:
                break
        if offset + length > len(buf):
            return None
        return tag, buf[offset:offset + length], offset + length

    top = read_descriptor(payload, 0)
    if not top or top[0] != 0x03 or len(top[1]) < 3:
        return 0
    body = top[1]
    offset = 3  # ES_ID + flags
    if body[2] & 0x80:
        offset += 2
    if body[2] & 0x40:
        if offset >= len(body):
            return 0
        offset += 1 + body[offset]
    if body[2] & 0x20:
        offset += 2
    config = read_descriptor(body, offset)
    if not config or config[0] != 0x04 or len(config[1]) < 13:
        return 0
    if config[1][0] != 0x40:  # MPEG-4 Audio
        return 0
    if (config[1][1] >> 2) != 0x05:  # AudioStream
        return 0
    specific = read_descriptor(config[1], 13)
    if not specific or specific[0] != 0x05 or len(specific[1]) < 2:
        return 0
    asc = specific[1]
    object_type = asc[0] >> 3
    if object_type == 31:
        if len(asc) < 2:
            return 0
        object_type = 32 + ((asc[0] & 0x07) << 3) + (asc[1] >> 5)
    sampling_index = ((asc[0] & 0x07) << 1) | (asc[1] >> 7)
    channels = (asc[1] >> 3) & 0x0F
    if sampling_index > 12 or channels > 7:
        return 0
    return object_type if object_type in (2, 5, 29) else 0


def _valid_edit_list(data: bytes, trak, trak_end: int,
                     movie_timescale: int, track_duration: float,
                     mdhd_timescale: int) -> bool:
    """elst, when present, must be structurally sane: segment
    durations fit the track, media_time is -1 (empty edit) or
    inside the media, rates are 0/1, and a leading empty edit
    (black/silence before the music) is at most priming-scale."""
    edts = _find_child(data, trak[3], trak_end, "edts")
    if not edts:
        return True
    elst = _find_child(data, edts[3], edts[1] + edts[2], "elst")
    if not elst:
        return True
    if elst[3] + 8 > len(data):
        return False
    version = data[elst[3]]
    count = struct.unpack_from(">I", data, elst[3] + 4)[0]
    entry_size = 20 if version == 1 else 12 if version == 0 else 0
    if not entry_size or elst[3] + 8 + count * entry_size > elst[1] + elst[2]:
        return False
    offset = elst[3] + 8
    for index in range(count):
        if version == 1:
            segment, media_time = struct.unpack_from(">Qq", data, offset)
            rate = struct.unpack_from(">h", data, offset + 16)[0]
        else:
            segment, media_time = struct.unpack_from(">Ii", data, offset)
            rate = struct.unpack_from(">h", data, offset + 8)[0]
        offset += entry_size
        if rate not in (0, 1) or media_time < -1:
            return False
        if movie_timescale > 0:
            segment_seconds = segment / movie_timescale
            if segment_seconds > track_duration + max(
                    2.0, track_duration * 0.05):
                return False
            if index == 0 and media_time == -1 \
                    and segment_seconds > 2.0:
                return False
        if media_time > 0 and mdhd_timescale > 0 \
                and media_time / mdhd_timescale > track_duration + 2.0:
            return False
    return True


def _valid_ctts_stss(data: bytes, stbl, sample_count: int,
                     total_duration: int) -> bool:
    """ctts composition offsets and stss keyframes, when present.

    ctts sample counts must account for every sample and offsets
    must stay within the track duration; stss must start at
    sample 1 (a first sample that is not a keyframe is black
    until the first sync sample, however valid the boxes look).
    """
    stbl_end = stbl[1] + stbl[2]
    ctts = _find_child(data, stbl[3], stbl_end, "ctts")
    if ctts:
        if ctts[3] + 8 > len(data):
            return False
        version = data[ctts[3]]
        count = struct.unpack_from(">I", data, ctts[3] + 4)[0]
        if version not in (0, 1) or ctts[3] + 8 + count * 8 > ctts[1] + ctts[2]:
            return False
        accounted = 0
        fmt = ">Ii" if version == 1 else ">II"
        for index in range(count):
            samples, offset = struct.unpack_from(
                fmt, data, ctts[3] + 8 + index * 8)
            if samples <= 0 or abs(offset) > total_duration:
                return False
            accounted += samples
        if accounted != sample_count:
            return False
    stss = _find_child(data, stbl[3], stbl_end, "stss")
    if stss:
        if stss[3] + 8 > len(data):
            return False
        count = struct.unpack_from(">I", data, stss[3] + 4)[0]
        if count < 1 or stss[3] + 8 + count * 4 > stss[1] + stss[2]:
            return False
        entries = struct.unpack_from(
            ">%dI" % count, data, stss[3] + 8)
        if entries[0] != 1 or list(entries) != sorted(set(entries)) \
                or entries[-1] > sample_count:
            return False
    return True


def _valid_track(data: bytes, trak, mdat_start: int, mdat_end: int,
                 mdat_bytes: int,
                 movie_timescale: int = 0,
                 allow_avc3: bool = False) -> Optional[Dict[str, Any]]:
    """Track info for a structurally sound track, or None.

    Beyond presence: stts sample count must equal stsz count, stts
    duration must agree with mdhd, sample sizes must fit inside
    mdat (a truncated remux whose moov survived fails here), stsc
    must account for every sample across the chunk offsets, chunk
    offsets increase inside mdat, the sample entry carries a
    decodable codec configuration (avcC profile/level/SPS, esds
    AAC object type -- presence alone proved nothing), edit list
    / ctts / keyframes are sane, the track is enabled, its tkhd
    matrix is a plain rotation, and dimensions are real.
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
    # A downloaded DASH side may carry avc3 (in-band parameter
    # sets; selection ranks it below avc1 but accepts it, and the
    # stream-copy remux writes avc1). A finished clip/cache file
    # must be avc1 only -- allow_avc3 is for side_info alone.
    expected_entries = {
        b"vide": (b"avc1", b"avc3") if allow_avc3 else (b"avc1",),
        b"soun": (b"mp4a",),
    }.get(handler)
    if expected_entries is None:
        return None
    width = height = 0
    rotation = 0
    tkhd = _find_child(data, payload, trak_end, "tkhd")
    if tkhd and tkhd[3] + 4 <= len(data):
        # tkhd flags: enabled (0x1) + in_movie (0x2). A disabled
        # track is a black/silent clip with valid boxes.
        flags = struct.unpack_from(">I", data, tkhd[3])[0] & 0xFFFFFF
        if flags and not (flags & 0x1):
            return None
    if handler == b"vide":
        if not tkhd or tkhd[3] + 8 > len(data):
            return None
        # tkhd ends with width/height as 16.16 fixed point,
        # preceded by the 36-byte transformation matrix.
        tkhd_end = tkhd[1] + tkhd[2]
        if tkhd_end - tkhd[3] < 8:
            return None
        width, height = struct.unpack_from(">II", data, tkhd_end - 8)
        width >>= 16
        height >>= 16
        if width <= 0 or height <= 0:
            return None
        if tkhd_end - tkhd[3] >= 44:
            matrix = struct.unpack_from(
                ">9i", data, tkhd_end - 44)
            a, b, _u, c, d, _v, _x, _y, w = matrix
            one = 1 << 16
            rotations = {(one, 0, 0, one): 0, (0, one, -one, 0): 90,
                         (-one, 0, 0, -one): 180,
                         (0, -one, one, 0): 270}
            if (a, b, c, d) in rotations and w == (1 << 30):
                rotation = rotations[(a, b, c, d)]
            elif any(matrix):
                # Shear/scale matrices are not a plain clip; the
                # all-zero matrix of synthetic/minimal muxers is
                # treated as identity.
                return None
    media_header = _find_child(
        data, minf[3], minf[1] + minf[2],
        "vmhd" if handler == b"vide" else "smhd")
    if not media_header:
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
    # promised (avc1 video -- avc3 only for a downloaded side --
    # mp4a audio), never a renamed WebM/VP9, and it must carry
    # avcC/esds after its fixed fields (78 bytes for a visual
    # entry, 28 for a version-0 audio entry; some muxers write
    # the 36-byte QuickTime audio entry).
    if stsd[3] + 16 > len(data):
        return None
    entry_count = struct.unpack_from(">I", data, stsd[3] + 4)[0]
    entry_start = stsd[3] + 8
    entry_size, entry_type = struct.unpack_from(">I4s", data, entry_start)
    if entry_count < 1 or entry_type not in expected_entries \
            or entry_size < 8 or entry_start + entry_size > stsd[1] + stsd[2]:
        return None
    codec_profile = 0
    if handler == b"vide":
        avcc = _avcc_info(data, entry_start, entry_size)
        if not avcc:
            return None
        codec_profile = avcc[0]
        # Visual sample entry coded dimensions (offset 32/34 in
        # the entry) must agree with tkhd display dimensions,
        # allowing for rotation swapping them.
        if entry_size >= 8 + 36:
            coded_w, coded_h = struct.unpack_from(
                ">HH", data, entry_start + 8 + 24)
            if coded_w and coded_h and (coded_w, coded_h) not in (
                    (width, height), (height, width)):
                return None
    else:
        codec_profile = _esds_aac_object_type(
            data, entry_start, entry_size)
        if not codec_profile:
            return None
        # Audio sample entry: channels/sample-size/sample-rate
        # must be sane when present.
        if entry_size >= 8 + 28:
            channels, sample_size_bits = struct.unpack_from(
                ">HH", data, entry_start + 8 + 16)
            sample_rate = struct.unpack_from(
                ">I", data, entry_start + 8 + 24)[0] >> 16
            if channels > 8 or sample_size_bits not in (0, 8, 16, 24, 32) \
                    or (sample_rate and not 8000 <= sample_rate <= 192000):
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
    # Huge-allocation guard, before any list/unpack sized by
    # sample_count: every sample is at least 1 byte inside mdat,
    # and a song-length clip is orders of magnitude below this
    # cap (60 fps video / AAC audio for hours). A crafted stsz
    # declaring billions of samples must not allocate for them.
    if sample_count > mdat_bytes or sample_count > 8_000_000:
        return None
    if sample_size > 0:
        if sample_size * sample_count > mdat_bytes:
            return None
        sample_sizes = None  # uniform: no per-sample list at all
        samples_bytes = sample_size * sample_count
    else:
        if stsz[3] + 12 + sample_count * 4 > stsz[1] + stsz[2]:
            return None
        sample_sizes = list(struct.unpack_from(
            ">%dI" % sample_count, data, stsz[3] + 12))
        if any(size <= 0 for size in sample_sizes):
            return None
        samples_bytes = sum(sample_sizes)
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
    # Every chunk's samples must end inside mdat, not merely the
    # aggregate byte count: an offset table shifted past the media
    # passed the aggregate check and decoded as garbage/black.
    sample_index = 0
    for chunk_index, offset in enumerate(offsets, start=1):
        per_chunk = next(
            per for first, per, _desc in reversed(runs)
            if first <= chunk_index)
        chunk_bytes = (per_chunk * sample_size
                       if sample_sizes is None else sum(
                           sample_sizes[
                               sample_index:sample_index + per_chunk]))
        if offset + chunk_bytes > mdat_end:
            return None
        sample_index += per_chunk
    if not _valid_ctts_stss(data, stbl, sample_count, total_duration):
        return None
    if not _valid_edit_list(data, trak, trak_end, movie_timescale,
                            track_duration, mdhd_timescale):
        return None
    return {"handler": handler.decode("ascii"),
            "duration": track_duration,
            "width": width, "height": height,
            "rotation": rotation,
            "codecProfile": codec_profile,
            "samples": sample_count}


def _mp4_tracks(path: str, require_faststart: bool,
                allow_avc3: bool = False):
    """(movie_duration, tracks, file_size) or None.

    Shared structural parse for a finished clip (faststart
    required: our remux writes it, and the element reads
    duration/seek from the first range slice) and for a downloaded
    progressive/DASH-side MP4 (faststart NOT required: YouTube
    progressive files commonly carry moov at the end, and
    demanding faststart there downloaded the whole clip, deleted
    it as invalid, and always failed).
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
            if require_faststart and moov[1] > mdats[0][1]:
                return None
            mdat_bytes = sum(b[2] - (b[3] - b[1]) for b in mdats)
            if mdat_bytes <= 0 or moov[2] > 128 * 1024 * 1024:
                return None
            handle.seek(moov[1])
            data = handle.read(moov[2])
            if len(data) != moov[2]:
                return None
        moov_local = ("moov", 0, moov[2], moov[3] - moov[1])
        children = _child_boxes(data, moov_local[3], moov_local[2])
        if children is None:
            return None
        mvhd = next((b for b in children if b[0] == "mvhd"), None)
        movie_duration = _duration_seconds(data, mvhd) if mvhd else 0.0
        if movie_duration <= 0:
            return None
        movie_timescale = 0
        if mvhd and mvhd[3] < len(data):
            version = data[mvhd[3]]
            if version == 1 and mvhd[3] + 24 <= len(data):
                movie_timescale = struct.unpack_from(
                    ">I", data, mvhd[3] + 20)[0]
            elif version == 0 and mvhd[3] + 16 <= len(data):
                movie_timescale = struct.unpack_from(
                    ">I", data, mvhd[3] + 12)[0]
        tracks = []
        for child in children:
            if child[0] == "trak":
                track = _valid_track(
                    data, child, mdats[0][3],
                    mdats[-1][1] + mdats[-1][2], mdat_bytes,
                    movie_timescale=movie_timescale,
                    allow_avc3=allow_avc3)
                if track is None:
                    return None
                if abs(track["duration"] - movie_duration) > max(
                        2.0, movie_duration * 0.05):
                    return None
                tracks.append(track)
        if not tracks:
            return None
        return movie_duration, tracks, file_size
    except (OSError, struct.error, IndexError, OverflowError):
        return None


def mp4_info(path: str, require_faststart: bool = True
             ) -> Optional[Dict[str, Any]]:
    """Structural proof + identity of a clip MP4, or None.

    FFmpeg exiting 0 is not enough, and neither was the old check
    (ftyp + the bytes 'moov' somewhere): a truncated, wrong-codec
    or bad-offset file passed it and Chromium answered with a
    generic code4. This parses the box tree instead: known ftyp
    brand first, exactly one moov, movie/track durations agreeing,
    one avc1 video track (valid avcC/SPS, real tkhd dimensions,
    plain rotation) and one mp4a audio track (esds proving AAC
    LC/HE) whose sample tables, edit lists, ctts and keyframes
    are mutually consistent and fit inside mdat. The bundled
    minimal ffmpeg has no decoders/ffprobe, so structural
    validation here is the decode-adjacent gate; actual decode
    stays Chromium's. The returned duration/dimensions/codec
    profiles let the cache prove a hit is this clip, not a
    truncated or different file under the same name.
    """
    parsed = _mp4_tracks(path, require_faststart)
    if not parsed:
        return None
    movie_duration, tracks, file_size = parsed
    handlers = [track["handler"] for track in tracks]
    if handlers.count("vide") != 1 or handlers.count("soun") != 1:
        return None
    video = next(t for t in tracks if t["handler"] == "vide")
    audio = next(t for t in tracks if t["handler"] == "soun")
    return {"duration": movie_duration,
            "width": video["width"], "height": video["height"],
            "rotation": video.get("rotation", 0),
            "videoProfile": video.get("codecProfile", 0),
            "audioObjectType": audio.get("codecProfile", 0),
            "fileSize": file_size}


def side_info(path: str, side: str) -> Optional[Dict[str, Any]]:
    """Structural proof of one downloaded DASH side, or None.

    A side is a single-track MP4 (avc1/avc3 video or mp4a audio)
    with the same sample-table/codec-config validation as a
    finished clip, faststart not required. avc3 is accepted here
    only: selection can pick it and the remux output is avc1, so
    rejecting the side after downloading it wasted the pair;
    mp4_info (finished clip/cache) stays avc1-only. Checking this
    before ffmpeg means a truncated/wrong-codec side fails as
    that side, with the muxed fallback still available, instead
    of as a cryptic remux error after both downloads.
    """
    parsed = _mp4_tracks(path, require_faststart=False,
                         allow_avc3=(side == "video"))
    if not parsed:
        return None
    movie_duration, tracks, file_size = parsed
    expected = "vide" if side == "video" else "soun"
    track = next((t for t in tracks if t["handler"] == expected), None)
    if track is None:
        return None
    return {"duration": movie_duration,
            "width": track["width"], "height": track["height"],
            "rotation": track.get("rotation", 0),
            "codecProfile": track.get("codecProfile", 0),
            "fileSize": file_size}


def valid_mp4(path: str, require_faststart: bool = True) -> bool:
    return mp4_info(path, require_faststart=require_faststart) is not None


def _safe_key_part(value: Any, fallback: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "-", str(value or "")).strip("-")
    return cleaned[:64] or fallback


def cache_key(plan: Dict[str, Any]) -> str:
    """Parameter version + videoId + dimensions + duration +
    format ids + codec identity + requested height.

    Never the signed URL: it rotates per extraction and must not
    leak into a file name. Duration/dimensions are part of the
    identity so a same-height file for a different cut (or a
    portrait/landscape pair at one height) can never be served as
    this clip; the requested height and codec identity keep a
    lower-quality prefetch file from being served under the
    quality later asked for; the parameter version keeps files
    prepared under older rules out. _cache_matches then proves
    the file on disk really matches before reuse.
    """
    video_id = _safe_key_part(
        plan.get("expectedVideoId") or plan.get("video_id")
        or plan.get("videoId"), "")
    if not video_id:
        seed = "%s|%s|%s" % (plan.get("title", ""), plan.get("height", 0),
                              plan.get("format_id", ""))
        video_id = "vid-" + hashlib.sha1(seed.encode("utf-8")).hexdigest()[:16]
    height = int(plan.get("height") or 0)
    width = int(plan.get("width") or 0)
    duration = int(plan.get("duration") or 0)
    formats = _safe_key_part(plan.get("format_id"), "remux")
    codecs = _safe_key_part(
        plan.get("codecs") or "%s-%s" % (plan.get("vcodec", ""),
                                         plan.get("acodec", "")),
        "avc-aac")
    requested = int(plan.get("requestedHeight") or height or 0)
    fps = int(plan.get("fps") or 0)
    return "v%d-%s-%dx%d-%ds-%s-%s-r%d-f%d" % (
        _CACHE_PARAMS_VERSION, video_id, width, height, duration,
        formats, codecs, requested, fps)


def _cache_matches(plan: Dict[str, Any], path: str,
                   require_faststart: bool = True) -> bool:
    """A cache hit must be this clip: structurally valid, with the
    plan's duration (within container slack), dimensions (rotation
    may swap them) and codec profiles. A truncated remux that kept
    its moov, or another clip's file under this name, is
    reprepared instead of played -- and its mtime is never
    renewed by the failed match, so a bad clip cannot keep itself
    alive in the cache by being asked for.
    """
    info = mp4_info(path, require_faststart=require_faststart)
    if info is None:
        return False
    duration = float(plan.get("duration") or 0)
    if duration > 0 and abs(info["duration"] - duration) > max(
            2.0, duration * 0.02):
        return False
    width = int(plan.get("width") or 0)
    height = int(plan.get("height") or 0)
    if width and height and (info["width"], info["height"]) not in (
            (width, height), (height, width)):
        return False
    codecs = str(plan.get("codecs") or "")
    vcodec = str(plan.get("vcodec") or "")
    if vcodec.startswith(("avc1.", "avc3.")) and len(vcodec) >= 11:
        try:
            profile = int(vcodec[5:7], 16)
        except ValueError:
            profile = 0
        if profile and info.get("videoProfile") != profile:
            return False
    # Token-exact codec identity, never substring: "mp4a.40.29"
    # (HE-AACv2) contains "mp4a.40.2" as a prefix, so the old
    # substring check demanded AAC-LC from an HEv2 cache file and
    # reprepared it forever.
    tokens = {token.strip() for token in codecs.split(",")
              if token.strip()}
    if tokens & {"mp4a.40.2", "mp4a.40.02"} \
            and info.get("audioObjectType") != 2:
        return False
    if tokens & {"mp4a.40.5", "mp4a.40.05", "mp4a.40.29"} \
            and info.get("audioObjectType") not in (5, 29):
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
    in_use = _in_use_paths()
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
            if os.path.abspath(path) in in_use:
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
    fetched as parallel Range chunks (4 workers, 2 MiB each,
    process-wide CDN concurrency capped) written at their offsets
    without preallocating the declared total; a 200 answer means
    Range is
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
    if not _innertube.is_googlevideo_url(url):
        raise WindowsVideoError(
            "Stream de %s com host recusado" % label, unavailable)

    import contextlib

    def check_cancelled():
        if cancelled and cancelled():
            abort.set()
            raise _cancelled_error()
        if deadline is not None and time.monotonic() > deadline:
            abort.set()
            raise WindowsVideoError(
                "Download do %s excedeu o tempo limite" % label,
                "NETWORK_ERROR")

    def _acquire_cdn_slot():
        """Wait for a CDN slot without ever blocking past cancel
        or the deadline. A plain blocking acquire() deadlocked
        the preparation pool: every slot could be held by a side
        waiting for its own chunk workers, and a cancelled or
        expired waiter slept until a holder happened to finish
        instead of failing at its own bound."""
        while True:
            check_cancelled()
            if _CDN_SEMAPHORE.acquire(timeout=0.05):
                return

    @contextlib.contextmanager
    def _open(request):
        """One CDN fetch: aggregate concurrency capped, initial and
        final (post-redirect) hosts validated. Injected openers in
        tests get the same final-URL check when they expose one."""
        check_cancelled()
        _acquire_cdn_slot()
        try:
            response = opener(request, timeout=_opener_timeout())
            final = ""
            try:
                final = response.geturl() or ""
            except Exception:
                final = ""
            if final and not _innertube.is_googlevideo_url(final):
                try:
                    response.close()
                except Exception:
                    pass
                raise WindowsVideoError(
                    "Stream de %s redirecionado para host recusado"
                    % label, unavailable)
            try:
                yield response
            finally:
                try:
                    response.close()
                except Exception:
                    pass
        finally:
            _CDN_SEMAPHORE.release()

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

    def read_exact(response, length, key, write_piece=None):
        # Streamed in 256 KiB pieces straight to disk when a writer
        # is given: holding a whole chunk (plus its bytes copy) per
        # worker was the memory half of the 16-connection problem.
        data = bytearray() if write_piece is None else None
        done = 0
        while done < length:
            check_cancelled()
            piece = response.read(min(256 * 1024, length - done + 1))
            if not piece:
                raise ValueError("short chunk")
            if done + len(piece) > length:
                raise ValueError("overlong chunk")
            if write_piece is not None:
                write_piece(done, piece)
            else:
                data += piece
            done += len(piece)
            set_progress(key, done)
        return bytes(data) if data is not None else done

    def _reject_error_page(response):
        content_type = str(header(response, "Content-Type")
                           or "").lower()
        # text/plain is NOT rejected on the header alone: some
        # edges label a real MP4 body text/plain, and the ftyp
        # signature check at the end of _download_side (plus the
        # exact Content-Range/length checks per chunk) is the
        # proof that decides. A text/plain error page fails that
        # signature check instead of being waved through.
        if content_type.startswith(
                ("text/html", "application/json",
                 "application/vnd.apple.mpegurl")):
            raise ValueError("error page body")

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
        # Exactly what remains: a fresh 1 s floor per fetch let
        # every stage overrun the preparation deadline. Expired
        # raises here instead of opening one more connection.
        check_cancelled()
        return min(float(_DOWNLOAD_TIMEOUT),
                   deadline - time.monotonic())

    def single_stream(response=None):
        """Sequential download into a restarted (truncated) file."""
        reset_progress()
        downloaded = 0
        total = 0

        def consume(resp):
            nonlocal downloaded, total
            status = status_of(resp)
            if status in (401, 403, 404, 410, 416):
                raise refused_error(status)
            if status >= 400:
                raise network_error("HTTP %d" % status, status)
            _reject_error_page(resp)
            try:
                total = int(header(resp, "Content-Length") or 0)
            except (TypeError, ValueError):
                total = 0
            if total > max_bytes:
                raise too_large_error(total)
            with open(path, "wb") as handle:
                while True:
                    check_cancelled()
                    chunk = resp.read(256 * 1024)
                    if not chunk:
                        break
                    downloaded += len(chunk)
                    if downloaded > max_bytes:
                        raise too_large_error(downloaded)
                    handle.write(chunk)
                    set_progress("single", downloaded, total)

        try:
            if response is None:
                check_cancelled()
                with _open(make_request()) as resp:
                    consume(resp)
            else:
                with response:
                    consume(response)
        except WindowsVideoError:
            raise
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403, 404, 410, 416):
                raise refused_error(exc.code)
            raise network_error("HTTP %d" % exc.code, exc.code)
        except OSError as exc:
            if is_disk_full(exc):
                raise _disk_full_error()
            raise network_error(type(exc).__name__)
        except Exception as exc:
            raise network_error(type(exc).__name__)
        if total > 0 and downloaded != total:
            raise network_error("download truncado")
        return downloaded

    def fetch_chunk(start, end, total, write_at):
        """One Range chunk, retried with backoff on network,
        throttling (429/5xx) or invalid-response errors. A 403/416
        mid-download falls back to a plain GET (the renewal shape
        this URL can still serve); if that also refuses, stream.py
        re-extracts a fresh URL."""
        length = end - start + 1
        last_error = None
        for attempt in range(3):
            check_cancelled()
            if abort.is_set():
                raise last_error or network_error("abortado")
            set_progress(start, 0, total)
            try:
                with _open(make_request(
                        "bytes=%d-%d" % (start, end))) as response:
                    status = status_of(response)
                    if status == 200:
                        raise _RangeFallback()
                    if status in (401, 403, 404, 410, 416):
                        raise _RangeFallback()
                    if status != 206:
                        raise _ChunkHttpError(status, header(
                            response, "Retry-After"))
                    _reject_error_page(response)
                    if parse_content_range(response) != (start, end, total):
                        raise ValueError("Content-Range inválido")
                    declared = header(response, "Content-Length")
                    if declared is not None and int(declared) != length:
                        raise ValueError("Content-Length inválido")
                    read_exact(
                        response, length, start,
                        write_piece=lambda done, piece:
                            write_at(start + done, piece))
                return length
            except (_RangeFallback, WindowsVideoError):
                raise
            except _ChunkHttpError as exc:
                last_error = network_error("HTTP %d" % exc.status,
                                           exc.status)
                if attempt < 2:
                    backoff(attempt, exc.retry_after)
            except urllib.error.HTTPError as exc:
                if exc.code in (401, 403, 404, 410, 416):
                    raise _RangeFallback()
                last_error = network_error("HTTP %d" % exc.code, exc.code)
                if attempt < 2:
                    backoff(attempt, _retry_after(exc))
            except OSError as exc:
                if is_disk_full(exc):
                    raise _disk_full_error()
                last_error = network_error(type(exc).__name__)
                if attempt < 2:
                    backoff(attempt)
            except Exception as exc:
                last_error = network_error(type(exc).__name__)
                if attempt < 2:
                    backoff(attempt)
        raise last_error or network_error("chunk")

    def parallel_stream(probe_response, first_range,
                        release_probe=None):
        _start, first_end, total = first_range
        if not total or total <= 0:
            raise _RangeFallback()
        if total > max_bytes:
            raise too_large_error(total)
        chunk_size = _RANGE_CHUNK
        # No preallocation of the declared total: truncate(total)
        # allocated (or sparsified) up to the size cap before a
        # single byte proved the total real. Workers write at
        # their offsets and extend the file; success requires
        # every chunk exact, so no zero-filled hole can survive.
        try:
            with open(path, "wb"):
                pass
        except OSError as exc:
            if is_disk_full(exc):
                raise _disk_full_error()
            raise
        reset_progress(total)
        pending = [(start, min(start + chunk_size, total) - 1)
                   for start in range(0, total, chunk_size)]
        write_lock = threading.Lock()
        with open(path, "r+b") as handle:
            def write_at(start, data):
                with write_lock:
                    try:
                        handle.seek(start)
                        handle.write(data)
                    except OSError as exc:
                        if is_disk_full(exc):
                            raise _disk_full_error()
                        raise

            try:
                with probe_response:
                    _reject_error_page(probe_response)
                    declared = header(probe_response, "Content-Length")
                    if declared is not None \
                            and int(declared) != first_end + 1:
                        raise ValueError("Content-Length inválido")
                    read_exact(
                        probe_response, first_end + 1, 0,
                        write_piece=lambda done, piece:
                            write_at(done, piece))
                pending = pending[1:]
            except WindowsVideoError:
                raise
            except Exception:
                set_progress(0, 0, total)
                # Probe chunk unreadable: refetch it in the pool.
            # The probe connection is consumed/closed: release its
            # CDN slot BEFORE the chunk pool starts. Holding it
            # through the pool let six sides each hold one slot
            # while their workers waited for a seventh -- a
            # process-wide deadlock no timeout could break, since
            # the holders were the ones waiting.
            if release_probe is not None:
                release_probe()
            if pending:
                errors = []
                with ThreadPoolExecutor(
                        max_workers=min(_RANGE_WORKERS,
                                        len(pending))) as pool:
                    futures = [pool.submit(fetch_chunk, start, end,
                                           total, write_at)
                               for start, end in pending]
                    for future in as_completed(futures):
                        if future.cancelled():
                            # Queued chunk cancelled after the
                            # first real error below: exception()
                            # on it raises CancelledError, which
                            # escaped and masked that error -- the
                            # _RangeFallback restart and the
                            # CANCELLED/DISK_FULL precedence after
                            # the pool never ran. It carries no
                            # error of its own; skip it.
                            continue
                        error = future.exception()
                        if error is not None:
                            errors.append(error)
                            abort.set()
                            for other in futures:
                                other.cancel()
                for error in errors:
                    if isinstance(error, WindowsVideoError) \
                            and error.code in ("CANCELLED", "DISK_FULL"):
                        raise error
                if any(isinstance(error, _RangeFallback)
                       for error in errors):
                    raise _RangeFallback()
                if errors:
                    raise errors[0]
        if os.path.getsize(path) != total:
            raise network_error("download truncado")
        set_progress("complete", 0, total)
        return total

    check_cancelled()
    downloaded = None
    probe = None
    probe_slot = [False]

    def _release_probe():
        if probe_slot[0]:
            probe_slot[0] = False
            _CDN_SEMAPHORE.release()

    probe_error = None
    for attempt in range(3):
        check_cancelled()
        try:
            # The probe response is consumed by parallel_stream /
            # single_stream below; it is opened through the same
            # host/semaphore gate, held by the caller. The wait
            # itself honours cancel/deadline (timeout loop), and
            # parallel_stream releases the slot once the probe
            # chunk is read, before its workers compete for slots.
            _acquire_cdn_slot()
            probe_slot[0] = True
            try:
                candidate = opener(
                    make_request("bytes=0-%d" % (_RANGE_CHUNK - 1)),
                    timeout=_opener_timeout())
            except BaseException:
                _release_probe()
                raise
            final = ""
            try:
                final = candidate.geturl() or ""
            except Exception:
                final = ""
            if final and not _innertube.is_googlevideo_url(final):
                candidate.close()
                _release_probe()
                raise WindowsVideoError(
                    "Stream de %s redirecionado para host recusado"
                    % label, unavailable)
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403, 404, 410, 416):
                probe_error = None
                break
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
            _release_probe()
            probe_error = network_error("HTTP %d" % status, status)
            if attempt < 2:
                backoff(attempt, retry_after)
            continue
        probe = candidate
        probe_error = None
        break
    try:
        if probe is None and probe_error is not None:
            raise probe_error
        if probe is None:
            downloaded = single_stream()
        else:
            status = status_of(probe)
            if status == 200:
                try:
                    downloaded = single_stream(probe)
                finally:
                    probe = None
                    _release_probe()
            elif status in (401, 403, 404, 410, 416):
                probe.close()
                probe = None
                _release_probe()
                downloaded = single_stream()
            elif status != 206:
                probe.close()
                probe = None
                _release_probe()
                raise network_error("HTTP %d" % status, status)
            else:
                first_range = parse_content_range(probe)
                if first_range is None or first_range[0] != 0 \
                        or first_range[2] is None \
                        or first_range[1] != min(_RANGE_CHUNK,
                                                 first_range[2]) - 1:
                    probe.close()
                    probe = None
                    _release_probe()
                    downloaded = single_stream()
                else:
                    try:
                        downloaded = parallel_stream(
                            probe, first_range,
                            release_probe=_release_probe)
                    except _RangeFallback:
                        probe = None
                        _release_probe()
                        check_cancelled()
                        downloaded = single_stream()
                    else:
                        probe = None
                        _release_probe()
    finally:
        if probe is not None:
            try:
                probe.close()
            except Exception:
                pass
            probe = None
        _release_probe()
    if not downloaded or downloaded <= 0:
        raise WindowsVideoError("Download de %s vazio" % label, unavailable)
    try:
        with open(path, "rb") as handle:
            head = handle.read(12)
    except OSError:
        head = b""
    if head[4:8] != b"ftyp":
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
    if float(timeout) <= 0:
        raise WindowsVideoError(
            "ffmpeg excedeu o tempo limite ao preparar o videoclipe",
            "FFMPEG_TIMEOUT")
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
        # No fresh 1 s floor: a timeout already spent by the
        # download stage is spent, not renewed for ffmpeg.
        deadline = time.monotonic() + float(timeout)
        failure = None

        def _stop_child():
            try:
                process.terminate()
            except OSError:
                pass
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                try:
                    process.kill()
                except OSError:
                    pass
                try:
                    process.wait(timeout=5)
                except Exception:
                    pass
            except Exception:
                pass

        try:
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
        except KeyboardInterrupt:
            # Async cancellation (PyThreadState_SetAsyncExc) lands
            # here as KeyboardInterrupt. The child must die with
            # this preparation, never orphan holding the op dir.
            failure = _cancelled_error()
        except BaseException:
            # Only KeyboardInterrupt is cancellation. Anything else
            # (MemoryError, SystemExit, a broken cancelled
            # callback) is a real failure: kill the child, then
            # let the original exception propagate instead of
            # masking it as CANCELLED.
            _stop_child()
            raise
        if failure is not None:
            _stop_child()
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
                "extraction_attempts", "extraction_ms", "video_id",
                "videoId", "expectedVideoId", "codecs", "bitrate",
                "audioIsDefault", "requestedHeight", "validated",
                "expiresAt", "approxDurationMs"):
        if key in plan:
            result[key] = plan[key]
    if result.get("video_id") and not result.get("videoId"):
        result["videoId"] = result["video_id"]
    if result.get("videoId") and not result.get("video_id"):
        result["video_id"] = result["videoId"]
    result.setdefault("format", result.get("format_id", ""))
    mark_cache_in_use(absolute)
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
    ffmpeg = find_ffmpeg(ffmpeg_path, deadline=deadline)
    if not ffmpeg:
        if deadline is not None and time.monotonic() > deadline:
            raise WindowsVideoError(
                "Preparação do videoclipe excedeu o tempo limite",
                "FFMPEG_TIMEOUT")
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

    # Internal abort: async cancellation hits only the leader
    # thread (PyThreadState_SetAsyncExc association is native);
    # setting this event is how the download workers and ffmpeg
    # learn about it instead of running on orphaned.
    abort_event = threading.Event()

    def _cancelled():
        return abort_event.is_set() or bool(cancelled and cancelled())

    try:
        video_path = os.path.join(op_dir, "video.part.mp4")
        audio_path = os.path.join(op_dir, "audio.part.m4a")
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [
                pool.submit(_download_side, "video", plan["video_url"],
                            plan.get("video_headers") or {}, video_path,
                            _report("video"), _cancelled, opener,
                            deadline=deadline),
                pool.submit(_download_side, "audio", plan["audio_url"],
                            plan.get("audio_headers") or {}, audio_path,
                            _report("audio"), _cancelled, opener,
                            deadline=deadline),
            ]
            errors = []
            for future in futures:
                try:
                    future.result()
                except KeyboardInterrupt:
                    abort_event.set()
                    errors.append(_cancelled_error())
                except BaseException as exc:
                    abort_event.set()
                    errors.append(exc)
            if errors:
                # Prefer the real failure: when one side is refused
                # (403/disk/invalid), the abort makes the other
                # side report CANCELLED, and raising that masked
                # the cause the recovery ladder keys off (it read
                # a CDN refusal as the user cancelling). CANCELLED
                # surfaces only when every side cancelled.
                for exc in errors:
                    if not (isinstance(exc, WindowsVideoError)
                            and exc.code == "CANCELLED"):
                        raise exc
                raise errors[0]
        # Structural proof of both sides before ffmpeg: container,
        # codec config (avcC/SPS, esds AAC), sample extents. MIME
        # and ftyp alone are not proof.
        video_info = side_info(video_path, "video")
        audio_info = side_info(audio_path, "audio")
        if video_info is None:
            raise WindowsVideoError(
                "Stream de vídeo baixado é inválido",
                "WINDOWS_VIDEO_STREAM_UNAVAILABLE")
        if audio_info is None:
            raise WindowsVideoError(
                "Stream de áudio baixado é inválido",
                "WINDOWS_AUDIO_STREAM_UNAVAILABLE")
        side_durations = [info["duration"] for info in
                          (video_info, audio_info) if info["duration"] > 0]
        if len(side_durations) == 2:
            longest = max(side_durations)
            if abs(side_durations[0] - side_durations[1]) > max(2.0, longest * 0.02):
                raise WindowsVideoError(
                    "Áudio e vídeo baixados têm durações diferentes",
                    "WINDOWS_MP4_INVALID_OUTPUT")
        declared = float(plan.get("duration") or 0)
        if declared > 0:
            for info in (video_info, audio_info):
                if info["duration"] > 0 and abs(info["duration"] - declared) > max(2.0, declared * 0.02):
                    raise WindowsVideoError(
                        "Stream baixado tem duração diferente da faixa",
                        "WINDOWS_MP4_INVALID_OUTPUT")
        out_path = os.path.join(op_dir, "out.part.mp4")
        ffmpeg_timeout = timeout
        if deadline is not None:
            ffmpeg_timeout = min(
                float(timeout), deadline - time.monotonic())
            if ffmpeg_timeout <= 0:
                raise WindowsVideoError(
                    "Preparação do videoclipe excedeu o tempo limite",
                    "FFMPEG_TIMEOUT")
        try:
            _run_ffmpeg(ffmpeg, video_path, audio_path, out_path, op_dir,
                        _cancelled, ffmpeg_timeout)
        except BaseException:
            abort_event.set()
            raise
        if not _cache_matches(plan, out_path):
            raise WindowsVideoError(
                "ffmpeg produziu um MP4 inválido",
                "WINDOWS_MP4_INVALID_OUTPUT")
        if _cache_matches(plan, final_path):
            # Another process prepared the same clip meanwhile; do
            # not overwrite a file the player may already have open.
            return _result(plan, final_path, from_cache=True)
        try:
            os.replace(out_path, final_path)  # atomic, same filesystem
        except OSError as exc:
            if is_disk_full(exc):
                raise _disk_full_error()
            # Concrete locked-destination handling only: if the
            # file already there is a valid match (player holding
            # it open), serve it; otherwise a specific locked
            # error lets stream.py fall back to the muxed source.
            if _cache_matches(plan, final_path):
                return _result(plan, final_path, from_cache=True)
            raise WindowsVideoError(
                "Arquivo do videoclipe em uso por outro processo",
                "WINDOWS_MP4_CACHE_LOCKED")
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
    # Cache identity: the cache key prefers expectedVideoId, so a
    # plan whose expectedVideoId disagrees with its own video id
    # would read/write another video's cache file and hand it back
    # under this plan's identity. Refuse before any cache lookup.
    _expected = str(plan.get("expectedVideoId") or "")
    _own = str(plan.get("video_id") or plan.get("videoId") or "")
    if _expected and _own and _expected != _own:
        raise WindowsVideoError(
            "Stream de outro vídeo recusado", "IDENTITY_MISMATCH")
    directory = cache_dir(cache_directory)
    os.makedirs(directory, exist_ok=True)
    key = cache_key(plan)
    final_path = os.path.join(directory, key + ".mp4")
    registry_key = (os.path.abspath(directory), key)
    opener = opener or _innertube.googlevideo_urlopen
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
            except KeyboardInterrupt:
                entry["error"] = _cancelled_error()
                cleanup_cache(directory)
                raise entry["error"]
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
