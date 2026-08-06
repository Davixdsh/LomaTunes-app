"""
download.py - Módulo de download usando yt-dlp

Este módulo gerencia downloads de áudio/vídeo usando yt-dlp,
com suporte a progresso, cancelamento e tratamento de erros.

Uso:
    import download
    download.start_download(url, output_path, format_id, "audio", "download_123", context)
"""

import yt_dlp
import os
import sys
import threading
import json
from typing import Optional, Dict, Any

# Armazenamento global de downloads ativos
active_downloads: Dict[str, Dict[str, Any]] = {}
download_lock = threading.Lock()


def progress_hook(d: Dict[str, Any], download_id: str, context: Any) -> None:
    """
    Hook de progresso chamado pelo yt-dlp durante o download.
    
    Args:
        d: Dicionário com informações de progresso
        download_id: ID único do download
        context: Contexto do React Native para enviar eventos
    """
    if d.get('status') == 'downloading':
        # Calcular progresso
        total = d.get('total_bytes') or d.get('total_bytes_estimate', 0)
        downloaded = d.get('downloaded_bytes', 0)
        
        if total and total > 0:
            progress = (downloaded / total) * 100
        else:
            progress = 0
        
        # Atualizar status global
        with download_lock:
            if download_id in active_downloads:
                active_downloads[download_id]['progress'] = progress
                active_downloads[download_id]['status'] = 'downloading'
        
        # Enviar evento de progresso (via callback ou log)
        # Nota: O módulo Python é server-side. Para integrar com React Native,
        # use um endpoint HTTP ou WebSocket em vez de RCTDeviceEventEmitter.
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
            # Log para debug quando context não está disponível
            print(f"[Download {download_id}] Progresso: {progress:.1f}%")
    
    elif d.get('status') == 'finished':
        # Download concluído
        filename = d.get('filename', '')
        
        with download_lock:
            if download_id in active_downloads:
                active_downloads[download_id]['progress'] = 100
                active_downloads[download_id]['status'] = 'completed'
                active_downloads[download_id]['filename'] = filename
        
        # Enviar evento de conclusão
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
        # Erro no download
        error_msg = str(d.get('error', 'Erro desconhecido'))
        
        with download_lock:
            if download_id in active_downloads:
                active_downloads[download_id]['status'] = 'error'
                active_downloads[download_id]['error'] = error_msg
        
        # Enviar evento de erro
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
    Inicia um download usando yt-dlp.
    
    Args:
        url: URL do vídeo
        output_path: Caminho de saída (sem extensão)
        format_id: ID do formato específico (opcional)
        download_type: Tipo de download ('audio' ou 'video')
        download_id: ID único do download
        context: Contexto do React Native
    """
    # Registrar download como ativo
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
    
    # Configurar opções do yt-dlp baseado no tipo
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
        # Atualizar status para downloading
        with download_lock:
            active_downloads[download_id]['status'] = 'downloading'
        
        # Executar download
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            ydl.download([url])
        
        # Verificar se foi cancelado durante o download
        with download_lock:
            if download_id in active_downloads and active_downloads[download_id].get('is_cancelled'):
                active_downloads[download_id]['status'] = 'cancelled'
                return
        
        # Sucesso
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
        
        # Enviar evento de erro (usando API correta de contexto)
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
        
        # Enviar evento de erro (usando API correta de contexto)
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
    Cancela um download em andamento.
    
    Args:
        download_id: ID do download a ser cancelado
    
    Returns:
        True se o download foi cancelado, False caso contrário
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
    Retorna o status de um download.
    
    Args:
        download_id: ID do download
    
    Returns:
        Dicionário com informações do download ou None
    """
    with download_lock:
        return active_downloads.get(download_id)


def get_all_downloads() -> Dict[str, Dict[str, Any]]:
    """
    Retorna todos os downloads ativos.
    
    Returns:
        Dicionário com todos os downloads
    """
    with download_lock:
        return active_downloads.copy()


def cleanup_completed_downloads() -> None:
    """Remove downloads concluídos ou com erro da memória"""
    with download_lock:
        to_remove = [
            did for did, info in active_downloads.items()
            if info['status'] in ('completed', 'error', 'cancelled')
        ]
        for did in to_remove:
            del active_downloads[did]
        
        if to_remove:
            print(f"🧹 Limpos {len(to_remove)} downloads concluídos")


# Funções de conveniência
def is_downloading(download_id: str) -> bool:
    """Verifica se um download está em andamento"""
    status = get_download_status(download_id)
    return status is not None and status['status'] == 'downloading'


def get_progress(download_id: str) -> float:
    """Retorna o progresso de um download (0-100)"""
    status = get_download_status(download_id)
    if status:
        return status.get('progress', 0.0)
    return 0.0
