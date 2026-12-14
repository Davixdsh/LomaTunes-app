"""
LomaTunes Python Module

Módulos para busca, streaming e download de mídia via yt-dlp.
"""

from .search import search_youtube, extract_info, get_audio_formats, get_video_formats, get_stream_url
from .stream import get_audio_stream_url, get_video_stream_url, get_stream_info
from .download import start_download, cancel_download, get_progress

__version__ = "1.0.0"
__all__ = [
    # search module
    'search_youtube',
    'extract_info',
    'get_audio_formats',
    'get_video_formats',
    'get_stream_url',
    
    # stream module
    'get_audio_stream_url',
    'get_video_stream_url',
    'get_stream_info',
    
    # download module
    'start_download',
    'cancel_download',
    'get_progress',
]
