"""
main.py - Ponto de entrada principal para módulos Python do LomaTunes

Este módulo serve como ponto de entrada e gerenciador para todos os
módulos Python usados no aplicativo LomaTunes.

Módulos disponíveis:
- search: Busca e extração de informações
- stream: Streaming de áudio/vídeo
- download: Downloads de áudio/vídeo
"""

import sys
from typing import Dict, Any, Optional

# Importar módulos
from . import search
from . import stream
from . import download


def get_version() -> str:
    """Retorna versão do módulo"""
    return "1.0.0"


def get_info() -> Dict[str, Any]:
    """
    Retorna informações sobre o sistema e módulos disponíveis.
    
    Returns:
        Dicionário com informações do sistema
    """
    return {
        'version': get_version(),
        'python_version': sys.version,
        'modules': {
            'search': True,
            'stream': True,
            'download': True,
        },
        'platform': sys.platform,
    }


def check_dependencies() -> Dict[str, Any]:
    """
    Verifica se todas as dependências estão instaladas.
    
    Returns:
        Dicionário com status das dependências
    """
    dependencies = {}
    
    try:
        import yt_dlp
        dependencies['yt_dlp'] = {
            'installed': True,
            'version': yt_dlp.version.__version__,
        }
    except ImportError:
        dependencies['yt_dlp'] = {
            'installed': False,
            'version': None,
        }
    
    return dependencies


# Funções de conveniência para uso externo
def search(query: str, max_results: int = 15):
    """Busca músicas"""
    return search.search_youtube(query, max_results)


def extract_info(url: str):
    """Extrai informações de um vídeo"""
    return search.extract_info(url)


def get_audio_stream(url: str, quality: str = "high"):
    """Obtém stream de áudio"""
    return stream.get_audio_stream_url(url, quality)


def get_video_stream(url: str, quality: str = "720p"):
    """Obtém stream de vídeo"""
    return stream.get_video_stream_url(url, quality)


def download_audio(url: str, output_path: str, format_id: Optional[str] = None):
    """Baixa áudio"""
    return download.start_download(url, output_path, format_id, "audio", "manual", None)


def download_video(url: str, output_path: str, format_id: Optional[str] = None):
    """Baixa vídeo"""
    return download.start_download(url, output_path, format_id, "video", "manual", None)


if __name__ == "__main__":
    # Teste básico
    print("LomaTunes Python Module v" + get_version())
    print("\nInformações do sistema:")
    info = get_info()
    for key, value in info.items():
        print(f"  {key}: {value}")
    
    print("\nDependências:")
    deps = check_dependencies()
    for name, status in deps.items():
        print(f"  {name}: {'✅' if status['installed'] else '❌'} {status.get('version', 'N/A')}")
