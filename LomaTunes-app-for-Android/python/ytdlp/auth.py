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
    token = _access_token()
    if token:
        return {"Authorization": f"Bearer {token}"}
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


# --- Google OAuth device flow (TV / limited-input) -------------------------
# Like Google's own TV apps: the app shows a short code, the user approves
# it on google.com/device (password + 2FA stay on Google's page), and the
# app polls for tokens. No cookie copying, no password in the app.
# Needs an OAuth client of type "TVs and Limited Input devices" created by
# the project owner in Google Cloud; credentials come from the build
# (oauth-client.json beside this package, generated from CI secrets, never
# committed) or LOMATUNES_GOOGLE_CLIENT_ID/SECRET environment variables.
import json as _json
import urllib.error as _urlerr
import urllib.parse as _urlparse
import urllib.request as _urlreq

_DEVICE = {}
_TOKENS = None
_SCOPE = "https://www.googleapis.com/auth/youtube"


def _client_credentials():
    cid = os.environ.get("LOMATUNES_GOOGLE_CLIENT_ID", "").strip()
    secret = os.environ.get("LOMATUNES_GOOGLE_CLIENT_SECRET", "").strip()
    if cid and secret:
        return cid, secret
    for folder in (os.path.dirname(os.path.abspath(__file__)),
                   os.path.dirname(_path())):
        try:
            with open(os.path.join(folder, "oauth-client.json")) as fh:
                data = _json.load(fh)
            cid = str(data.get("client_id", "")).strip()
            secret = str(data.get("client_secret", "")).strip()
            if cid and secret:
                return cid, secret
        except Exception:
            pass
    return "", ""


def _post_form(url, fields):
    body = _urlparse.urlencode(fields).encode()
    req = _urlreq.Request(url, data=body, headers={
        "Content-Type": "application/x-www-form-urlencoded"})
    try:
        with _urlreq.urlopen(req, timeout=20) as resp:
            return _json.loads(resp.read().decode("utf-8", "replace"))
    except _urlerr.HTTPError as exc:
        try:
            return _json.loads(exc.read().decode("utf-8", "replace"))
        except Exception:
            return {"error": f"http_{exc.code}"}
    except Exception:
        return {"error": "network"}


def _token_path():
    return os.path.join(os.path.dirname(_path()), "youtube-oauth.bin")


def _save_tokens(tokens):
    global _TOKENS
    _TOKENS = tokens
    raw = _json.dumps(tokens).encode()
    stored = _dpapi(raw, True) if sys.platform == "win32" else raw
    with open(_token_path(), "wb") as fh:
        fh.write(stored)
    try:
        os.chmod(_token_path(), 0o600)
    except OSError:
        pass


def _load_tokens():
    global _TOKENS
    if _TOKENS is not None:
        return _TOKENS
    try:
        with open(_token_path(), "rb") as fh:
            stored = fh.read()
        raw = _dpapi(stored, False) if sys.platform == "win32" else stored
        _TOKENS = _json.loads(raw.decode())
    except Exception:
        _TOKENS = {}
    return _TOKENS


def oauth_configured():
    cid, secret = _client_credentials()
    return bool(cid and secret)


def oauth_start():
    cid, secret = _client_credentials()
    if not cid:
        return {"success": False, "code": "OAUTH_NOT_CONFIGURED",
                "error": "Login do YouTube ainda não configurado neste build (falta o cliente OAuth do Google Cloud)."}
    data = _post_form("https://oauth2.googleapis.com/device/code",
                      {"client_id": cid, "scope": _SCOPE})
    if not data.get("device_code"):
        return {"success": False, "code": "OAUTH_START_FAILED",
                "error": "Não foi possível iniciar o login do Google. Tente de novo."}
    _DEVICE.clear()
    _DEVICE.update({"device_code": data["device_code"],
                    "interval": int(data.get("interval", 5)),
                    "expires_at": time.time() + int(data.get("expires_in", 1800))})
    return {"success": True, "userCode": data.get("user_code", ""),
            "verificationUrl": data.get("verification_url", "https://www.google.com/device"),
            "interval": _DEVICE["interval"],
            "expiresIn": int(data.get("expires_in", 1800))}


def oauth_poll():
    if not _DEVICE.get("device_code"):
        return {"success": False, "code": "OAUTH_NO_FLOW",
                "error": "Nenhum login em andamento."}
    if time.time() > _DEVICE.get("expires_at", 0):
        _DEVICE.clear()
        return {"success": False, "code": "OAUTH_EXPIRED", "pending": False,
                "error": "O código expirou. Toque para gerar outro."}
    cid, secret = _client_credentials()
    data = _post_form("https://oauth2.googleapis.com/token", {
        "client_id": cid, "client_secret": secret,
        "device_code": _DEVICE["device_code"],
        "grant_type": "urn:ietf:params:oauth:grant-type:device_code"})
    error = data.get("error", "")
    if error in ("authorization_pending", "slow_down"):
        if error == "slow_down":
            _DEVICE["interval"] = _DEVICE.get("interval", 5) + 5
        return {"success": True, "pending": True, "interval": _DEVICE["interval"]}
    if error or not data.get("access_token"):
        _DEVICE.clear()
        return {"success": False, "code": "OAUTH_DENIED", "pending": False,
                "error": "Login não autorizado ou cancelado no Google."}
    data["expires_at"] = time.time() + int(data.get("expires_in", 3600))
    _save_tokens(data)
    _DEVICE.clear()
    return {"success": True, "pending": False, "signedIn": True}


def _access_token():
    tokens = _load_tokens()
    if not tokens.get("access_token"):
        return ""
    if time.time() < float(tokens.get("expires_at", 0)) - 60:
        return tokens["access_token"]
    refresh = tokens.get("refresh_token", "")
    cid, secret = _client_credentials()
    if not refresh or not cid:
        return ""
    data = _post_form("https://oauth2.googleapis.com/token", {
        "client_id": cid, "client_secret": secret,
        "refresh_token": refresh, "grant_type": "refresh_token"})
    if not data.get("access_token"):
        return ""
    tokens.update(data)
    tokens["expires_at"] = time.time() + int(data.get("expires_in", 3600))
    _save_tokens(tokens)
    return tokens["access_token"]


def signed_in():
    return bool(_access_token() or get_cookie())


def clear_all():
    global _TOKENS
    _TOKENS = {}
    _DEVICE.clear()
    try:
        os.remove(_token_path())
    except OSError:
        pass
    return clear_cookie()
