"""Direct stream extraction.

Automatic playback extracts one audio URL or a progressive/muxed HLS video
source. Legacy explicit file-download helpers remain available separately.
"""

import os
import re
import time
import urllib.error
import urllib.request
from typing import Any, Dict, Optional

import yt_dlp

from . import innertube


def _safe_message(message: str) -> str:
    """Preserve the provider message without retaining signed URL queries."""
    text = str(message or '')
    cursor = 0
    while True:
        matches = [index for index in (text.find('https://', cursor), text.find('http://', cursor)) if index >= 0]
        if not matches:
            break
        start = min(matches)
        end = len(text)
        for delimiter in (' ', '\n', '\r', '\t', '"', "'", '<', '>'):
            delimiter_index = text.find(delimiter, start)
            if delimiter_index >= 0:
                end = min(end, delimiter_index)
        value = text[start:end]
        url_match = re.match(r'^(https?)://([^/?#]+)([^?#]*)', value)
        safe_value = 'URL_REDACTED'
        if url_match:
            safe_value = f'{url_match.group(1)}://{url_match.group(2)}{url_match.group(3) or "/"}'
        text = text[:start] + safe_value + text[end:]
        cursor = start + len(safe_value)
    return text[:4000]


_ERROR_MARKERS = {
    # "Requested format is not available" describes a missing playable
    # format, not a removed clip. Match it before the generic availability.
    "requested format": "YTDLP_FORMAT_NOT_FOUND",
    "formato de stream": "YTDLP_FORMAT_NOT_FOUND",
    "Sign in": "YTDLP_AUTH_REQUIRED",
    "login": "YTDLP_AUTH_REQUIRED",
    "Private video": "YTDLP_VIDEO_UNAVAILABLE",
    "Video unavailable": "YTDLP_VIDEO_UNAVAILABLE",
    "not available": "YTDLP_VIDEO_UNAVAILABLE",
    "captcha": "YTDLP_PROVIDER_BLOCKED",
    "bot": "YTDLP_PROVIDER_BLOCKED",
    "needs to be reloaded": "YTDLP_PROVIDER_BLOCKED",
    "forbidden": "YTDLP_PROVIDER_BLOCKED",
    "timed out": "YTDLP_TIMEOUT",
    "HTTP Error": "YTDLP_EXTRACTION_ERROR",
    "Unsupported URL": "YTDLP_EXTRACTION_ERROR",
    "format": "YTDLP_FORMAT_NOT_FOUND",
}


def _error(message: str, exception: Optional[BaseException] = None) -> Dict[str, Any]:
    safe_message = _safe_message(message)
    code = "YTDLP_EXTRACTION_ERROR"
    for marker, marker_code in _ERROR_MARKERS.items():
        if marker.lower() in safe_message.lower():
            code = marker_code
            break
    exception_class = type(exception).__name__ if exception else "YtDlpError"
    return {
        "success": False,
        "code": code,
        "stage": "YTDLP_EXTRACTION",
        "source": "YTDLP",
        "provider": "YOUTUBE",
        "exceptionClass": exception_class,
        "exceptionMessage": safe_message,
        "originalError": safe_message,
        "providerError": safe_message,
        "error": safe_message,
        "message": safe_message,
        "url": "",
    }


# ---------------------------------------------------------------------------
# MIME type mapping for ExoPlayer / Android MediaPlayer
# ---------------------------------------------------------------------------

_AUDIO_MIME_MAP = {
    "m4a": "audio/mp4",
    "mp4": "audio/mp4",
    "aac": "audio/mp4",
    "opus": "audio/webm",
    "webm": "audio/webm",
    "ogg": "audio/ogg",
}

_VIDEO_MIME_MAP = {
    "mp4": "video/mp4",
    "webm": "video/webm",
    "mkv": "video/x-matroska",
}


def _detect_mime_type(ext: str, media_type: str) -> str:
    """Return a MIME type that ExoPlayer can decode, based on file extension."""
    ext_lower = (ext or '').lower().lstrip('.')
    if media_type == 'audio':
        return _AUDIO_MIME_MAP.get(ext_lower, 'audio/mp4')
    return _VIDEO_MIME_MAP.get(ext_lower, 'video/mp4')


def _acodec_for_ext(ext: str) -> str:
    """Best-effort codec label for logging."""
    ext_lower = (ext or '').lower().lstrip('.')
    if ext_lower in ('m4a', 'mp4', 'aac'):
        return 'aac'
    if ext_lower == 'opus':
        return 'opus'
    if ext_lower == 'webm':
        return 'opus'  # webm audio on YouTube is typically opus
    return ext_lower or 'unknown'


def _base_opts(format_spec: str, player_client: Optional[str] = None) -> Dict[str, Any]:
    options = {
        "format": format_spec,
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 12,
        "retries": 1,
        "fragment_retries": 1,
        "noplaylist": True,
        "skip_download": True,
        "check_formats": False,
        "geo_bypass": True,
    }
    if player_client:
        options["extractor_args"] = {"youtube": {"player_client": [player_client]}}
    return options



# Retry clients must exist in the pinned yt-dlp. The old
# The previously used music/tv client names no longer exist in yt-dlp:
# yt-dlp silently fell back to the default client, so an auth-blocked
# extraction repeated the same request three times and never recovered.
# visionos still exposes the AAC/m4a audio format and android_vr exposes a
# muxed MP4; neither currently requires a GVS PO token for these formats.
_RETRY_CLIENTS = {
    "audio": ("visionos", "android_vr"),
    "video": ("android_vr", "visionos"),
}
_RETRYABLE_CODES = (
    "YTDLP_AUTH_REQUIRED",
    "YTDLP_PROVIDER_BLOCKED",
    "YTDLP_FORMAT_NOT_FOUND",
)


def _retry_after_block(url, format_spec, media_type, first_result):
    attempts = [{
        "client": "default", "code": first_result.get("code"),
        "success": False, "ms": first_result.get("extraction_ms"),
        "probe_status": first_result.get("probe_status"),
    }]
    alternate = first_result
    for client in _RETRY_CLIENTS.get(media_type, _RETRY_CLIENTS["audio"]):
        print(f"[LomaTunesStream] stage={media_type.upper()}_CLIENT_RETRY "
              f"client={client} reason={alternate.get('code')}", flush=True)
        alternate = _extract(url, format_spec, media_type, player_client=client)
        attempts.append({
            "client": client, "code": alternate.get("code"),
            "success": alternate.get("success", False),
            "ms": alternate.get("extraction_ms"),
            "probe_status": alternate.get("probe_status"),
        })
        if alternate.get("success"):
            break
        if alternate.get("code") not in _RETRYABLE_CODES:
            break
    alternate["extraction_attempts"] = attempts
    return alternate

# ---------------------------------------------------------------------------
# Audio stream extraction
# ---------------------------------------------------------------------------

def get_audio_stream_url(url: str, quality: str = "high", alternate_client: bool = False) -> Dict[str, Any]:
    """Extract a direct URL for audio streaming.

    Format selection priorities:
    1. AAC in m4a container (best ExoPlayer/MediaCodec compatibility)
    2. AAC in mp4 container
    3. Opus in webm container (good quality but less universal on older devices)
    4. Any audio stream (absolute fallback)

    Quality floors ensure we never select extremely low bitrate audio.
    """
    quality_map = {
        "low": "worstaudio[ext=m4a][abr>=64]/worstaudio[ext=mp4][abr>=64]/worstaudio",
        "medium": "bestaudio[ext=m4a][abr>=96]/bestaudio[ext=mp4][abr>=96]/bestaudio[abr>=96]/bestaudio",
        "high": (
            "bestaudio[ext=m4a][abr>=128]/"
            "bestaudio[ext=m4a]/"
            "bestaudio[ext=mp4][abr>=128]/"
            "bestaudio[ext=mp4]/"
            "bestaudio[abr>=128]/"
            "bestaudio"
        ),
        "best": (
            "bestaudio[ext=m4a]/"
            "bestaudio[ext=mp4]/"
            "bestaudio[ext=opus]/"
            "bestaudio"
        ),
    }
    format_spec = quality_map.get(quality, quality_map["high"]) + '/best[acodec!=none]'
    try:
        return innertube.get_stream(url, "audio", quality, alternate_first=alternate_client)
    except Exception:
        pass
    if alternate_client:
        # The player already refused a default-client URL: go straight to
        # the alternate clients (different format/host/signature) instead
        # of re-extracting the same client that just failed.
        return _retry_after_block(url, format_spec, "audio", {
            "code": "PLAYER_LOAD_ERROR", "success": False,
        })
    result = _extract(url, format_spec, "audio")
    # The default client can hit an auth/bot block, return no compatible
    # format, or return a signed URL the CDN then rejects with 403/410
    # (missing PO token). All three are client-dependent, so try the
    # current alternate clients before giving up.
    if result.get("success") or result.get("code") not in _RETRYABLE_CODES:
        return result
    return _retry_after_block(url, format_spec, "audio", result)


# ---------------------------------------------------------------------------
# Video stream extraction
# ---------------------------------------------------------------------------

def get_video_stream_url(url: str, quality: str = "1080p") -> Dict[str, Any]:
    """Extract a direct URL for video streaming.

    CRITICAL: YouTube progressive streams (video+audio in one file) max out
    at ~720p. Higher resolutions require DASH (separate video+audio), which
    cannot be muxed on-the-fly for streaming. Therefore:

    - For streaming URLs: prefer HD progressive MP4 or muxed HLS.
    - For file downloads: we use bestvideo+bestaudio and merge with ffmpeg.

    The selector respects the requested height ceiling and prefers H.264.
    Lower resolutions are a logged fallback when HD is unavailable.
    """
    height_map = {
        "360p": 360, "480p": 480, "720p": 720,
        "1080p": 1080, "1440p": 1440,
    }
    max_height = height_map.get(quality, 1080)

    # One playable source: progressive MP4 or muxed HLS. Never return a
    # video-only DASH URL to expo-av. Prefer HD, then an available lower
    # resolution instead of making a clip unplayable solely for its height.
    try:
        return innertube.get_stream(url, "video", quality)
    except Exception:
        pass
    muxed = f"[height<={max_height}][acodec!=none][vcodec!=none]"
    hd = []
    for floor in (1080, 720):
        if floor <= max_height:
            for container in ("[protocol^=m3u8]", "[ext=mp4]"):
                hd.append(f"best{container}[vcodec^=avc1][height>={floor}]{muxed}")
    progressive = "/".join([
        *hd,
        f"best[protocol^=m3u8][vcodec^=avc1]{muxed}",
        f"best[ext=mp4][vcodec^=avc1]{muxed}",
        f"best[protocol^=m3u8]{muxed}",
        f"best[ext=mp4]{muxed}",
        f"best{muxed}",
    ])
    result = _extract(url, progressive, "video")
    if not result.get("success") and result.get("code") in _RETRYABLE_CODES:
        return _retry_after_block(url, progressive, "video", result)
    height = result.get("height") or 0
    below_hd = result.get("success") and max_height >= 720 and 0 < height < 720
    if not below_hd:
        return result
    # Try alternate clients before accepting an SD source. Preserve the
    # playable first source if no alternate offers an improvement.
    alternate = _retry_after_block(
        url, progressive, "video",
        {**result, "success": False, "code": "YTDLP_FORMAT_NOT_FOUND"})
    if not alternate.get("success") or (alternate.get("height") or 0) <= height:
        return result
    return alternate


# ---------------------------------------------------------------------------
# Generic stream URL extraction
# ---------------------------------------------------------------------------

def get_stream_url(url: str, format_id: Optional[str] = None, media_type: str = "audio") -> Dict[str, Any]:
    if format_id:
        return _extract(url, format_id, media_type)
    return get_audio_stream_url(url) if media_type == "audio" else get_video_stream_url(url)


# ---------------------------------------------------------------------------
# Video file download (bestvideo + bestaudio → merge with ffmpeg → MP4)
# ---------------------------------------------------------------------------

def _video_file_opts(
    height: int,
    download_dir: str,
    ffmpeg_dir: Optional[str],
    player_client: Optional[str] = None,
) -> Dict[str, Any]:
    """Options for downloading video+audio and merging into ONE MP4 file with ffmpeg.

    Prefer H.264 (avc1) in MP4 + AAC (m4a): maximum compatibility with the
    devices' MediaCodec/ExoPlayer. Respect the requested resolution
    limit (720p–1440p). Fall back to generic mp4, then to a single
    progressive format and, finally, anything combinable.

    `player_client` restricts the YouTube client (e.g. "android") used for
    extraction/download. On many networks the web/tv client is restricted for
    large DASH downloads (403/sign-in/bot), while the Android app
    context remains allowed — without lowering the chosen resolution.
    """
    fmt = (
        f"bestvideo[ext=mp4][vcodec^=avc1][height<={height}]+bestaudio[ext=m4a]/"
        f"bestvideo[ext=mp4][height<={height}]+bestaudio[ext=m4a]/"
        f"bestvideo[ext=mp4][height<={height}]+bestaudio/"
        f"bestvideo[ext=mp4]+bestaudio[ext=m4a]/"
        f"bestvideo[ext=mp4]+bestaudio/"
        f"bestvideo+bestaudio[ext=m4a]/"
        f"bestvideo+bestaudio/"
        f"best[ext=mp4][vcodec!=none][acodec!=none]/"
        f"best"
    )
    opts = {
        "format": fmt,
        "outtmpl": os.path.join(download_dir, "%(id)s.%(ext)s"),
        "merge_output_format": "mp4",
        "skip_download": False,
        "noprogress": True,
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 30,
        "retries": 3,
        "fragment_retries": 3,
        "noplaylist": True,
        "check_formats": False,
        "geo_bypass": True,
        "concurrent_fragment_downloads": 4,
        "restrictfilenames": True,
    }
    if ffmpeg_dir:
        opts["ffmpeg_location"] = ffmpeg_dir
    if player_client:
        opts["extractor_args"] = {"youtube": {"player_client": [player_client]}}
    return opts


def _looks_blocked(text: str) -> bool:
    """Detect provider blocking/denial (403, bot, captcha, etc.)."""
    lowered = (text or "").lower()
    return any(
        marker in lowered
        for marker in (
            "403",
            "forbidden",
            "bot",
            "captcha",
            "needs to be reloaded",
            "unable to download",
            "not available",
            "sign in",
            "login",
        )
    )


def _download_video(url: str, opts: Dict[str, Any], download_dir: str):
    """Download and return (MP4 path, error). `path` is None on failure."""
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
        path = ydl.prepare_filename(info)
        if path and not path.lower().endswith(".mp4"):
            path = path.rsplit(".", 1)[0] + ".mp4"
        if not os.path.isfile(path):
            path = os.path.join(download_dir, _video_id(url) + ".mp4")
        if not os.path.isfile(path) or os.path.getsize(path) <= 0:
            return None, _error("Não foi possível gerar o arquivo de vídeo")
        return path, None
    except Exception as exc:
        return None, _error(str(exc), exc)


def _progressive_opts(download_dir: str) -> Dict[str, Any]:
    """Fallback: progressive MP4 (audio+video in one file) via the android client.

    The android client delivers format 18 (h264 360p + AAC) in a single
    file, without DASH/HLS or merge — the same mobile-app context a
    real Android device uses. On networks where YouTube restricts the
    web/tv_embedded client (HTTP 403 on download), this context is usually accepted.
    """
    return {
        "format": "best[ext=mp4][acodec!=none]/best[ext=mp4]/best",
        "outtmpl": os.path.join(download_dir, "%(id)s.%(ext)s"),
        "extractor_args": {"youtube": {"player_client": ["android"]}},
        "merge_output_format": "mp4",
        "skip_download": False,
        "noprogress": True,
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 30,
        "retries": 3,
        "fragment_retries": 3,
        "noplaylist": True,
        "check_formats": False,
        "geo_bypass": True,
        "concurrent_fragment_downloads": 4,
        "restrictfilenames": True,
    }


def _video_id(url: str) -> str:
    match = re.search(r"[?&]v=([\w-]{6,})", url)
    if match:
        return match.group(1)
    import hashlib
    return "vid_" + hashlib.sha1(url.encode("utf-8")).hexdigest()[:12]


def get_video_file(url: str, quality: str = "720p", download_dir: Optional[str] = None, ffmpeg_dir: Optional[str] = None) -> Dict[str, Any]:
    """Download the video (bestvideo+bestaudio) and deliver a single MP4 with audio.

    Without ffmpeg, modern YouTube offers no progressive MP4 (audio+video in a
    single file); the APK now bundles the binary and the merge happens locally.
    The finished file stays in the app cache and is reused on replays.

    Resolution: 720p–1440p (no artificial limit below 720p).
    """
    if not url.startswith(("https://", "http://")):
        return _error("Unsupported URL")

    height_map = {"360p": 360, "480p": 480, "720p": 720, "1080p": 1080, "1440p": 1440}
    height = height_map.get(quality, 720)

    download_dir = download_dir or os.path.expanduser("~")
    os.makedirs(download_dir, exist_ok=True)

    expected = os.path.join(download_dir, _video_id(url) + ".mp4")
    if os.path.isfile(expected) and os.path.getsize(expected) > 0 and _mp4_looks_complete(expected):
        result = _video_file_result(expected, url)
        if result.get("success"):
            result["fromCache"] = True
            return result

    # A partial/interrupted file (e.g. cancelled merge) cannot be used
    # as cache: discard it and download again instead of playing a broken MP4.
    if os.path.isfile(expected):
        try:
            os.remove(expected)
        except OSError:
            pass

    # Light cleanup: safety net for old leftovers (7 days — the policy
    # of 3 days unused / never-used version belongs to CacheMaintenanceService, which
    # runs in the background and knows the playback window). It also removes the
    # .part/.ytdl files for this video (cancelled in previous attempts) so
    # yt-dlp starts clean.
    video_id = _video_id(url)
    _remove_stale_video_partials(download_dir, video_id)
    try:
        now = __import__("time").time()
        for name in os.listdir(download_dir):
            if not name.endswith((".mp4", ".m4a", ".part", ".ytdl")):
                continue
            path = os.path.join(download_dir, name)
            if os.path.isfile(path) and name != os.path.basename(expected) and now - os.path.getmtime(path) > 7 * 24 * 3600:
                try:
                    os.remove(path)
                except OSError:
                    pass
    except OSError:
        pass

    # 1) High quality: bestvideo (h264, 720p–1440p) + bestaudio (m4a) -> merge
    #    with ffmpeg, using yt-dlp's default client.
    path, error = _download_video(url, _video_file_opts(height, download_dir, ffmpeg_dir), download_dir)
    if path:
        return _video_file_result(path, url)

    first_message = (error or {}).get("exceptionMessage", "") or ""
    print(f"[LomaTunesStream] video_file merge default-client falhou: {first_message[:200]}")

    # Irreversible errors (removed/private video/invalid URL) do not change with
    # the client: return right away with the correct message, with no extra attempts.
    if _is_fatal_video_error(first_message):
        return error or _error(first_message or "Não foi possível gerar o arquivo de vídeo")

    # 2) Same merge (same 720p–1440p resolution), now forcing the
    #    'android' client. On many networks the web/tv client is restricted for
    #    full DASH downloads (HTTP 403 / "Sign in to confirm you're not a
    #    bot"), while the Android app context is still accepted.
    android_opts = _video_file_opts(height, download_dir, ffmpeg_dir, player_client="android")
    path, android_error = _download_video(url, android_opts, download_dir)
    if path:
        return _video_file_result(path, url)

    android_message = (android_error or {}).get("exceptionMessage", "") or ""
    print(f"[LomaTunesStream] video_file merge android-client falhou: {android_message[:200]}")

    # 3) Last resort: a single progressive file (audio+video in the same
    #    file, without DASH/HLS or merge) via the android client. It is tried for
    #    ANY merge failure — the priority is that the video plays (picture+audio),
    #    even at a lower resolution than preferred.
    path, fallback_error = _download_video(url, _progressive_opts(download_dir), download_dir)
    if path:
        return _video_file_result(path, url)

    fallback_message = (fallback_error or {}).get("exceptionMessage", "") or ""
    print(f"[LomaTunesStream] video_file fallback progressivo falhou: {fallback_message[:200]}")

    # Prefer the most informative message (the first one, when available).
    final_error = android_error or error or fallback_error
    final_message = (final_error or {}).get("exceptionMessage", "") or ""
    if not final_message:
        final_message = f"{first_message} | {android_message} | {fallback_message}".strip(" |")
    return _error(final_message or "Não foi possível gerar o arquivo de vídeo")


def _is_fatal_video_error(message: str) -> bool:
    """Errors no client switch can fix: removed/private video/invalid URL."""
    lowered = (message or "").lower()
    markers = (
        "video unavailable",
        "private video",
        "this video is unavailable",
        "unsupported url",
        "not available",
        "invalid url",
        "video removed",
    )
    return any(marker in lowered for marker in markers)


def _mp4_looks_complete(path: str, min_bytes: int = 256 * 1024) -> bool:
    """Light validation of an MP4 before using it as cache.

    A merge (ffmpeg) cancelled mid-process can leave a partial/
    unfinished `<id>.mp4` file, which ExoPlayer cannot play.
    A finished MP4 has the 'ftyp' box at the start and the 'moov' box
    (written last by ffmpeg during the merge, without faststart) at the end of the
    file; a truncated/interrupted file does not pass this check and
    is discarded (re-download instead of playing a broken file).
    """
    try:
        size = os.path.getsize(path)
        if size < min_bytes:
            return False
        with open(path, "rb") as fh:
            head = fh.read(16)
            if b"ftyp" not in head[:12]:
                return False
            # moov at the start (faststart/progressive) or at the end (default merge).
            if b"moov" in head[:16]:
                return True
            tail_len = min(4 * 1024 * 1024, size)
            fh.seek(size - tail_len)
            return b"moov" in fh.read()
    except OSError:
        return False


def _remove_stale_video_partials(download_dir: str, video_id: str) -> None:
    """Remove leftovers (.part/.ytdl) from cancelled downloads of the same video.

    A cancellation mid-DASH-download leaves `<id>.<fmt>.part`; if the
    final file does not exist, yt-dlp might try to resume/overwrite
    inconsistently. Always clean up before downloading again.
    """
    try:
        for name in os.listdir(download_dir):
            if not name.startswith(video_id) or not name.endswith((".part", ".ytdl")):
                continue
            path = os.path.join(download_dir, name)
            if os.path.isfile(path):
                try:
                    os.remove(path)
                except OSError:
                    pass
    except OSError:
        pass


def _video_file_result(path: str, url: str) -> Dict[str, Any]:
    result = {
        "success": True,
        "filePath": path,
        "ext": "mp4",
        "container": "mp4",
        "protocol": "local-file",
        "type": "video",
        "fromCache": False,
        "url": "",
        "fileSize": os.path.getsize(path) if os.path.isfile(path) else 0,
    }
    return result


# ---------------------------------------------------------------------------
# Audio file download
# ---------------------------------------------------------------------------

_AUDIO_EXTS = (".m4a", ".mp4", ".webm", ".opus", ".aac")


def _audio_file_opts(download_dir: str, fmt: str) -> Dict[str, Any]:
    """Options for downloading ONE audio stream (m4a/AAC preferred).

    Does not use ffmpeg: the audio is a single file. yt-dlp downloads with the
    correct client headers (User-Agent, etc.) it used during extraction,
    eliminating the HTTP 403 ExoPlayer gets when fetching the signed URL with
    a generic User-Agent.
    """
    return {
        "format": fmt,
        "outtmpl": os.path.join(download_dir, "%(id)s.%(ext)s"),
        "skip_download": False,
        "noprogress": True,
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 30,
        "retries": 3,
        "fragment_retries": 3,
        "noplaylist": True,
        "check_formats": False,
        "geo_bypass": True,
        "concurrent_fragment_downloads": 4,
        "restrictfilenames": True,
        # Never convert/re-extract the audio; keep the original m4a container.
        "postprocessors": [],
    }


def _audio_file_result(path: str, url: str, from_cache: bool = False) -> Dict[str, Any]:
    ext = os.path.splitext(path)[1].lstrip(".") or "m4a"
    return {
        "success": True,
        "filePath": path,
        "ext": ext,
        "container": ext,
        "protocol": "local-file",
        "type": "audio",
        "fromCache": from_cache,
        "url": "",
        "fileSize": os.path.getsize(path) if os.path.isfile(path) else 0,
    }


def get_audio_file(url: str, quality: str = "high", download_dir: Optional[str] = None, cleanup: bool = True) -> Dict[str, Any]:
    """Download the audio stream and deliver a playable local file.

    expo-av's ExoPlayer forces a generic User-Agent when fetching the
    signed googlevideo URL, which the CDN rejects with HTTP 403 on some networks.
    Downloading the file through yt-dlp itself (which uses the correct
    client User-Agent) removes that dependency and delivers a stable local file.

    Selected format: m4a (AAC) preferred, fallback to mp4/webm.
    Minimum quality guaranteed by a bitrate floor.
    """
    if not url.startswith(("https://", "http://")):
        return _error("Unsupported URL")

    quality_map = {
        "low": "worstaudio[ext=m4a][abr>=64]/worstaudio[ext=mp4][abr>=64]/worstaudio",
        "medium": "bestaudio[ext=m4a][abr>=96]/bestaudio[ext=mp4][abr>=96]/bestaudio[abr>=96]/bestaudio",
        "high": (
            "bestaudio[ext=m4a][abr>=128]/"
            "bestaudio[ext=m4a]/"
            "bestaudio[ext=mp4][abr>=128]/"
            "bestaudio[ext=mp4]/"
            "bestaudio[abr>=128]/"
            "bestaudio"
        ),
        "best": (
            "bestaudio[ext=m4a]/"
            "bestaudio[ext=mp4]/"
            "bestaudio[ext=opus]/"
            "bestaudio"
        ),
    }
    fmt = quality_map.get(quality, quality_map["high"])
    download_dir = download_dir or os.path.expanduser("~")
    os.makedirs(download_dir, exist_ok=True)

    base = os.path.join(download_dir, _video_id(url))
    for ext in _AUDIO_EXTS:
        cached = base + ext
        if os.path.isfile(cached) and os.path.getsize(cached) > 0:
            return _audio_file_result(cached, url, from_cache=True)

    # Light cleanup: safety net for old leftovers (7 days — the policy
    # of 3 days unused belongs to CacheMaintenanceService, in the background).
    try:
        now = __import__("time").time()
        for name in (os.listdir(download_dir) if cleanup else []):
            if not name.endswith(_AUDIO_EXTS) and not name.endswith((".part", ".ytdl")):
                continue
            path = os.path.join(download_dir, name)
            if os.path.isfile(path) and not path.startswith(base) and now - os.path.getmtime(path) > 7 * 24 * 3600:
                try:
                    os.remove(path)
                except OSError:
                    pass
    except OSError:
        pass

    try:
        with yt_dlp.YoutubeDL(_audio_file_opts(download_dir, fmt)) as ydl:
            info = ydl.extract_info(url, download=True)

        # Determine the actual filename yt-dlp used.
        path = None
        if info:
            path = ydl.prepare_filename(info)
            if path and not os.path.isfile(path):
                path = None

        # Fallback: derive from the video ID + expected extension.
        if not path or not os.path.isfile(path):
            path = base + ".m4a"
        if not os.path.isfile(path) or os.path.getsize(path) <= 0:
            # Try alternate extensions that yt-dlp may have used.
            for ext in _AUDIO_EXTS:
                alt = base + ext
                if os.path.isfile(alt) and os.path.getsize(alt) > 0:
                    path = alt
                    break
            else:
                return _error("Não foi possível baixar o arquivo de áudio")

        # Normalize the name for the deterministic cache key.
        canonical = base + os.path.splitext(path)[1]
        if path != canonical:
            try:
                import shutil
                if os.path.isfile(canonical):
                    os.remove(canonical)
                shutil.move(path, canonical)
                path = canonical
            except OSError:
                pass

        result = _audio_file_result(path, url)

        # Enrich the result with diagnostic information.
        if info:
            for key in ("acodec", "abr", "ext", "container", "mime_type"):
                if key in info:
                    result[key] = info[key]
            # Correct MIME type for ExoPlayer.
            result["mime_type"] = _detect_mime_type(result.get("ext", "m4a"), "audio")
            result["acodec"] = info.get("acodec", _acodec_for_ext(result.get("ext", "m4a")))

        return result
    except Exception as exc:
        return _error(str(exc), exc)


# ---------------------------------------------------------------------------
# Low-level extraction
# ---------------------------------------------------------------------------

def _probe_stream_url(stream_url: str, headers: Dict[str, Any]) -> Optional[int]:
    """Return the CDN status for a 1-byte ranged GET, or None if unknown.

    Extraction success is not playback success: a client whose format URL
    needs a PO token extracts fine and then gets HTTP 403 from the CDN.
    Android's ExoPlayer discovers that at load time and the shared retry
    re-extracts with the same client; on Windows we probe here so the
    alternate-client retry can pick a URL the CDN actually accepts.
    Only 403/410 are treated as rejection by the caller; transient network
    errors stay unknown and the native player reports them itself.
    """
    probe_headers = {
        str(name): str(value)
        for name, value in (headers or {}).items()
        if value is not None and str(name).lower() not in (
            "accept-encoding", "host", "range", "content-length", "connection")
    }
    probe_headers["Range"] = "bytes=0-0"
    request = urllib.request.Request(stream_url, headers=probe_headers)
    try:
        with urllib.request.urlopen(request, timeout=8) as response:
            response.read(1)
            return int(response.status)
    except urllib.error.HTTPError as exc:
        return int(exc.code)
    except Exception:
        return None


def _extract(url: str, format_spec: str, media_type: str, player_client: Optional[str] = None) -> Dict[str, Any]:
    if not url.startswith(("https://", "http://")):
        return _error("Unsupported URL")
    started = time.monotonic()
    try:
        with yt_dlp.YoutubeDL(_base_opts(format_spec, player_client)) as ydl:
            info = ydl.extract_info(url, download=False)
            if not info:
                return _error("Não foi possível obter informações do vídeo")
            stream_url = info.get("url")
            if not stream_url:
                return _error("Formato de stream não encontrado")

            # Determine the actual format extension and MIME type.
            ext = info.get("ext", "")
            if media_type == "audio" and not ext:
                ext = "m4a"
            elif media_type == "video" and not ext:
                ext = "mp4"

            mime_type = info.get("mime_type", "")
            if not mime_type:
                mime_type = _detect_mime_type(ext, media_type)

            # Determine actual codec for logging.
            acodec = info.get("acodec", "")
            vcodec = info.get("vcodec", "")
            height = info.get("height", 0)
            protocol = info.get("protocol", "https")
            playback_ext = 'm3u8' if 'm3u8' in protocol or '.m3u8' in stream_url.split('?')[0] else ext
            if media_type == 'video' and (acodec == 'none' or vcodec == 'none'):
                return _error('Formato de vídeo sem áudio ou sem imagem')
            if media_type == 'audio' and acodec == 'none':
                return _error('Formato selecionado não contém áudio')

            # Warn if the selected format is below 720p for video.
            if media_type == "video" and height and height < 720:
                print(
                    f"[LomaTunesStream] WARNING: selected video format has "
                    f"height={height} (HD unavailable; compatible fallback). "
                    f"format_id={info.get('format_id', '')} ext={ext}"
                )

            result = {
                "success": True,
                "url": stream_url,
                "title": info.get("title", ""),
                "duration": info.get("duration", 0),
                "format": info.get("format", ""),
                "format_id": info.get("format_id", ""),
                "ext": ext,
                "container": info.get("container", ""),
                "mime_type": mime_type,
                "protocol": protocol,
                "playback_ext": playback_ext,
                "http_headers": info.get("http_headers") or {
                    "User-Agent": "Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36",
                },
                "type": media_type,
                "player_client": player_client or "default",
            }
            for key in ("abr", "acodec", "height", "width", "vcodec", "fps"):
                if key in info:
                    result[key] = info[key]

            probe_status = _probe_stream_url(
                stream_url, result["http_headers"])
            result["probe_status"] = probe_status
            if probe_status is not None and probe_status not in (200, 206):
                rejected = _error(
                    f"Stream URL rejected by CDN with HTTP {probe_status}")
                rejected.update({
                    "code": "YTDLP_PROVIDER_BLOCKED",
                    "player_client": player_client or "default",
                    "format_id": result.get("format_id", ""),
                    "ext": ext,
                    "protocol": protocol,
                    "probe_status": probe_status,
                    "extraction_ms": int((time.monotonic() - started) * 1000),
                })
                print(
                    f"[LomaTunesStream] stage=PROBE_REJECTED type={media_type} "
                    f"client={player_client or 'default'} status={probe_status} "
                    f"format_id={result.get('format_id', '')}",
                    flush=True,
                )
                return rejected

            # Log the selected format for diagnostics.
            print(
                f"[LomaTunesStream] stage=EXTRACT type={media_type} "
                f"format_id={result.get('format_id', '')} ext={ext} "
                f"mime_type={mime_type} vcodec={vcodec} acodec={acodec} "
                f"height={height} abr={info.get('abr', 0)}"
            )

            # Time spent in yt-dlp (a single call already resolves info + direct
            # URL: `skip_download=True`, without downloading media bytes).
            elapsed_ms = int((time.monotonic() - started) * 1000)
            result["extraction_ms"] = elapsed_ms
            print(
                f"[EXTRACT] type={media_type} ms={elapsed_ms} "
                f"format_id={result.get('format_id', '')}",
                flush=True,
            )
            print(
                f"[URL] type={media_type} ms={elapsed_ms} ready=true ext={ext}",
                flush=True,
            )

            return result
    except Exception as exc:
        result = _error(str(exc), exc)
        result["player_client"] = player_client or "default"
        result["extraction_ms"] = int((time.monotonic() - started) * 1000)
        return result


def get_stream_info(url: str) -> Dict[str, Any]:
    try:
        with yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True, "socket_timeout": 30, "noplaylist": True}) as ydl:
            info = ydl.extract_info(url, download=False)
            if not info:
                return _error("Não foi possível obter informações do vídeo")
            audio_formats = []
            video_formats = []
            for fmt in info.get("formats", []):
                item = {
                    "format_id": fmt.get("format_id", ""),
                    "ext": fmt.get("ext", ""),
                    "url": fmt.get("url", ""),
                    "filesize": fmt.get("filesize", 0),
                }
                if fmt.get("vcodec") == "none":
                    item.update({
                        "acodec": fmt.get("acodec", ""),
                        "abr": fmt.get("abr", 0) or 0,
                        "mime_type": _detect_mime_type(fmt.get("ext", ""), "audio"),
                    })
                    audio_formats.append(item)
                elif fmt.get("acodec") != "none":
                    item.update({
                        "vcodec": fmt.get("vcodec", ""),
                        "height": fmt.get("height", 0) or 0,
                        "width": fmt.get("width", 0) or 0,
                        "fps": fmt.get("fps", 0),
                        "mime_type": _detect_mime_type(fmt.get("ext", ""), "video"),
                    })
                    video_formats.append(item)
            return {
                "success": True,
                "title": info.get("title", ""),
                "duration": info.get("duration", 0),
                "thumbnail": info.get("thumbnail", ""),
                "audio_formats": audio_formats,
                "video_formats": video_formats,
                "audio_count": len(audio_formats),
                "video_count": len(video_formats),
            }
    except Exception as exc:
        return _error(str(exc), exc)
