"""Direct stream extraction.

Audio uses a single m4a stream where available. Video downloads the best
H.264 MP4 (video) + m4a (audio) and MERGES them with the ffmpeg binary shipped
in the APK, producing a single MP4 playable by expo-av/ExoPlayer. Progressive
single-file MP4 is still preferred when the provider offers it.
"""

import os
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
    "needs to be reloaded": "YTDLP_PROVIDER_BLOCKED",
    "forbidden": "YTDLP_PROVIDER_BLOCKED",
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


def _video_file_opts(height: int, download_dir: str, ffmpeg_dir: Optional[str]) -> Dict[str, Any]:
    """Opções para baixar vídeo+áudio e unir em UM arquivo MP4 com ffmpeg.

    Prefere H.264 (avc1) em MP4 + AAC (m4a): máxima compatibilidade com o
    MediaCodec/ExoPlayer dos aparelhos. Cai para mp4 genérico, depois para
    formato progressivo único e, por último, qualquer combinável.
    """
    fmt = (
        f"bestvideo[ext=mp4][vcodec^=avc1][height<={height}]+bestaudio[ext=m4a]/"
        f"bestvideo[ext=mp4][height<={height}]+bestaudio[ext=m4a]/"
        f"bestvideo[ext=mp4]+bestaudio[ext=m4a]/"
        f"best[ext=mp4][vcodec!=none][acodec!=none]/"
        f"best"
    )
    opts = {
        "format": fmt,
        "outtmpl": os.path.join(download_dir, "%(id)s.%(ext)s"),
        "merge_output_format": "mp4",
        "skip_download": False,
        "noprogress": True,
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 30,
        "retries": 3,
        "fragment_retries": 3,
        "noplaylist": True,
        "check_formats": False,
        "geo_bypass": True,
        "concurrent_fragment_downloads": 4,
        "restrictfilenames": True,
    }
    if ffmpeg_dir:
        opts["ffmpeg_location"] = ffmpeg_dir
    return opts


def _looks_blocked(text: str) -> bool:
    """Detecta bloqueio/negação do provedor (403, bot, captcha, etc.)."""
    lowered = (text or "").lower()
    return any(
        marker in lowered
        for marker in (
            "403",
            "forbidden",
            "bot",
            "captcha",
            "needs to be reloaded",
            "unable to download",
            "not available",
            "sign in",
            "login",
        )
    )


def _download_video(url: str, opts: Dict[str, Any], download_dir: str):
    """Baixa e devolve (caminho do MP4, erro). `path` é None em falha."""
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
        path = ydl.prepare_filename(info)
        if path and not path.lower().endswith(".mp4"):
            path = path.rsplit(".", 1)[0] + ".mp4"
        if not os.path.isfile(path):
            path = os.path.join(download_dir, _video_id(url) + ".mp4")
        if not os.path.isfile(path) or os.path.getsize(path) <= 0:
            return None, _error("Não foi possível gerar o arquivo de vídeo")
        return path, None
    except Exception as exc:
        return None, _error(str(exc), exc)


def _progressive_opts(download_dir: str) -> Dict[str, Any]:
    """Fallback: MP4 progressivo (áudio+vídeo num arquivo) via cliente android.

    O cliente android entrega o formato 18 (h264 360p + AAC) em um único
    arquivo, sem DASH/HLS e sem merge — o mesmo contexto de app móvel que um
    dispositivo Android real usa. Em redes onde o YouTube restringe o cliente
    web/tv_embedded (HTTP 403 no download), esse contexto costuma ser aceito.
    """
    return {
        "format": "best[ext=mp4][acodec!=none]/best[ext=mp4]/best",
        "outtmpl": os.path.join(download_dir, "%(id)s.%(ext)s"),
        "extractor_args": {"youtube": {"player_client": ["android"]}},
        "merge_output_format": "mp4",
        "skip_download": False,
        "noprogress": True,
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 30,
        "retries": 3,
        "fragment_retries": 3,
        "noplaylist": True,
        "check_formats": False,
        "geo_bypass": True,
        "concurrent_fragment_downloads": 4,
        "restrictfilenames": True,
    }


def _video_id(url: str) -> str:
    match = re.search(r"[?&]v=([\w-]{6,})", url)
    if match:
        return match.group(1)
    import hashlib
    return "vid_" + hashlib.sha1(url.encode("utf-8")).hexdigest()[:12]


def get_video_file(url: str, quality: str = "720p", download_dir: Optional[str] = None, ffmpeg_dir: Optional[str] = None) -> Dict[str, Any]:
    """Baixa o vídeo (bestvideo+bestaudio) e entrega um MP4 único com áudio.

    Sem ffmpeg, o YouTube moderno não oferece MP4 progressivo (áudio+vídeo num
    arquivo só); o APK agora embarca o binário e o merge acontece localmente.
    O arquivo pronto fica no cache do app e é reutilizado em replays.
    """
    if not url.startswith(("https://", "http://")):
        return _error("Unsupported URL")
    height_map = {"360p": 360, "480p": 480, "720p": 720, "1080p": 1080}
    requested = height_map.get(quality, 720)
    height = min(requested, 720)  # download local limitado a 720p
    download_dir = download_dir or os.path.expanduser("~")
    os.makedirs(download_dir, exist_ok=True)

    expected = os.path.join(download_dir, _video_id(url) + ".mp4")
    if os.path.isfile(expected) and os.path.getsize(expected) > 0:
        result = _video_file_result(expected, url)
        if result.get("success"):
            result["fromCache"] = True
            return result

    # Limpeza leve: remove sobras antigas (mais de 24h) para não encher o disco.
    try:
        now = __import__("time").time()
        for name in os.listdir(download_dir):
            if not name.endswith((".mp4", ".m4a", ".part", ".ytdl")):
                continue
            path = os.path.join(download_dir, name)
            if os.path.isfile(path) and name != os.path.basename(expected) and now - os.path.getmtime(path) > 24 * 3600:
                try:
                    os.remove(path)
                except OSError:
                    pass
    except OSError:
        pass

    # 1) Alta qualidade: bestvideo (h264) + bestaudio (m4a) -> merge com ffmpeg.
    path, error = _download_video(url, _video_file_opts(height, download_dir, ffmpeg_dir), download_dir)
    if path:
        return _video_file_result(path, url)

    # 2) Fallback legítimo: MP4 progressivo do cliente android (arquivo único,
    #    sem DASH/HLS e sem merge). Só é tentado quando o provedor bloqueou o
    #    download (403/bot/captcha), nunca para erros de formato ou rede.
    if _looks_blocked((error or {}).get("exceptionMessage", "")):
        path, fallback_error = _download_video(url, _progressive_opts(download_dir), download_dir)
        if path:
            return _video_file_result(path, url)
        if fallback_error:
            error = fallback_error

    return error or _error("Não foi possível gerar o arquivo de vídeo")


def _video_file_result(path: str, url: str) -> Dict[str, Any]:
    result = {
        "success": True,
        "filePath": path,
        "ext": "mp4",
        "container": "mp4",
        "protocol": "local-file",
        "type": "video",
        "fromCache": False,
        "url": "",
        "fileSize": os.path.getsize(path) if os.path.isfile(path) else 0,
    }
    return result


_AUDIO_EXTS = (".m4a", ".mp4", ".webm", ".opus", ".aac")


def _audio_file_opts(download_dir: str, fmt: str) -> Dict[str, Any]:
    """Opções para baixar UMA stream de áudio (m4a/AAC preferido).

    Não usa ffmpeg: o áudio é um arquivo único. yt-dlp baixa com os headers
    corretos do cliente (User-Agent, etc.) que ele mesmo usou na extração,
    eliminando o HTTP 403 que o ExoPlayer recebe ao buscar a URL assinada com
    um User-Agent genérico.
    """
    return {
        "format": fmt,
        "outtmpl": os.path.join(download_dir, "%(id)s.%(ext)s"),
        "skip_download": False,
        "noprogress": True,
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 30,
        "retries": 3,
        "fragment_retries": 3,
        "noplaylist": True,
        "check_formats": False,
        "geo_bypass": True,
        "concurrent_fragment_downloads": 4,
        "restrictfilenames": True,
        # Nunca converter/re-extrair o áudio; mantém o container original m4a.
        "postprocessors": [],
    }


def _audio_file_result(path: str, url: str, from_cache: bool = False) -> Dict[str, Any]:
    ext = os.path.splitext(path)[1].lstrip(".") or "m4a"
    return {
        "success": True,
        "filePath": path,
        "ext": ext,
        "container": ext,
        "protocol": "local-file",
        "type": "audio",
        "fromCache": from_cache,
        "url": "",
        "fileSize": os.path.getsize(path) if os.path.isfile(path) else 0,
    }


def get_audio_file(url: str, quality: str = "high", download_dir: Optional[str] = None) -> Dict[str, Any]:
    """Baixa a stream de áudio e entrega um arquivo local reproduzível.

    O ExoPlayer do expo-av força um User-Agent genérico ao buscar a URL
    assinada do googlevideo, o que o CDN rejeita com HTTP 403 em algumas redes.
    Baixar o arquivo pelo próprio yt-dlp (que usa o User-Agent correto do
    cliente) remove essa dependência e entrega um arquivo local estável.
    """
    if not url.startswith(("https://", "http://")):
        return _error("Unsupported URL")
    quality_map = {
        "low": "worstaudio[ext=m4a]/worstaudio[ext=mp4]/worstaudio",
        "medium": "bestaudio[ext=m4a][abr<=128]/bestaudio[ext=m4a]/bestaudio[abr<=128]/bestaudio",
        "high": "bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio",
        "best": "bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio",
    }
    fmt = quality_map.get(quality, quality_map["high"])
    download_dir = download_dir or os.path.expanduser("~")
    os.makedirs(download_dir, exist_ok=True)

    base = os.path.join(download_dir, _video_id(url))
    for ext in _AUDIO_EXTS:
        cached = base + ext
        if os.path.isfile(cached) and os.path.getsize(cached) > 0:
            return _audio_file_result(cached, url, from_cache=True)

    # Limpeza leve: remove sobras antigas (>24h) para não encher o disco.
    try:
        now = __import__("time").time()
        for name in os.listdir(download_dir):
            if not name.endswith(_AUDIO_EXTS) and not name.endswith((".part", ".ytdl")):
                continue
            path = os.path.join(download_dir, name)
            if os.path.isfile(path) and not path.startswith(base) and now - os.path.getmtime(path) > 24 * 3600:
                try:
                    os.remove(path)
                except OSError:
                    pass
    except OSError:
        pass

    try:
        with yt_dlp.YoutubeDL(_audio_file_opts(download_dir, fmt)) as ydl:
            info = ydl.extract_info(url, download=True)
        path = ydl.prepare_filename(info)
        if path and not os.path.isfile(path):
            path = base + ".m4a"
        if not os.path.isfile(path) or os.path.getsize(path) <= 0:
            return _error("Não foi possível baixar o arquivo de áudio")
        # Normalizar o nome para a chave determinística do cache.
        canonical = base + os.path.splitext(path)[1]
        if path != canonical:
            try:
                import shutil
                if os.path.isfile(canonical):
                    os.remove(canonical)
                shutil.move(path, canonical)
                path = canonical
            except OSError:
                pass
        return _audio_file_result(path, url)
    except Exception as exc:
        return _error(str(exc), exc)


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
