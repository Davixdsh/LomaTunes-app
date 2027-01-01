"""Cache cleanup for locally stored media files.

The JS CacheMaintenanceService keeps the policy (3-day unused expiry, removal
of the prefetched-but-never-used version, protecting the current prefetch
window). It only asks this module to physically delete a small list of files,
so the deletion never needs to know about queues or playback state.

Safety: only files whose parent directory is `audio_cache` or `video_cache`
(created by the app) are removed — never user/library data, never arbitrary
paths.
"""

import os
from typing import Any, Dict, Iterable, List

_ALLOWED_DIR_NAMES = {"audio_cache", "video_cache"}
_ALLOWED_EXTS = (".m4a", ".mp4", ".webm", ".opus", ".aac", ".part", ".ytdl")


def _safe_file_list(files: Any) -> List[str]:
    if not isinstance(files, (list, tuple)):
        return []
    result: List[str] = []
    for item in files:
        if isinstance(item, str) and item.startswith("/") and len(item) < 1024:
            result.append(item)
    return result


def cleanup_cache(files: Iterable[str] = None) -> Dict[str, Any]:
    """Delete cache files previously produced by get_audio_file/get_video_file.

    Returns the list of removed paths (and bytes freed). Files outside the app
    cache directories are reported in `errors` and never touched.
    """
    removed: List[str] = []
    errors: List[str] = []
    freed_bytes = 0
    for path in _safe_file_list(files):
        try:
            if not os.path.isfile(path):
                # Already gone: not an error — the registry will drop the entry.
                continue
            parent = os.path.basename(os.path.dirname(path)) or ""
            lowered = path.lower()
            if parent not in _ALLOWED_DIR_NAMES or not lowered.endswith(_ALLOWED_EXTS):
                errors.append(path)
                print(f"[CacheCleanup] ignorado (fora do cache): {path}")
                continue
            try:
                freed_bytes += os.path.getsize(path)
            except OSError:
                pass
            os.remove(path)
            removed.append(path)
            print(f"[CacheCleanup] removido: {path}")
        except OSError as exc:
            errors.append(path)
            print(f"[CacheCleanup] erro ao remover {path}: {exc}")
    return {
        "success": True,
        "removed": removed,
        "errors": errors,
        "freedBytes": freed_bytes,
    }
