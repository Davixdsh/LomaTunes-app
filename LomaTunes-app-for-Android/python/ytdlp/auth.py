"""YouTube account session, stored only on this device.

The user signs in on Google's official page (2FA included); the app never
sees the password. Only the resulting session cookie is kept, encrypted
with DPAPI on Windows and in app-private storage elsewhere. It is never
logged, synced, or sent anywhere except youtube.com/music.youtube.com.
"""
import hashlib
import os
import sys
import time

_COOKIE = None


def _path():
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    folder = os.path.join(base, "LomaTunes") if os.environ.get("LOCALAPPDATA") else os.path.join(base, ".lomatunes")
    os.makedirs(folder, exist_ok=True)
    return os.path.join(folder, "youtube-session.bin")


def _dpapi(data, protect):
    import ctypes
    from ctypes import wintypes
    class Blob(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]
    buf = ctypes.create_string_buffer(data, len(data))
    src = Blob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
    dst = Blob()
    fn = ctypes.windll.crypt32.CryptProtectData if protect else ctypes.windll.crypt32.CryptUnprotectData
    if not fn(ctypes.byref(src), None, None, None, None, 0, ctypes.byref(dst)):
        raise OSError("DPAPI failed")
    try:
        return ctypes.string_at(dst.pbData, dst.cbData)
    finally:
        ctypes.windll.kernel32.LocalFree(dst.pbData)


def set_cookie(cookie):
    global _COOKIE
    cookie = str(cookie or "").strip()
    if "SAPISID" not in cookie and "__Secure-3PAPISID" not in cookie:
        return {"success": False, "code": "YTDLP_AUTH_REQUIRED",
                "error": "Cookie de sessão inválido: faça login na página oficial e cole o cookie completo."}
    raw = cookie.encode("utf-8")
    stored = _dpapi(raw, True) if sys.platform == "win32" else raw
    with open(_path(), "wb") as fh:
        fh.write(stored)
    try:
        os.chmod(_path(), 0o600)
    except OSError:
        pass
    _COOKIE = cookie
    return {"success": True, "signedIn": True}


def get_cookie():
    global _COOKIE
    if _COOKIE is not None:
        return _COOKIE
    try:
        with open(_path(), "rb") as fh:
            stored = fh.read()
        raw = _dpapi(stored, False) if sys.platform == "win32" else stored
        _COOKIE = raw.decode("utf-8")
    except Exception:
        _COOKIE = ""
    return _COOKIE


def clear_cookie():
    global _COOKIE
    _COOKIE = ""
    try:
        os.remove(_path())
    except OSError:
        pass
    return {"success": True, "signedIn": False}


def auth_headers(origin):
    cookie = get_cookie()
    if not cookie:
        return {}
    sapisid = ""
    for part in cookie.split(";"):
        name, _, value = part.strip().partition("=")
        if name in ("SAPISID", "__Secure-3PAPISID"):
            sapisid = value
            break
    headers = {"Cookie": cookie}
    if sapisid:
        stamp = int(time.time())
        digest = hashlib.sha1(f"{stamp} {sapisid} {origin}".encode()).hexdigest()
        headers["Authorization"] = f"SAPISIDHASH {stamp}_{digest}"
    return headers
