"""Direct stream extraction without ffmpeg merging.

Audio uses a single m4a stream where available. Video uses a progressive MP4
containing both audio and video; DASH video-only formats are intentionally not
selected because expo-av cannot mux them and the APK does not bundle ffmpeg.
"""

import re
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
    "Sign in": "YTDLP_AUTH_REQUIRED",
    "login": "YTDLP_AUTH_REQUIRED",
    "Private video": "YTDLP_VIDEO_UNAVAILABLE",
    "Video unavailable": "YTDLP_VIDEO_UNAVAILABLE",
    "not available": "YTDLP_VIDEO_UNAVAILABLE",
    "captcha": "YTDLP_PROVIDER_BLOCKED",
    "bot": "YTDLP_PROVIDER_BLOCKED",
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


def _base_opts(format_spec: str) -> Dict[str, Any]:
    return {
        "format": format_spec,
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 30,
        "retries": 3,
        "fragment_retries": 3,
        "noplaylist": True,
        "skip_download": True,
        "check_formats": False,
        "geo_bypass": True,
    }


def get_audio_stream_url(url: str, quality: str = "high") -> Dict[str, Any]:
    # O expo-av/MediaPlayer reproduz um arquivo de áudio único; não usar
    # bestvideo+bestaudio porque a APK não inclui ffmpeg para muxar os dois.
    # m4a/mp4 é preferido por ser suportado de forma consistente no Android TV.
    quality_map = {
        "low": "worstaudio[ext=m4a]/worstaudio[ext=mp4]/worstaudio",
        "medium": "bestaudio[ext=m4a][abr<=128]/bestaudio[ext=m4a]/bestaudio[abr<=128]/bestaudio",
        "high": "bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio",
        "best": "bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio",
    }
    return _extract(url, quality_map.get(quality, quality_map["high"]), "audio")


def get_video_stream_url(url: str, quality: str = "1080p") -> Dict[str, Any]:
    height = {"360p": 360, "480p": 480, "720p": 720, "1080p": 1080}.get(quality)
    # O expo-av/ExoPlayer reproduz um único arquivo progressivo (áudio + vídeo
    # no mesmo stream). bestvideo+bestaudio NÃO é usado porque o APK não inclui
    # ffmpeg para mux. O seletor prefere a maior qualidade progressiva mp4
    # disponível e só então cai para qualquer container progressivo.
    progressive = "best[ext=mp4][vcodec!=none][acodec!=none]"
    if height:
        progressive = f"best[ext=mp4][height<={height}][vcodec!=none][acodec!=none]/{progressive}"
    selector = progressive + "/best[vcodec!=none][acodec!=none]"
    return _extract(url, selector, "video")


def get_stream_url(url: str, format_id: Optional[str] = None, media_type: str = "audio") -> Dict[str, Any]:
    if format_id:
        return _extract(url, format_id, media_type)
    return get_audio_stream_url(url) if media_type == "audio" else get_video_stream_url(url)


def _extract(url: str, format_spec: str, media_type: str) -> Dict[str, Any]:
    if not url.startswith(("https://", "http://")):
        return _error("Unsupported URL")
    try:
        with yt_dlp.YoutubeDL(_base_opts(format_spec)) as ydl:
            info = ydl.extract_info(url, download=False)
            if not info:
                return _error("Não foi possível obter informações do vídeo")
            stream_url = info.get("url")
            if not stream_url:
                return _error("Formato de stream não encontrado")
            result = {
                "success": True,
                "url": stream_url,
                "title": info.get("title", ""),
                "duration": info.get("duration", 0),
                "format": info.get("format", ""),
                "format_id": info.get("format_id", ""),
                "ext": info.get("ext", "m4a" if media_type == "audio" else "mp4"),
                "container": info.get("container", ""),
                "mime_type": info.get("mime_type", ""),
                "protocol": info.get("protocol", "https"),
                "http_headers": info.get("http_headers") or {
                    "User-Agent": "Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36",
                },
                "type": media_type,
            }
            for key in ("abr", "acodec", "height", "width", "vcodec", "fps"):
                if key in info:
                    result[key] = info[key]
            return result
    except Exception as exc:
        return _error(str(exc), exc)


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
                    item.update({"acodec": fmt.get("acodec", ""), "abr": fmt.get("abr", 0)})
                    audio_formats.append(item)
                elif fmt.get("acodec") != "none":
                    item.update({"vcodec": fmt.get("vcodec", ""), "height": fmt.get("height", 0), "width": fmt.get("width", 0), "fps": fmt.get("fps", 0)})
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
