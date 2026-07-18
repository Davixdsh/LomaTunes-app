"""
stream.py - Módulo de streaming usando yt-dlp

Este módulo fornece funções para obter URLs de stream diretas
para reprodução de áudio/vídeo sem precisar baixar o arquivo completo.

Uso:
    import stream
    audio_stream = stream.get_audio_stream_url(url, "high")
    video_stream = stream.get_video_stream_url(url, "720p")
"""

import yt_dlp
from typing import Optional, Dict, Any


def get_audio_stream_url(url: str, quality: str = "high") -> Dict[str, Any]:
    """
    Obtém URL de stream de áudio.
    
    Args:
        url: URL do vídeo
        quality: Qualidade desejada ('low', 'medium', 'high', 'best')
    
    Returns:
        Dicionário com URL do stream e informações
    """
    # Mapear qualidade para formato
    quality_map = {
        'low': 'worstaudio/worst',
        'medium': 'bestaudio[abr<=128]/bestaudio',
        'high': 'bestaudio[abr<=256]/bestaudio',
        'best': 'bestaudio/best',
    }
    
    format_spec = quality_map.get(quality, quality_map['high'])
    
    ydl_opts = {
        'format': format_spec,
        'quiet': True,
        'no_warnings': True,
        'socket_timeout': 30,
        'extract_flat': False,
    }
    
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
            
            if info is None:
                return {
                    'success': False,
                    'error': 'Não foi possível obter informações do vídeo',
                    'url': '',
                }
            
            stream_url = info.get('url')
            
            # Se não tem URL direta, tentar obter do melhor formato
            if not stream_url and 'formats' in info:
                for fmt in info['formats']:
                    if fmt.get('vcodec') == 'none':  # Apenas áudio
                        stream_url = fmt.get('url')
                        if stream_url:
                            break
            
            return {
                'success': True,
                'url': stream_url or '',
                'title': info.get('title', ''),
                'duration': info.get('duration', 0),
                'format': info.get('format', ''),
                'ext': info.get('ext', 'mp3'),
                'abr': info.get('abr', 0),
                'acodec': info.get('acodec', ''),
            }
    
    except Exception as e:
        return {
            'success': False,
            'error': str(e),
            'url': '',
        }


def get_video_stream_url(url: str, quality: str = "720p") -> Dict[str, Any]:
    """
    Obtém URL de stream de vídeo.
    
    Args:
        url: URL do vídeo
        quality: Qualidade desejada ('360p', '480p', '720p', '1080p', 'best')
    
    Returns:
        Dicionário com URL do stream e informações
    """
    # Mapear qualidade para formato
    quality_map = {
        '360p': 'bestvideo[height<=360]+bestaudio/best[height<=360]',
        '480p': 'bestvideo[height<=480]+bestaudio/best[height<=480]',
        '720p': 'bestvideo[height<=720]+bestaudio/best[height<=720]',
        '1080p': 'bestvideo[height<=1080]+bestaudio/best[height<=1080]',
        'best': 'bestvideo+bestaudio/best',
    }
    
    format_spec = quality_map.get(quality, quality_map['720p'])
    
    ydl_opts = {
        'format': format_spec,
        'quiet': True,
        'no_warnings': True,
        'socket_timeout': 30,
        'merge_output_format': 'mp4',
        'extract_flat': False,
    }
    
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
            
            if info is None:
                return {
                    'success': False,
                    'error': 'Não foi possível obter informações do vídeo',
                    'url': '',
                }
            
            stream_url = info.get('url')
            
            # Se não tem URL direta, tentar obter do melhor formato
            if not stream_url and 'formats' in info:
                # Buscar o melhor formato com vídeo
                for fmt in reversed(info['formats']):
                    if fmt.get('vcodec') != 'none':
                        stream_url = fmt.get('url')
                        if stream_url:
                            break
            
            return {
                'success': True,
                'url': stream_url or '',
                'title': info.get('title', ''),
                'duration': info.get('duration', 0),
                'format': info.get('format', ''),
                'ext': info.get('ext', 'mp4'),
                'height': info.get('height', 0),
                'width': info.get('width', 0),
                'vcodec': info.get('vcodec', ''),
                'fps': info.get('fps', 0),
            }
    
    except Exception as e:
        return {
            'success': False,
            'error': str(e),
            'url': '',
        }


def get_stream_info(url: str) -> Dict[str, Any]:
    """
    Obtém informações sobre os formatos de stream disponíveis.
    
    Args:
        url: URL do vídeo
    
    Returns:
        Dicionário com informações de todos os formatos
    """
    ydl_opts = {
        'quiet': True,
        'no_warnings': True,
        'socket_timeout': 30,
    }
    
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
            
            if info is None:
                return {
                    'success': False,
                    'error': 'Não foi possível obter informações do vídeo',
                }
            
            audio_formats = []
            video_formats = []
            
            for fmt in info.get('formats', []):
                format_info = {
                    'format_id': fmt.get('format_id', ''),
                    'ext': fmt.get('ext', ''),
                    'filesize': fmt.get('filesize', 0),
                    'url': fmt.get('url', ''),
                }
                
                # Formatos de áudio
                if fmt.get('vcodec') == 'none':
                    format_info['acodec'] = fmt.get('acodec', '')
                    format_info['abr'] = fmt.get('abr', 0)
                    audio_formats.append(format_info)
                
                # Formatos de vídeo
                elif fmt.get('vcodec') != 'none':
                    format_info['vcodec'] = fmt.get('vcodec', '')
                    format_info['height'] = fmt.get('height', 0)
                    format_info['width'] = fmt.get('width', 0)
                    format_info['fps'] = fmt.get('fps', 0)
                    video_formats.append(format_info)
            
            return {
                'success': True,
                'title': info.get('title', ''),
                'duration': info.get('duration', 0),
                'thumbnail': info.get('thumbnail', ''),
                'audio_formats': audio_formats,
                'video_formats': video_formats,
                'audio_count': len(audio_formats),
                'video_count': len(video_formats),
            }
    
    except Exception as e:
        return {
            'success': False,
            'error': str(e),
        }
