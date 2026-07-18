"""
search.py - Módulo de busca e extração de informações usando yt-dlp

Este módulo fornece funções para buscar músicas no YouTube e
extrair informações detalhadas de vídeos usando yt-dlp.

Uso:
    import search
    results = search.search_youtube("nome da música", 10)
    info = search.extract_info("https://youtube.com/watch?v=...")
"""

import yt_dlp
import json
from typing import List, Dict, Optional


def search_youtube(query: str, max_results: int = 15) -> List[Dict]:
    """
    Busca vídeos no YouTube usando yt-dlp.
    
    Args:
        query: Termo de busca
        max_results: Número máximo de resultados (padrão: 15)
    
    Returns:
        Lista de dicionários com informações dos vídeos encontrados
    """
    ydl_opts = {
        'quiet': True,
        'no_warnings': True,
        'extract_flat': True,
        'force_generic_extractor': False,
        'default_search': 'ytsearch',
        'socket_timeout': 30,
    }
    
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            search_query = f"ytsearch{max_results}:{query}"
            result = ydl.extract_info(search_query, download=False)
            
            if not result or 'entries' not in result:
                return []
            
            tracks = []
            for entry in result['entries']:
                if entry is None:
                    continue
                
                track = {
                    'id': entry.get('id', ''),
                    'title': entry.get('title', 'Sem título'),
                    'artist': entry.get('uploader', 'Desconhecido'),
                    'duration': format_duration(entry.get('duration')),
                    'url': f"https://www.youtube.com/watch?v={entry.get('id', '')}",
                    'thumbnail': entry.get('thumbnail', ''),
                    'view_count': entry.get('view_count', 0),
                    'upload_date': entry.get('upload_date', ''),
                }
                tracks.append(track)
            
            return tracks
    
    except Exception as e:
        print(f"Erro na busca: {str(e)}")
        return []


def extract_info(url: str) -> Dict:
    """
    Extrai informações detalhadas de um vídeo.
    
    Args:
        url: URL do vídeo no YouTube
    
    Returns:
        Dicionário com informações do vídeo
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
                return {}
            
            return {
                'id': info.get('id', ''),
                'title': info.get('title', ''),
                'artist': info.get('uploader', ''),
                'description': info.get('description', ''),
                'duration': format_duration(info.get('duration')),
                'url': url,
                'thumbnail': info.get('thumbnail', ''),
                'view_count': info.get('view_count', 0),
                'like_count': info.get('like_count', 0),
                'upload_date': info.get('upload_date', ''),
                'categories': info.get('categories', []),
                'tags': info.get('tags', []),
            }
    
    except Exception as e:
        print(f"Erro ao extrair info: {str(e)}")
        return {}


def get_audio_formats(url: str) -> List[Dict]:
    """
    Lista formatos de áudio disponíveis para um vídeo.
    
    Args:
        url: URL do vídeo
    
    Returns:
        Lista de formatos de áudio
    """
    ydl_opts = {
        'quiet': True,
        'no_warnings': True,
        'socket_timeout': 30,
    }
    
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
            
            if info is None or 'formats' not in info:
                return []
            
            audio_formats = []
            for fmt in info['formats']:
                # Filtrar apenas formatos de áudio (sem vídeo)
                if fmt.get('vcodec') == 'none' or fmt.get('acodec') != 'none':
                    audio_formats.append({
                        'format_id': fmt.get('format_id', ''),
                        'ext': fmt.get('ext', ''),
                        'acodec': fmt.get('acodec', ''),
                        'abr': fmt.get('abr', 0),
                        'filesize': format_filesize(fmt.get('filesize')),
                        'quality': fmt.get('quality', 0),
                    })
            
            # Ordenar por qualidade (bitrate)
            audio_formats.sort(key=lambda x: x['abr'], reverse=True)
            
            return audio_formats
    
    except Exception as e:
        print(f"Erro ao obter formatos de áudio: {str(e)}")
        return []


def get_video_formats(url: str) -> List[Dict]:
    """
    Lista formatos de vídeo disponíveis para um vídeo.
    
    Args:
        url: URL do vídeo
    
    Returns:
        Lista de formatos de vídeo
    """
    ydl_opts = {
        'quiet': True,
        'no_warnings': True,
        'socket_timeout': 30,
    }
    
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
            
            if info is None or 'formats' not in info:
                return []
            
            video_formats = []
            for fmt in info['formats']:
                # Filtrar apenas formatos com vídeo
                if fmt.get('vcodec') != 'none':
                    video_formats.append({
                        'format_id': fmt.get('format_id', ''),
                        'ext': fmt.get('ext', ''),
                        'vcodec': fmt.get('vcodec', ''),
                        'resolution': fmt.get('resolution', ''),
                        'fps': fmt.get('fps', 0),
                        'filesize': format_filesize(fmt.get('filesize')),
                        'quality': fmt.get('quality', 0),
                        'height': fmt.get('height', 0),
                    })
            
            # Ordenar por resolução (altura)
            video_formats.sort(key=lambda x: x['height'], reverse=True)
            
            return video_formats
    
    except Exception as e:
        print(f"Erro ao obter formatos de vídeo: {str(e)}")
        return []


def get_stream_url(url: str, format_id: Optional[str] = None) -> Optional[str]:
    """
    Obtém a URL de streaming direta de um vídeo.
    
    Args:
        url: URL do vídeo
        format_id: ID do formato específico (opcional)
    
    Returns:
        URL de streaming ou None se houver erro
    """
    ydl_opts = {
        'quiet': True,
        'no_warnings': True,
        'socket_timeout': 30,
    }
    
    if format_id:
        ydl_opts['format'] = format_id
    else:
        ydl_opts['format'] = 'bestaudio/best'
    
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
            
            if info is None:
                return None
            
            # Se formatou foi especificado
            if format_id and 'formats' in info:
                for fmt in info['formats']:
                    if fmt['format_id'] == format_id:
                        return fmt.get('url')
            
            # Retorna a melhor URL disponível
            return info.get('url') or info.get('webpage_url')
    
    except Exception as e:
        print(f"Erro ao obter URL de stream: {str(e)}")
        return None


def format_duration(seconds: Optional[int]) -> str:
    """Formata duração em segundos para HH:MM:SS"""
    if seconds is None:
        return "00:00"
    
    hours = seconds // 3600
    minutes = (seconds % 3600) // 60
    secs = seconds % 60
    
    if hours > 0:
        return f"{hours:02d}:{minutes:02d}:{secs:02d}"
    return f"{minutes:02d}:{secs:02d}"


def format_filesize(size_bytes: Optional[int]) -> str:
    """Formata tamanho em bytes para formato legível"""
    if size_bytes is None:
        return "N/A"
    
    for unit in ['B', 'KB', 'MB', 'GB']:
        if size_bytes < 1024:
            return f"{size_bytes:.1f} {unit}"
        size_bytes /= 1024
    return f"{size_bytes:.1f} TB"


# Funções de conveniência para uso externo
if __name__ == "__main__":
    # Teste simples
    import sys
    
    if len(sys.argv) > 1:
        query = " ".join(sys.argv[1:])
        print(f"Buscando: {query}")
        results = search_youtube(query, 5)
        for i, track in enumerate(results, 1):
            print(f"{i}. {track['title']} - {track['artist']}")
