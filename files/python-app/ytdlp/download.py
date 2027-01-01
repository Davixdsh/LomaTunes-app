"""Direct downloads from InnerTube stream URLs (standard library only)."""
import os
import re
import threading
from typing import Any, Dict, Optional
from . import stream as stream_api

active_downloads: Dict[str, Dict[str, Any]] = {}
download_lock = threading.Lock()

def _emit(context, event, params):
    if context and hasattr(context, "emit"):
        try:
            context.emit(event, params)
        except Exception:
            pass

def start_download(url: str, output_path: str, format_id: Optional[str],
                   download_type: str, download_id: str, context: Any) -> None:
    with download_lock:
        active_downloads[download_id] = {
            "id": download_id, "url": url, "output_path": output_path,
            "format_id": format_id, "type": download_type, "progress": 0,
            "status": "starting", "filename": "", "error": None,
        }
    try:
        result = (stream_api.get_stream_url(url, format_id, download_type) if format_id
                  else stream_api.get_audio_stream_url(url) if download_type == "audio"
                  else stream_api.get_video_stream_url(url))
        if not result.get("success"):
            raise RuntimeError(result.get("error") or "Stream indisponível")
        ext = result.get("ext") or ("m4a" if download_type == "audio" else "mp4")
        filename = f"{output_path}.{ext}"
        directory = os.path.dirname(os.path.abspath(filename))
        os.makedirs(directory, exist_ok=True)
        with download_lock:
            active_downloads[download_id]["status"] = "downloading"

        def progress(downloaded, total):
            percent = (downloaded * 100 / total) if total else 0
            with download_lock:
                if download_id in active_downloads:
                    active_downloads[download_id]["progress"] = percent
            _emit(context, "downloadProgress", {
                "downloadId": download_id, "progress": percent,
                "status": "downloading", "filename": filename,
                "speed": 0, "eta": 0,
            })

        def cancelled():
            with download_lock:
                return bool(active_downloads.get(download_id, {}).get("is_cancelled"))

        stream_api._download_direct(result, filename, progress=progress, cancelled=cancelled)
        if cancelled():
            with download_lock:
                active_downloads[download_id]["status"] = "cancelled"
            return
        with download_lock:
            active_downloads[download_id].update(
                status="completed", progress=100, filename=filename)
        _emit(context, "downloadComplete", {
            "downloadId": download_id, "filePath": filename,
            "status": "completed", "progress": 100,
        })
    except InterruptedError:
        with download_lock:
            if download_id in active_downloads:
                active_downloads[download_id]["status"] = "cancelled"
    except Exception as exc:
        message = stream_api._safe_message(str(exc))
        with download_lock:
            if download_id in active_downloads:
                active_downloads[download_id].update(status="error", error=message)
        _emit(context, "downloadError", {
            "downloadId": download_id, "error": message, "status": "error",
        })

def cancel_download(download_id: str) -> bool:
    with download_lock:
        if download_id in active_downloads:
            active_downloads[download_id]["is_cancelled"] = True
            active_downloads[download_id]["status"] = "cancelled"
            return True
    return False

def get_download_status(download_id: str) -> Optional[Dict[str, Any]]:
    with download_lock:
        return active_downloads.get(download_id)

def get_all_downloads() -> Dict[str, Dict[str, Any]]:
    with download_lock:
        return active_downloads.copy()

def cleanup_completed_downloads() -> None:
    with download_lock:
        for download_id in [d for d, info in active_downloads.items()
                            if info["status"] in ("completed", "error", "cancelled")]:
            del active_downloads[download_id]

def is_downloading(download_id: str) -> bool:
    status = get_download_status(download_id)
    return status is not None and status["status"] == "downloading"

def get_progress(download_id: str) -> float:
    status = get_download_status(download_id)
    return status.get("progress", 0.0) if status else 0.0

def _offline_dir(download_dir=None):
    if download_dir:
        return download_dir
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        return os.path.join(local_app_data, os.environ.get("LOMATUNES_DATA_DIR_NAME", "LomaTunes"), "offline")
    return os.path.join(os.path.expanduser("~"), ".lomatunes", "offline")

def _artwork_ext_for(data):
    if data[:3] == b"\xff\xd8\xff":
        return ".jpg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return ".png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    return None


def _valid_artwork_file(path):
    try:
        if os.path.getsize(path) <= 0:
            return False
        with open(path, "rb") as handle:
            return _artwork_ext_for(handle.read(16)) is not None
    except OSError:
        return False


def _download_artwork_detailed(artwork_url, base_path):
    """(path, error): the cover is validated by signature (never by
    Content-Type alone), written atomically, and a failure says why
    instead of silently returning None."""
    import urllib.error
    import urllib.request
    for ext in (".jpg", ".png", ".webp"):
        existing = base_path + ext
        if os.path.isfile(existing):
            # A tiny saved cover is the old low-resolution one:
            # refetch it large instead of reusing it forever.
            if _valid_artwork_file(existing) \
                    and os.path.getsize(existing) >= 50 * 1024:
                return existing, None
            try:
                os.remove(existing)
            except OSError:
                pass
    if not artwork_url or not str(artwork_url).startswith(("https://", "http://")):
        return None, {"code": "OFFLINE_ARTWORK_UNAVAILABLE",
                      "error": "A música não tem capa para baixar."}
    # Saved covers must be high resolution (Davi 0.7.1: downloaded
    # songs showed low-quality covers): ask Google's CDN for the
    # large square rendition instead of the small thumbnail URL.
    artwork_url = re.sub(r"([=-])w\d+-h\d+", r"\g<1>w1080-h1080-c",
                         str(artwork_url))
    artwork_url = re.sub(r"([=-])s\d+", r"\g<1>s1080-c", artwork_url)
    try:
        request = urllib.request.Request(
            str(artwork_url),
            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"})
        with urllib.request.urlopen(request, timeout=8) as response:
            data = response.read(10 * 1024 * 1024 + 1)
    except urllib.error.HTTPError as exc:
        return None, {"code": "OFFLINE_ARTWORK_NETWORK",
                      "error": f"Não foi possível baixar a capa (HTTP {exc.code})."}
    except OSError:
        return None, {"code": "OFFLINE_ARTWORK_NETWORK",
                      "error": "Falha de rede ao baixar a capa."}
    if not data or len(data) > 10 * 1024 * 1024:
        return None, {"code": "OFFLINE_ARTWORK_INVALID",
                      "error": "A capa baixada veio vazia ou grande demais."}
    ext = _artwork_ext_for(data)
    if not ext:
        return None, {"code": "OFFLINE_ARTWORK_INVALID",
                      "error": "A capa baixada não é uma imagem válida."}
    path = base_path + ext
    part = path + ".part"
    try:
        with open(part, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(part, path)
    except OSError:
        try:
            os.remove(part)
        except OSError:
            pass
        return None, {"code": "OFFLINE_WRITE_ERROR",
                      "error": "Não foi possível gravar a capa no disco."}
    return path, None


def _download_artwork(artwork_url, base_path):
    return _download_artwork_detailed(artwork_url, base_path)[0]

# Offline download jobs: progress + cancellation for the JS UI. The
# download itself runs on one bridge thread/lane; status and cancel
# arrive on another (Android catalog pool / Windows catalog workers)
# and only touch this registry, so polling never blocks playback.
_offline_jobs: Dict[str, Dict[str, Any]] = {}
_offline_jobs_lock = threading.Lock()


def _offline_job_update(download_id, **fields):
    if not download_id:
        return
    with _offline_jobs_lock:
        job = _offline_jobs.setdefault(str(download_id), {
            "downloadId": str(download_id), "downloaded": 0, "total": 0,
            "percent": 0, "status": "downloading", "cancelled": False,
        })
        job.update(fields)
        total = job.get("total") or 0
        if total:
            job["percent"] = max(0, min(100, round(job["downloaded"] * 100 / total)))


def offline_download_status(download_id):
    with _offline_jobs_lock:
        job = _offline_jobs.get(str(download_id or ""))
        return {"success": True, **job} if job else {
            "success": True, "downloadId": str(download_id or ""),
            "downloaded": 0, "total": 0, "percent": 0,
            "status": "unknown", "cancelled": False,
        }


def offline_download_cancel(download_id):
    if not download_id:
        return {"success": False, "error": "Download sem identificação."}
    _offline_job_update(download_id, cancelled=True, status="cancelling")
    return {"success": True, "cancelled": True}


def _offline_cancelled(download_id):
    if not download_id:
        return False
    with _offline_jobs_lock:
        return bool(_offline_jobs.get(str(download_id), {}).get("cancelled"))


def download_offline_track(url, artwork_url=None, download_dir=None,
                           download_id=None):
    """Audio file + cover into the offline library; lyrics stay JS-side.

    The file name is the video id, so the same song downloaded by two
    local profiles is one physical file (the JS registries are the
    per-profile references). Cancelling removes the partial file; a
    pre-existing file reused from another profile is never deleted.
    """
    target_dir = _offline_dir(download_dir)
    _offline_job_update(download_id, status="downloading", downloaded=0,
                        total=0, percent=0, cancelled=False)
    try:
        os.makedirs(target_dir, exist_ok=True)
    except OSError:
        error = {"success": False, "code": "OFFLINE_WRITE_ERROR",
                 "stage": "OFFLINE_DOWNLOAD",
                 "error": "Não foi possível criar a pasta de downloads offline."}
        _offline_job_update(download_id, status="error",
                            code=error["code"], error=error["error"])
        return error

    # Cover independently AND in parallel with the audio: it used to
    # run only after the audio, so one audio failure also lost the
    # cover; running it first in series would instead delay the
    # audio by the cover request. A cover saved here is reused by
    # the retry; its failure is reported, never silently swallowed.
    import time as _time
    total_started = _time.monotonic()
    base_path = os.path.join(target_dir, stream_api._video_id(url))
    artwork_existed = any(
        os.path.isfile(base_path + ext) and _valid_artwork_file(base_path + ext)
        for ext in (".jpg", ".png", ".webp"))
    artwork_box = {}

    def fetch_artwork():
        started = _time.monotonic()
        path, error = _download_artwork_detailed(artwork_url, base_path)
        artwork_box.update(path=path, error=error,
                           ms=int((_time.monotonic() - started) * 1000))

    artwork_thread = None
    if not _offline_cancelled(download_id):
        artwork_thread = threading.Thread(target=fetch_artwork, daemon=True)
        artwork_thread.start()

    def join_artwork():
        if artwork_thread is not None:
            # The cover request itself times out in 8s; never let it
            # hold the finished audio hostage beyond that.
            artwork_thread.join(timeout=9)
        if artwork_thread is not None and artwork_thread.is_alive():
            return None, {"code": "OFFLINE_ARTWORK_NETWORK",
                          "error": "A capa demorou demais para baixar."}, 9000
        return (artwork_box.get("path"), artwork_box.get("error"),
                artwork_box.get("ms", 0))

    def progress(downloaded, total):
        _offline_job_update(download_id, downloaded=downloaded, total=total)

    result = stream_api.get_audio_file(
        url, "high", target_dir, cleanup=False, progress=progress,
        cancelled=lambda: _offline_cancelled(download_id))
    artwork_path, artwork_error, artwork_ms = join_artwork()
    if not result.get("success") or not result.get("filePath"):
        _offline_job_update(
            download_id,
            status="cancelled" if result.get("cancelled") else "error",
            code=result.get("code"), error=result.get("error"))
        return {**result, "stage": result.get("stage") or "OFFLINE_DOWNLOAD",
                "artworkPath": artwork_path, "artworkError": artwork_error,
                "timings": {"artworkMs": artwork_ms,
                            "totalMs": int((_time.monotonic() - total_started) * 1000)}}
    # Success means a real validated audio file on disk, not a path.
    if not stream_api.valid_audio_file(result["filePath"]):
        if not result.get("fromCache"):
            try:
                os.remove(result["filePath"])
            except OSError:
                pass
        error = {"success": False, "code": "OFFLINE_AUDIO_INVALID",
                 "stage": "OFFLINE_DOWNLOAD",
                 "error": "O áudio baixado veio incompleto ou inválido.",
                 "artworkPath": artwork_path, "artworkError": artwork_error}
        _offline_job_update(download_id, status="error",
                            code=error["code"], error=error["error"])
        return error
    if _offline_cancelled(download_id):
        # Cancel landed after the rename: files this download created
        # go away; reused files another profile may reference stay.
        if not result.get("fromCache"):
            try:
                os.remove(result["filePath"])
            except OSError:
                pass
        if artwork_path and not artwork_existed:
            try:
                os.remove(artwork_path)
            except OSError:
                pass
        _offline_job_update(download_id, status="cancelled")
        return {"success": False, "code": "CANCELLED", "cancelled": True,
                "error": "Download cancelado."}
    size = result.get("fileSize") or os.path.getsize(result["filePath"])
    _offline_job_update(
        download_id,
        status="completed" if artwork_path else "completed_with_warning",
        downloaded=size, total=size, percent=100,
        code=(artwork_error or {}).get("code"),
        error=(artwork_error or {}).get("error"))
    return {
        **result, "offline": True, "fileSize": size,
        "artworkPath": artwork_path, "artworkError": artwork_error,
        "complete": bool(artwork_path),
        "timings": {
            "extractionMs": result.get("extractionMs"),
            "cdnDownloadMs": result.get("cdnDownloadMs"),
            "artworkMs": artwork_ms,
            "totalMs": int((_time.monotonic() - total_started) * 1000),
        },
        "downloadDir": target_dir,
    }


def download_offline_artwork(file_path, artwork_url):
    """Fetch just the cover next to an already-downloaded audio file
    (cover/lyrics arriving after the audio, or filling a gap)."""
    if not isinstance(file_path, str) or not file_path:
        return {"success": False, "error": "Arquivo offline não informado."}
    parent = os.path.basename(os.path.dirname(file_path)) or ""
    if parent != "offline":
        return {"success": False, "error": "Arquivo fora da biblioteca offline."}
    base_path = os.path.splitext(file_path)[0]
    artwork_path, artwork_error = _download_artwork_detailed(
        artwork_url, base_path)
    return {"success": bool(artwork_path), "artworkPath": artwork_path,
            "artworkError": artwork_error,
            "code": (artwork_error or {}).get("code"),
            "error": (artwork_error or {}).get("error")}


def list_offline_files(download_dir=None, min_age_seconds=30):
    """Every audio/cover file in the offline library, for the JS
    orphan sweep after clear-data (it deletes only files no profile
    registry references). Partial .part files are never listed: an
    in-progress download owns them and cancel removes its own."""
    target_dir = _offline_dir(download_dir)
    files = []
    try:
        for name in os.listdir(target_dir):
            path = os.path.join(target_dir, name)
            if not (os.path.isfile(path) and name.lower().endswith(_OFFLINE_EXTS)):
                continue
            # A download that just renamed its file may not have its
            # registry entry yet; never offer fresh files to the sweep.
            import time as _time
            if _time.time() - os.path.getmtime(path) < min_age_seconds:
                continue
            files.append(path)
    except OSError:
        pass
    return {"success": True, "files": files, "downloadDir": target_dir}


_OFFLINE_EXTS = (".m4a", ".mp4", ".webm", ".opus", ".aac", ".mp3",
                 ".jpg", ".png", ".webp")


def delete_offline_files(files):
    """Delete offline-library files of a removed local profile.

    Safety: only files directly inside an ``offline`` directory (the
    app's own offline library) with an audio/cover extension are
    removed -- never arbitrary paths. The JS side only passes files
    no remaining profile references, so a song another profile also
    downloaded stays on disk for that profile.
    """
    removed = []
    errors = []
    if not isinstance(files, (list, tuple)):
        files = []
    for path in files:
        if not isinstance(path, str) or not path or len(path) >= 1024:
            continue
        try:
            if not os.path.isfile(path):
                continue  # already gone is not an error
            parent = os.path.basename(os.path.dirname(path)) or ""
            if parent != "offline" or not path.lower().endswith(_OFFLINE_EXTS):
                errors.append(path)
                continue
            os.remove(path)
            removed.append(path)
        except OSError:
            errors.append(path)
    return {"success": not errors, "removed": removed, "errors": errors}
