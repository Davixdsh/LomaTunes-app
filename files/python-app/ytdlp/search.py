"""Search and metadata through LomaTunes' own InnerTube provider only."""
from typing import Dict, List, Optional
from . import innertube

def last_search_info() -> Dict:
    return innertube.last_search_info()

def _search_music(query: str, max_results: int) -> List[Dict]:
    # Internal matching (flip, playlist import): always anonymous.
    return innertube.search_music(query, max_results)

def search_youtube(query: str, max_results: int = 15, search_type: str = "music",
                   personalized: bool = False) -> List[Dict]:
    if not query or not query.strip():
        raise ValueError("INVALID_QUERY: Informe o nome da música.")
    if search_type == "music":
        # personalized=True is only the user-facing Músicas search:
        # a connected web session may authenticate it (see
        # innertube.search_music). Clips never take this path.
        return innertube.search_music(query.strip(), max_results,
                                      personalized=personalized)
    tracks = innertube.search_video(query.strip(), max_results)
    cleaned = []
    for track in tracks:
        track = innertube._clean_track_artist_fields(track)
        track["duration"] = format_duration(track.get("duration"))
        track["artist"] = track.get("artist") or "Desconhecido"
        track["uploader"] = track.get("uploader") or track["artist"]
        track["channel"] = track.get("channel") or track["artist"]
        cleaned.append(track)
    return cleaned

def extract_info(url: str, expected_video_id: str = "") -> Dict:
    info = innertube._clean_track_artist_fields(
        innertube.extract_info(url, expected_video_id=expected_video_id))
    info["duration"] = format_duration(info.get("duration"))
    return info

def _format_rows(url: str, audio: bool,
                 expected_video_id: str = "") -> List[Dict]:
    rows = []
    for fmt in innertube.list_formats(
            url, expected_video_id=expected_video_id):
        mime = str(fmt.get("mimeType") or "")
        is_audio = mime.startswith("audio/")
        if is_audio != audio:
            continue
        ext = innertube._ext_for(mime, "audio" if audio else "video")
        row = {
            "format_id": str(fmt.get("itag", "")),
            "ext": ext,
            "acodec": innertube._codec(mime, "audio"),
            "vcodec": innertube._codec(mime, "video"),
            "abr": round(int(fmt.get("bitrate") or 0) / 1000),
            "filesize": format_filesize(int(fmt["contentLength"])) if str(fmt.get("contentLength", "")).isdigit() else "N/A",
            "quality": fmt.get("qualityLabel") or fmt.get("quality") or "",
            "height": int(fmt.get("height") or 0),
            "width": int(fmt.get("width") or 0),
            "fps": int(fmt.get("fps") or 0),
            "resolution": fmt.get("qualityLabel") or (f"{fmt.get('width')}x{fmt.get('height')}" if fmt.get("height") else ""),
        }
        rows.append(row)
    rows.sort(key=lambda item: item["abr"] if audio else item["height"], reverse=True)
    return rows

def get_audio_formats(url: str, expected_video_id: str = "") -> List[Dict]:
    return _format_rows(url, True, expected_video_id=expected_video_id)

def get_video_formats(url: str, expected_video_id: str = "") -> List[Dict]:
    return _format_rows(url, False, expected_video_id=expected_video_id)

def get_stream_url(url: str, format_id: Optional[str] = None) -> Optional[str]:
    from .stream import get_stream_url as extract_stream_url
    result = extract_stream_url(url, format_id, "audio")
    return result.get("url") if result.get("success") else None

def format_duration(seconds: Optional[int]) -> str:
    seconds = int(seconds or 0)
    hours, minutes, secs = seconds // 3600, (seconds % 3600) // 60, seconds % 60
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
