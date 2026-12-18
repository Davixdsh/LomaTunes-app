"""Search and metadata extraction using yt-dlp."""

import re
import time
from functools import partial
from threading import local
from typing import Dict, List, Optional

import yt_dlp

_catalog_worker = local()


def _music_client():
    """Each worker reuses its own catalog HTTP session."""
    client = getattr(_catalog_worker, "client", None)
    if client is None:
        from requests import Session
        from ytmusicapi import YTMusic

        session = Session()
        session.request = partial(session.request, timeout=(3.05, 8))
        client = YTMusic(requests_session=session)
        _catalog_worker.client = client
    return client


def get_search_suggestions(query: str, limit: int = 6) -> List[str]:
    """Return clean YouTube Music search suggestions for the live search box."""
    normalized = (query or "").strip()
    if len(normalized) < 2:
        return []

    safe_limit = max(1, min(int(limit or 6), 10))
    raw_suggestions = _music_client().get_search_suggestions(
        normalized, detailed_runs=False
    )
    suggestions = []
    seen = set()
    for value in raw_suggestions or []:
        if not isinstance(value, str):
            continue
        text = " ".join(value.split()).strip()
        key = text.casefold()
        if not text or key in seen:
            continue
        seen.add(key)
        suggestions.append(text)
        if len(suggestions) >= safe_limit:
            break
    return suggestions


def _enrich_search_result(ydl, item: Dict) -> Dict:
    """
    Fill in the metadata of a search result.

    Search uses extract_flat=True to be fast, but flat results
    may not contain channel/uploader correctly. That is why we run
    extract_info() only on the candidate video.
    """
    started = time.monotonic()
    video_id = item.get("id") or ""

    thumbnails = item.get("thumbnails") or []
    if not thumbnails and item.get("thumbnail"):
        thumbnails = [{"url": item["thumbnail"]}]
    result = {
        "id": video_id,
        "videoId": video_id,
        # Regular-YouTube search results are videos, never catalog
        # songs: without resultType the clip matcher/UI cannot tell a
        # music video from a "- Topic" audio track and rejects it.
        "resultType": "video",
        "videoType": item.get("videoType") or item.get("video_type"),
        "sourceName": "youtube",
        "title": item.get("title") or "",
        "artist": item.get("artist") or "",
        "artists": item.get("artists") or [],
        "album": item.get("album"),
        "description": item.get("description") or "",
        "channel_is_verified": item.get("channel_is_verified") is True,
        "categories": item.get("categories") or [],
        "track": item.get("track"),
        "is_live": bool(item.get("is_live")),
        "live_status": item.get("live_status"),
        "uploader": item.get("uploader") or "",
        "channel": item.get("channel") or "",
        "channel_id": item.get("channel_id") or "",
        "uploader_id": item.get("uploader_id") or "",
        "channel_url": item.get("channel_url") or "",
        "uploader_url": item.get("uploader_url") or "",
        "duration": item.get("duration") or 0,
        "duration_seconds": item.get("duration") or 0,
        "url": item.get("webpage_url") or item.get("url") or f"https://www.youtube.com/watch?v={video_id}",
        "uri": item.get("webpage_url") or item.get("url") or f"https://www.youtube.com/watch?v={video_id}",
        "thumbnail": item.get("thumbnail")
        or (thumbnails[-1].get("url") if thumbnails else ""),
        "thumbnails": thumbnails,
        "view_count": item.get("view_count") or 0,
        "upload_date": item.get("upload_date") or "",
    }

    # First try to use the data already present in the flat result.
    channel = (
        item.get("channel")
        or item.get("uploader")
        or ""
    )

    # If the channel name is missing, fetch the full metadata.
    if video_id and not channel:
        try:
            video_url = f"https://www.youtube.com/watch?v={video_id}"
            full = ydl.extract_info(video_url, download=False)

            if full:
                result["categories"] = full.get("categories") or result["categories"]
                result["track"] = full.get("track") or result["track"]
                result["artist"] = full.get("artist") or result["artist"]
                result["artists"] = full.get("artists") or result["artists"]
                result["album"] = full.get("album") or result["album"]
                result["description"] = full.get("description") or result["description"]
                result["channel_is_verified"] = full.get("channel_is_verified") is True
                result["is_live"] = bool(full.get("is_live"))
                result["live_status"] = full.get("live_status") or result["live_status"]
                result["title"] = full.get("title") or result["title"]
                result["duration"] = full.get("duration") or result["duration"]
                result["duration_seconds"] = result["duration"]
                result["thumbnail"] = full.get("thumbnail") or result["thumbnail"]
                if full.get("thumbnails"):
                    result["thumbnails"] = full["thumbnails"]
                result["view_count"] = full.get("view_count") or result["view_count"]
                result["upload_date"] = full.get("upload_date") or result["upload_date"]

                result["channel"] = full.get("channel") or ""
                result["channel_id"] = full.get("channel_id") or ""
                result["uploader"] = full.get("uploader") or ""
                result["uploader_id"] = full.get("uploader_id") or ""
                result["channel_url"] = full.get("channel_url") or ""
                result["uploader_url"] = full.get("uploader_url") or ""

                channel = (
                    full.get("channel")
                    or full.get("uploader")
                    or ""
                )

        except Exception as exc:
            print(
                f"[LomaTunesSearch] Não foi possível enriquecer "
                f"{video_id}: {type(exc).__name__}"
            )

    # IMPORTANT: artist is the identified channel/artist name,
    # never channel_id/uploader_id.
    result["artist"] = result["artist"] or channel

    # Never turn IDs into names.
    if result["artist"] in (
        result["channel_id"],
        result["uploader_id"],
    ):
        result["artist"] = channel or ""

    print(f"[SEARCH] stage=metadata id={video_id} ms={int((time.monotonic() - started) * 1000)} channel_present={bool(channel)}", flush=True)
    return result


def _search_music(query: str, max_results: int) -> List[Dict]:
    results = _music_client().search(query, filter="songs", limit=max_results)
    tracks = []
    seen = set()
    for item in results:
        video_id = item.get("videoId") or ""
        if (item.get("resultType") != "song" or not re.fullmatch(r"[A-Za-z0-9_-]{11}", video_id)
                or not item.get("title") or video_id in seen):
            continue
        seen.add(video_id)
        tracks.append({
            "id": video_id,
            "videoId": video_id,
            "title": item["title"],
            "artists": item.get("artists") or [],
            "album": item.get("album"),
            "duration": item.get("duration_seconds") or item.get("duration"),
            "thumbnails": item.get("thumbnails") or [],
            "uri": f"https://www.youtube.com/watch?v={video_id}",
            "sourceName": "youtube_music",
            "resultType": "song",
            "videoType": item.get("videoType"),
        })
        if len(tracks) >= max_results:
            break
    return tracks


def search_youtube(query: str, max_results: int = 15, search_type: str = "music") -> List[Dict]:
    if not query or not query.strip():
        raise ValueError("INVALID_QUERY: Informe o nome da música.")
    if search_type == "music":
        return _search_music(query.strip(), max_results)
    ydl_opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": True,
        "playlistend": max_results,
        "socket_timeout": 12,
        "noplaylist": True,
    }
    
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        result = ydl.extract_info(f"ytsearch{max_results}:{query.strip()}", download=False)
        if not result or not result.get("entries"):
            return []

        tracks = []
        seen = set()
        for entry in result["entries"]:
            if not entry:
                continue
            video_id = entry.get("id") or ""
            if not re.fullmatch(r"[A-Za-z0-9_-]{11}", video_id) or video_id in seen:
                continue
            seen.add(video_id)

            # Enrich the video data using the helper function
            track = _enrich_search_result(ydl, entry)

            # Format the duration and ensure friendly default values;
            # duration_seconds stays numeric for clip matching.
            track["duration_seconds"] = track.get("duration") or 0
            track["duration"] = format_duration(track.get("duration"))
            if not track.get("artist"):
                track["artist"] = "Desconhecido"
            if not track.get("uploader"):
                track["uploader"] = track["artist"]

            tracks.append(track)
            if len(tracks) >= max_results:
                break
            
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
        "artist": info.get("artist") or uploader,
        "artists": info.get("artists") or [],
        "track": info.get("track"),
        "album": info.get("album"),
        "channel_is_verified": info.get("channel_is_verified") is True,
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
