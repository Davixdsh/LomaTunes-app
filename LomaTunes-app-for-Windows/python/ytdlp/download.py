"""
download.py - Download module using yt-dlp

This module manages audio/video downloads using yt-dlp,
with support for progress, cancellation and error handling.

Usage:
    import download
    download.start_download(url, output_path, format_id, "audio", "download_123", context)
"""

import yt_dlp
import threading
from typing import Optional, Dict, Any

# Global storage of active downloads
active_downloads: Dict[str, Dict[str, Any]] = {}
download_lock = threading.Lock()


def progress_hook(d: Dict[str, Any], download_id: str, context: Any) -> None:
    """
    Progress hook called by yt-dlp during the download.
    
    Args:
        d: Dictionary with progress information
        download_id: Unique download ID
        context: React Native context for sending events
    """
    if d.get('status') == 'downloading':
        # Calculate progress
        total = d.get('total_bytes') or d.get('total_bytes_estimate', 0)
        downloaded = d.get('downloaded_bytes', 0)
        
        if total and total > 0:
            progress = (downloaded / total) * 100
        else:
            progress = 0
        
        # Update global status
        with download_lock:
            if download_id in active_downloads:
                active_downloads[download_id]['progress'] = progress
                active_downloads[download_id]['status'] = 'downloading'
        
        # Send progress event (via callback or log)
        # Note: The Python module is server-side. To integrate with React Native,
        # use an HTTP endpoint or WebSocket instead of RCTDeviceEventEmitter.
        if context and hasattr(context, 'emit'):
            try:
                params = {
                    'downloadId': download_id,
                    'progress': progress,
                    'status': 'downloading',
                    'filename': d.get('filename', ''),
                    'speed': d.get('speed', 0),
                    'eta': d.get('eta', 0),
                }
                context.emit('downloadProgress', params)
            except Exception as e:
                print(f"Erro ao enviar progresso: {e}")
        else:
            # Debug log when context is not available
            print(f"[Download {download_id}] Progresso: {progress:.1f}%")
    
    elif d.get('status') == 'finished':
        # Download completed
        filename = d.get('filename', '')
        
        with download_lock:
            if download_id in active_downloads:
                active_downloads[download_id]['progress'] = 100
                active_downloads[download_id]['status'] = 'completed'
                active_downloads[download_id]['filename'] = filename
        
        # Send completion event
        if context and hasattr(context, 'emit'):
            try:
                params = {
                    'downloadId': download_id,
                    'filePath': filename,
                    'status': 'completed',
                    'progress': 100,
                }
                context.emit('downloadComplete', params)
            except Exception as e:
                print(f"Erro ao enviar conclusão: {e}")
        else:
            print(f"[Download {download_id}] Concluído: {filename}")
    
    elif d.get('status') == 'error':
        # Download error
        error_msg = str(d.get('error', 'Erro desconhecido'))
        
        with download_lock:
            if download_id in active_downloads:
                active_downloads[download_id]['status'] = 'error'
                active_downloads[download_id]['error'] = error_msg
        
        # Send error event
        if context and hasattr(context, 'emit'):
            try:
                params = {
                    'downloadId': download_id,
                    'error': error_msg,
                    'status': 'error',
                }
                context.emit('downloadError', params)
            except Exception as e:
                print(f"Erro ao enviar erro: {e}")
        else:
            print(f"[Download {download_id}] Erro: {error_msg}")


def start_download(
    url: str,
    output_path: str,
    format_id: Optional[str],
    download_type: str,
    download_id: str,
    context: Any
) -> None:
    """
    Start a download using yt-dlp.
    
    Args:
        url: Video URL
        output_path: Output path (without extension)
        format_id: Specific format ID (optional)
        download_type: Download type ('audio' or 'video')
        download_id: Unique download ID
        context: React Native context
    """
    # Register download as active
    with download_lock:
        active_downloads[download_id] = {
            'id': download_id,
            'url': url,
            'output_path': output_path,
            'format_id': format_id,
            'type': download_type,
            'progress': 0,
            'status': 'starting',
            'filename': '',
            'error': None,
        }
    
    # Configure yt-dlp options based on the type
    if download_type == 'audio':
        ydl_opts = {
            'format': format_id or 'bestaudio/best',
            'outtmpl': f'{output_path}.%(ext)s',
            'postprocessors': [{
                'key': 'FFmpegExtractAudio',
                'preferredcodec': 'mp3',
                'preferredquality': '192',
            }],
            'progress_hooks': [lambda d: progress_hook(d, download_id, context)],
            'quiet': True,
            'no_warnings': True,
            'socket_timeout': 30,
            'retries': 3,
            'fragment_retries': 3,
        }
    else:  # video
        ydl_opts = {
            'format': format_id or 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',
            'outtmpl': f'{output_path}.%(ext)s',
            'merge_output_format': 'mp4',
            'progress_hooks': [lambda d: progress_hook(d, download_id, context)],
            'quiet': True,
            'no_warnings': True,
            'socket_timeout': 30,
            'retries': 3,
            'fragment_retries': 3,
        }
    
    try:
        # Update status to downloading
        with download_lock:
            active_downloads[download_id]['status'] = 'downloading'
        
        # Run download
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            ydl.download([url])
        
        # Check whether it was cancelled during the download
        with download_lock:
            if download_id in active_downloads and active_downloads[download_id].get('is_cancelled'):
                active_downloads[download_id]['status'] = 'cancelled'
                return
        
        # Success
        with download_lock:
            if download_id in active_downloads:
                active_downloads[download_id]['status'] = 'completed'
                active_downloads[download_id]['progress'] = 100
        
        print(f"✅ Download {download_id} concluído com sucesso")
    
    except yt_dlp.utils.DownloadError as e:
        error_msg = f"Erro de download: {str(e)}"
        print(f"❌ {error_msg}")
        
        with download_lock:
            if download_id in active_downloads:
                active_downloads[download_id]['status'] = 'error'
                active_downloads[download_id]['error'] = error_msg
        
        # Send error event (using the correct context API)
        if context and hasattr(context, 'emit'):
            try:
                params = {
                    'downloadId': download_id,
                    'error': error_msg,
                    'status': 'error',
                }
                context.emit('downloadError', params)
            except Exception as emit_error:
                print(f"Erro ao enviar evento: {emit_error}")
        else:
            print(f"[Download {download_id}] Erro: {error_msg}")
    
    except Exception as e:
        error_msg = f"Erro inesperado: {str(e)}"
        print(f"❌ {error_msg}")
        
        with download_lock:
            if download_id in active_downloads:
                active_downloads[download_id]['status'] = 'error'
                active_downloads[download_id]['error'] = error_msg
        
        # Send error event (using the correct context API)
        if context and hasattr(context, 'emit'):
            try:
                params = {
                    'downloadId': download_id,
                    'error': error_msg,
                    'status': 'error',
                }
                context.emit('downloadError', params)
            except Exception as emit_error:
                print(f"Erro ao enviar evento: {emit_error}")
        else:
            print(f"[Download {download_id}] Erro: {error_msg}")


def cancel_download(download_id: str) -> bool:
    """
    Cancel a download in progress.
    
    Args:
        download_id: ID of the download to cancel
    
    Returns:
        True if the download was cancelled, False otherwise
    """
    with download_lock:
        if download_id in active_downloads:
            active_downloads[download_id]['is_cancelled'] = True
            active_downloads[download_id]['status'] = 'cancelled'
            print(f"⚠️ Download {download_id} cancelado")
            return True
    return False


def get_download_status(download_id: str) -> Optional[Dict[str, Any]]:
    """
    Return the status of a download.
    
    Args:
        download_id: Download ID
    
    Returns:
        Dictionary with download information or None
    """
    with download_lock:
        return active_downloads.get(download_id)


def get_all_downloads() -> Dict[str, Dict[str, Any]]:
    """
    Return all active downloads.
    
    Returns:
        Dictionary with all downloads
    """
    with download_lock:
        return active_downloads.copy()


def cleanup_completed_downloads() -> None:
    """Remove completed or failed downloads from memory"""
    with download_lock:
        to_remove = [
            did for did, info in active_downloads.items()
            if info['status'] in ('completed', 'error', 'cancelled')
        ]
        for did in to_remove:
            del active_downloads[did]
        
        if to_remove:
            print(f"🧹 Limpos {len(to_remove)} downloads concluídos")


# Convenience functions
def is_downloading(download_id: str) -> bool:
    """Check whether a download is in progress"""
    status = get_download_status(download_id)
    return status is not None and status['status'] == 'downloading'


def get_progress(download_id: str) -> float:
    """Return a download's progress (0-100)"""
    status = get_download_status(download_id)
    if status:
        return status.get('progress', 0.0)
    return 0.0


# ---------------------------------------------------------------------------
# Offline library downloads (playlist page "download for offline")
# ---------------------------------------------------------------------------

def _offline_dir(download_dir=None):
    """Where offline songs live. Android passes filesDir/offline; on
    Windows the default is %LOCALAPPDATA%/LomaTunes/offline, next to the
    app data (never the install dir, never a cache dir the update
    cache-clear or cache maintenance may wipe)."""
    import os
    if download_dir:
        return download_dir
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        return os.path.join(local_app_data, "LomaTunes", "offline")
    return os.path.join(os.path.expanduser("~"), ".lomatunes", "offline")


def _download_artwork(artwork_url, base_path):
    """Save the cover next to the audio file. Best effort: a missing
    cover never fails the song download. Returns the path or None."""
    import os
    import urllib.request
    if not artwork_url or not str(artwork_url).startswith(("https://", "http://")):
        return None
    for ext in (".jpg", ".png", ".webp"):
        existing = base_path + ext
        if os.path.isfile(existing) and os.path.getsize(existing) > 0:
            return existing
    try:
        request = urllib.request.Request(
            str(artwork_url),
            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"},
        )
        with urllib.request.urlopen(request, timeout=20) as response:
            content_type = (response.headers.get("Content-Type") or "").lower()
            data = response.read(10 * 1024 * 1024 + 1)
        if not data or len(data) > 10 * 1024 * 1024:
            return None
        if "png" in content_type:
            ext = ".png"
        elif "webp" in content_type:
            ext = ".webp"
        else:
            ext = ".jpg"
        path = base_path + ext
        with open(path, "wb") as handle:
            handle.write(data)
        return path
    except Exception:
        return None


def download_offline_track(url, artwork_url=None, download_dir=None):
    """Download one song for offline listening: the audio file itself
    (m4a/mp4 as delivered, no ffmpeg transcode) plus its cover image,
    into the offline library directory. Lyrics are stored by the JS
    side (lyrics cache + offline registry snapshot).

    cleanup=False is essential: the cache path deletes files older than
    7 days, which must never apply to the user's offline library.
    """
    import os
    from . import stream as stream_api

    target_dir = _offline_dir(download_dir)
    os.makedirs(target_dir, exist_ok=True)
    result = stream_api.get_audio_file(url, "high", target_dir, cleanup=False)
    if not result.get("success") or not result.get("filePath"):
        return result
    file_path = result["filePath"]
    base_path = os.path.splitext(file_path)[0]
    artwork_path = _download_artwork(artwork_url, base_path)
    return {
        **result,
        "offline": True,
        "artworkPath": artwork_path,
        "downloadDir": target_dir,
    }
