"""Remove arquivos legados dentro das duas pastas privadas de cache do app."""

import os


_CACHE_DIR_NAMES = {"audio_cache", "video_cache"}
_CACHE_EXTENSIONS = (".m4a", ".mp4", ".webm", ".opus", ".aac", ".part", ".ytdl")


def cleanup_cache(files, files_dir):
    """Classifica cada caminho como removido, inexistente ou recusado."""
    removed, missing, errors = [], [], []
    freed_bytes = 0
    if not isinstance(files_dir, str) or not os.path.isabs(files_dir):
        return {"success": False, "error": "Diretório privado inválido."}
    private_dir = os.path.realpath(files_dir)
    allowed_parents = {os.path.join(private_dir, name) for name in _CACHE_DIR_NAMES}
    for path in files if isinstance(files, list) else ():
        if not isinstance(path, str) or not os.path.isabs(path) or len(path) >= 1024:
            continue
        try:
            parent = os.path.realpath(os.path.dirname(path))
            if (parent not in allowed_parents or not path.lower().endswith(_CACHE_EXTENSIONS)
                    or os.path.islink(path)):
                errors.append(path)
                continue
            size = os.path.getsize(path)
            os.remove(path)
            removed.append(path)
            freed_bytes += size
        except FileNotFoundError:
            missing.append(path)
        except (OSError, ValueError):
            errors.append(path)
    return {"success": True, "removed": removed, "missing": missing,
            "errors": errors, "freedBytes": freed_bytes}
