"""Direct stream extraction.

Automatic playback extracts one audio URL or a progressive/muxed HLS video
source. Legacy explicit file-download helpers remain available separately.
"""

import re
import time
from typing import Any, Dict, Optional

import yt_dlp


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


# ---------------------------------------------------------------------------
# Audio stream extraction
# ---------------------------------------------------------------------------

def get_audio_stream_url(url: str, quality: str = "high") -> Dict[str, Any]:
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
    return _extract(url, quality_map.get(quality, quality_map["high"]) + '/best[acodec!=none]', "audio")


# ---------------------------------------------------------------------------
# Video stream extraction
# ---------------------------------------------------------------------------

def get_video_stream_url(url: str, quality: str = "1080p") -> Dict[str, Any]:
    """Extract a direct URL for video streaming.

    CRITICAL: YouTube progressive streams (video+audio in one file) max out
    at ~720p. Higher resolutions require DASH (separate video+audio), which
    cannot be muxed on-the-fly for streaming. Therefore:

    - For streaming URLs: prefer HD progressive MP4 or muxed HLS.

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
    progressive = (
        f"best[ext=mp4][vcodec^=avc1][height>=720][height<={max_height}][acodec!=none]/"
        f"best[protocol^=m3u8][vcodec^=avc1][height>=720][height<={max_height}][acodec!=none]/"
        f"best[ext=mp4][vcodec^=avc1][height<={max_height}][acodec!=none]/"
        f"best[protocol^=m3u8][vcodec^=avc1][height<={max_height}][acodec!=none]/"
        f"best[protocol^=m3u8][height<={max_height}][acodec!=none][vcodec!=none]/"
        f"best[ext=mp4][height<={max_height}][acodec!=none][vcodec!=none]/"
        f"best[height<={max_height}][acodec!=none][vcodec!=none]"
    )
    result = _extract(url, progressive, "video")
    if result.get("success") or result.get("code") != "YTDLP_FORMAT_NOT_FOUND":
        return result
    # A format absent from one public client may exist in another. This is
    # one bounded retry, only for missing formats; private/auth/removed-video
    # errors are returned unchanged. Both paths extract URLs without media
    # downloads and still require one source containing video AND audio.
    print("[LomaTunesStream] stage=VIDEO_CLIENT_RETRY client=android reason=format-not-found", flush=True)
    alternate = _extract(url, progressive, "video", player_client="android")
    alternate["extraction_attempts"] = [
        {"client": "default", "code": result.get("code"), "ms": result.get("extraction_ms")},
        {"client": "android", "code": alternate.get("code"), "success": alternate.get("success", False), "ms": alternate.get("extraction_ms")},
    ]
    return alternate


# ---------------------------------------------------------------------------
# Generic stream URL extraction
# ---------------------------------------------------------------------------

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

            # Log the selected format for diagnostics.
            print(
                f"[LomaTunesStream] stage=EXTRACT type={media_type} "
                f"format_id={result.get('format_id', '')} ext={ext} "
                f"mime_type={mime_type} vcodec={vcodec} acodec={acodec} "
                f"height={height} abr={info.get('abr', 0)}"
            )

            # Tempo gasto no yt-dlp (uma única chamada já resolve info + URL
            # direta: `skip_download=True`, sem baixar bytes de mídia).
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
