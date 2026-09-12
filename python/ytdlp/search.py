"""Search and metadata extraction using yt-dlp."""

from typing import Dict, List, Optional

import yt_dlp


def search_youtube(query: str, max_results: int = 15) -> List[Dict]:
    if not query or not query.strip():
        raise ValueError("INVALID_QUERY: Informe o nome da música.")
    ydl_opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": True,
        "default_search": "ytsearch",
        "socket_timeout": 30,
        "noplaylist": True,
    }
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        result = ydl.extract_info(f"ytsearch{max_results}:{query.strip()}", download=False)
    if not result or "entries" not in result:
        return []

    tracks = []
    for entry in result["entries"]:
        if not entry:
            continue
        video_id = entry.get("id", "")
        # Com extract_flat: True, o campo 'uploader' pode não estar presente em
        # todos os resultados. Tentar múltiplas fontes para garantir que o canal
        # seja sempre retornado — o audioSourceService.js depende disso para
        # validar o canal Topic.
        uploader = (
            entry.get("uploader")
            or entry.get("channel")
            or entry.get("uploader_id")
            or entry.get("channel_id")
            or ""
        ).strip()
        tracks.append({
            "id": video_id,
            "title": entry.get("title", "Sem título"),
            "artist": uploader or "Desconhecido",
            "uploader": uploader or "Desconhecido",
            "channel": uploader or "",
            "duration": format_duration(entry.get("duration")),
            "url": entry.get("webpage_url") or f"https://www.youtube.com/watch?v={video_id}",
            "thumbnail": entry.get("thumbnail", ""),
            "view_count": entry.get("view_count", 0),
            "upload_date": entry.get("upload_date", ""),
        })
    return tracks


def extract_info(url: str) -> Dict:
    ydl_opts = {"quiet": True, "no_warnings": True, "socket_timeout": 30, "noplaylist": True}
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(url, download=False)
    if not info:
        raise ValueError("VIDEO_UNAVAILABLE: Não foi possível obter informações do vídeo.")
    uploader = (
        info.get("uploader")
        or info.get("channel")
        or info.get("uploader_id")
        or ""
    ).strip()
    return {
        "id": info.get("id", ""),
        "title": info.get("title", ""),
        "artist": uploader,
        "uploader": uploader,
        "channel": uploader,
        "description": info.get("description", ""),
        "duration": format_duration(info.get("duration")),
        "url": url,
        "thumbnail": info.get("thumbnail", ""),
        "view_count": info.get("view_count", 0),
        "like_count": info.get("like_count", 0),
        "upload_date": info.get("upload_date", ""),
        "categories": info.get("categories", []),
        "tags": info.get("tags", []),
    }


def get_audio_formats(url: str) -> List[Dict]:
    info = _extract_formats(url)
    formats = []
    for fmt in info.get("formats", []):
        if fmt.get("vcodec") == "none":
            formats.append({
                "format_id": fmt.get("format_id", ""),
                "ext": fmt.get("ext", ""),
                "acodec": fmt.get("acodec", ""),
                "abr": fmt.get("abr", 0) or 0,
                "filesize": format_filesize(fmt.get("filesize")),
                "quality": fmt.get("quality", 0),
            })
    formats.sort(key=lambda item: item["abr"], reverse=True)
    return formats


def get_video_formats(url: str) -> List[Dict]:
    info = _extract_formats(url)
    formats = []
    for fmt in info.get("formats", []):
        if fmt.get("vcodec") != "none":
            formats.append({
                "format_id": fmt.get("format_id", ""),
                "ext": fmt.get("ext", ""),
                "vcodec": fmt.get("vcodec", ""),
                "resolution": fmt.get("resolution", ""),
                "fps": fmt.get("fps", 0),
                "filesize": format_filesize(fmt.get("filesize")),
                "quality": fmt.get("quality", 0),
                "height": fmt.get("height", 0) or 0,
            })
    formats.sort(key=lambda item: item["height"], reverse=True)
    return formats


def _extract_formats(url: str) -> Dict:
    with yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True, "socket_timeout": 30, "noplaylist": True}) as ydl:
        info = ydl.extract_info(url, download=False)
    if not info:
        raise ValueError("VIDEO_UNAVAILABLE: Não foi possível obter formatos.")
    return info


def get_stream_url(url: str, format_id: Optional[str] = None) -> Optional[str]:
    from .stream import get_stream_url as extract_stream_url
    result = extract_stream_url(url, format_id, "audio")
    if not result.get("success"):
        return None
    return result.get("url")


def format_duration(seconds: Optional[int]) -> str:
    if seconds is None:
        return "00:00"
    seconds = int(seconds)
    hours = seconds // 3600
    minutes = (seconds % 3600) // 60
    secs = seconds % 60
    return f"{hours:02d}:{minutes:02d}:{secs:02d}" if hours else f"{minutes:02d}:{secs:02d}"


def format_filesize(size_bytes: Optional[int]) -> str:
    if size_bytes is None:
        return "N/A"
    size = float(size_bytes)
    for unit in ["B", "KB", "MB", "GB"]:
        if size < 1024:
            return f"{size:.1f} {unit}"
        size /= 1024
    return f"{size:.1f} TB"
