"""YouTube account sessions, stored only on this device.

Two separate credentials live here and are never mixed:

* OAuth by device code (official Google flow) for identity/history;
* an optional YouTube Music *web session* captured by the native
  in-app login window, used only for the personalized Music home and
  the next-song radio queue.

The web session is a complete browser credential, so it is treated
accordingly: the cookie jar is encrypted at rest (DPAPI CurrentUser
with per-profile entropy on Windows; AES-GCM with a non-exportable
Android Keystore key per profile on Android), written atomically,
never logged, never synced, never exported, and only ever sent by
this device directly to youtube.com/music.youtube.com. It is not
readable as a plain file in the app folder. Honest limit: DPAPI and
Keystore protect against another user, a stolen disk and casual file
reading; a malicious program already running as the same Windows
user could still ask Windows to decrypt, because Win32 has no
per-application sandbox.
"""
import hashlib
import json
import os
import re
import sys
import tempfile
import threading
import time
from urllib.parse import urlparse

_LOCK = threading.RLock()

# Local profile ("Quem está ouvindo?"): each profile keeps its own
# Google/YouTube session files. The default profile keeps the legacy
# file names, so an account connected before profiles existed stays
# with the first profile and never leaks into a new one.
_PROFILE_ID = "principal"
_WEB_SESSION = None
_WEB_GENERATION = 0
_CAPTURE = None
_TOKENS = None
_DEVICE = {}


def profile_id():
    return _PROFILE_ID


def web_generation():
    return _WEB_GENERATION


def set_profile(profile_id):
    """Switch the active local profile; sessions are per-profile."""
    global _PROFILE_ID, _WEB_SESSION, _TOKENS, _WEB_GENERATION, _CAPTURE
    pid = str(profile_id or "principal").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", pid):
        pid = "principal"
    with _LOCK:
        if pid != _PROFILE_ID:
            _PROFILE_ID = pid
            _WEB_SESSION = None
            _TOKENS = None
            _CAPTURE = None
            _WEB_GENERATION += 1
            _DEVICE.clear()
    return {"success": True, "profileId": _PROFILE_ID}


def _profile_suffix():
    return "" if _PROFILE_ID == "principal" else f"-{_PROFILE_ID}"


def _folder():
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    folder = (os.path.join(base, os.environ.get("LOMATUNES_DATA_DIR_NAME", "LomaTunes"))
              if os.environ.get("LOCALAPPDATA")
              else os.path.join(base, ".lomatunes"))
    os.makedirs(folder, exist_ok=True)
    return folder


def _path():
    return os.path.join(_folder(), f"youtube-session{_profile_suffix()}.bin")


def _token_path():
    return os.path.join(_folder(), f"youtube-oauth{_profile_suffix()}.bin")


# --- Protected storage -----------------------------------------------------
# Windows: DPAPI in the current user's scope (CryptProtectData without
# CRYPTPROTECT_LOCAL_MACHINE) plus entropy that separates purpose and
# local profile, so a blob copied to another profile/purpose does not
# decrypt. Android: AES-GCM through the Kotlin WebSessionCrypto helper,
# whose key is generated inside AndroidKeyStore per profile/purpose and
# never leaves it. Anywhere else we fail closed instead of writing a
# readable session file.

def _dpapi(data, protect, entropy=b""):
    import ctypes
    from ctypes import wintypes

    class Blob(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD),
                    ("pbData", ctypes.POINTER(ctypes.c_char))]

    def blob(raw):
        buf = ctypes.create_string_buffer(raw, len(raw)) if raw else None
        return buf, Blob(len(raw), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))
                         if buf else None)

    src_buf, src = blob(data)
    ent_buf, ent = blob(entropy)
    dst = Blob()
    fn = (ctypes.windll.crypt32.CryptProtectData if protect
          else ctypes.windll.crypt32.CryptUnprotectData)
    # Flags 0: current-user scope, never LocalMachine.
    if not fn(ctypes.byref(src), None,
              ctypes.byref(ent) if entropy else None,
              None, None, 0, ctypes.byref(dst)):
        raise OSError("DPAPI failed")
    try:
        return ctypes.string_at(dst.pbData, dst.cbData)
    finally:
        ctypes.windll.kernel32.LocalFree(dst.pbData)


def _is_android():
    if os.environ.get("ANDROID_ROOT") or os.environ.get("ANDROID_DATA"):
        return True
    try:
        from java import jclass  # noqa: F401  (Chaquopy only)
        return True
    except Exception:
        return False


def _android_crypto(data, protect, purpose):
    from java import jclass
    helper = jclass("com.lomatunes.app.WebSessionCrypto")
    if protect:
        return bytes(helper.encrypt(_PROFILE_ID, purpose, data))
    return bytes(helper.decrypt(_PROFILE_ID, purpose, data))


def _android_delete_key(purpose):
    try:
        from java import jclass
        jclass("com.lomatunes.app.WebSessionCrypto").deleteKey(
            _PROFILE_ID, purpose)
    except Exception:
        pass


def _entropy(purpose):
    return f"LomaTunes:{purpose}:{_PROFILE_ID}".encode("utf-8")


def _protect_bytes(raw, purpose):
    if sys.platform == "win32":
        return b"LTDP1" + _dpapi(raw, True, _entropy(purpose))
    if _is_android():
        return b"LTAK1" + _android_crypto(raw, True, purpose)
    raise OSError("Protected session storage is unavailable on this platform")


def _unprotect_bytes(stored, purpose):
    if stored.startswith(b"LTDP1"):
        return _dpapi(stored[5:], False, _entropy(purpose))
    if stored.startswith(b"LTAK1"):
        return _android_crypto(stored[5:], False, purpose)
    # Legacy blobs: DPAPI without entropy on Windows, raw bytes on
    # Android. They are migrated to the protected format on first read
    # and never written again.
    if sys.platform == "win32":
        return _dpapi(stored, False)
    return stored


def _restrict_acl_windows(path):
    """Best-effort: only the current user may read the session file.

    %LOCALAPPDATA% already inherits a user-only ACL; this removes
    inheritance on the file itself when icacls is available. Failure
    is ignored because DPAPI is the real protection layer.
    """
    if sys.platform != "win32":
        return
    try:
        import subprocess
        user = os.environ.get("USERNAME", "").strip()
        if not user:
            return
        subprocess.run(
            ["icacls", path, "/inheritance:r", "/grant:r", f"{user}:F"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=10, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except Exception:
        pass


def _atomic_write(path, data):
    folder = os.path.dirname(path)
    os.makedirs(folder, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".lomatunes-session-", dir=folder)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, path)
        tmp = None
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        _restrict_acl_windows(path)
    finally:
        if tmp:
            try:
                os.remove(tmp)
            except OSError:
                pass


def _write_protected(path, raw, purpose):
    _atomic_write(path, _protect_bytes(raw, purpose))


def _read_protected(path, purpose):
    with open(path, "rb") as fh:
        stored = fh.read()
    return _unprotect_bytes(stored, purpose), stored


# --- Web-session cookie jar -------------------------------------------------
_ALLOWED_COOKIE_DOMAINS = ("youtube.com", "google.com")
_COOKIE_NAME_RE = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$")


def _domain_allowed(domain):
    host = str(domain or "").strip().lower().lstrip(".")
    return any(host == suffix or host.endswith("." + suffix)
               for suffix in _ALLOWED_COOKIE_DOMAINS)


def _normalize_cookie(cookie):
    if not isinstance(cookie, dict):
        return None
    name = str(cookie.get("name") or "").strip()
    value = str(cookie.get("value") or "")
    domain = str(cookie.get("domain") or "").strip().lower()
    path = str(cookie.get("path") or "/").strip() or "/"
    if not _COOKIE_NAME_RE.match(name):
        return None
    if any(ch in value for ch in "\r\n;"):
        return None
    if not _domain_allowed(domain):
        return None
    if not path.startswith("/"):
        path = "/" + path
    expires = cookie.get("expires")
    try:
        expires = float(expires) if expires not in (None, "", 0) else None
    except (TypeError, ValueError):
        expires = None
    # Browsers report session cookies with a far-past/zero expiry in
    # some APIs; keep them as session cookies instead of dropping the
    # login. A real past expiry is honoured when it looks deliberate.
    if expires is not None and expires < 946684800:  # before 2000-01-01
        expires = None
    return {
        "name": name,
        "value": value,
        "domain": domain,
        "path": path,
        "expires": expires,
        "secure": bool(cookie.get("secure")),
        "httpOnly": bool(cookie.get("httpOnly")),
    }


def _normalize_cookies(cookies):
    by_key = {}
    for raw in cookies or []:
        cookie = _normalize_cookie(raw)
        if cookie:
            by_key[(cookie["name"], cookie["domain"], cookie["path"])] = cookie
    return list(by_key.values())


def _has_sapisid(cookies):
    return any(c["name"] in ("SAPISID", "__Secure-1PAPISID",
                             "__Secure-3PAPISID")
               and _domain_matches(c["domain"], "music.youtube.com")
               for c in cookies)


def _domain_matches(cookie_domain, host):
    domain = str(cookie_domain or "").lower()
    host = str(host or "").lower()
    if domain.startswith("."):
        bare = domain[1:]
        return host == bare or host.endswith("." + bare)
    return host == domain


def _path_matches(cookie_path, request_path):
    cookie_path = cookie_path or "/"
    request_path = request_path or "/"
    if request_path == cookie_path:
        return True
    if not request_path.startswith(cookie_path):
        return False
    return cookie_path.endswith("/") or request_path[len(cookie_path):].startswith("/")


def _empty_web_session(state="disconnected"):
    return {"version": 2, "state": state, "cookies": [],
            "identity": {"name": "", "avatarUrl": ""},
            "connectedAt": 0, "lastValidatedAt": 0, "lastErrorCode": ""}


def _legacy_cookie_to_session(text):
    cookies = []
    for part in str(text or "").split(";"):
        name, sep, value = part.strip().partition("=")
        if sep and name.strip():
            cookies.append({"name": name.strip(), "value": value.strip(),
                            "domain": ".youtube.com", "path": "/"})
    cookies = _normalize_cookies(cookies)
    if not _has_sapisid(cookies):
        return _empty_web_session()
    session = _empty_web_session("connected")
    session["cookies"] = cookies
    return session


def _load_web_session():
    global _WEB_SESSION
    with _LOCK:
        if _WEB_SESSION is not None:
            return _WEB_SESSION
        try:
            raw, stored = _read_protected(_path(), "web-session")
        except FileNotFoundError:
            _WEB_SESSION = _empty_web_session()
            return _WEB_SESSION
        except Exception:
            # A blob that no longer decrypts (keystore reset, profile
            # copied from another device) must not be deleted silently
            # and must never fall back to plaintext: report unavailable
            # and let the user disconnect/reconnect explicitly.
            _WEB_SESSION = _empty_web_session("unavailable")
            _WEB_SESSION["lastErrorCode"] = "WEB_SESSION_UNAVAILABLE"
            return _WEB_SESSION
        session = None
        try:
            parsed = json.loads(raw.decode("utf-8"))
            if isinstance(parsed, dict) and parsed.get("version") == 2:
                session = _empty_web_session(
                    parsed.get("state") if parsed.get("state") in
                    ("connected", "expired") else "disconnected")
                session["cookies"] = _normalize_cookies(parsed.get("cookies"))
                identity = parsed.get("identity") or {}
                session["identity"] = {
                    "name": str(identity.get("name") or "")[:120],
                    "avatarUrl": str(identity.get("avatarUrl") or "")}
                session["connectedAt"] = float(parsed.get("connectedAt") or 0)
                session["lastValidatedAt"] = float(
                    parsed.get("lastValidatedAt") or 0)
                session["lastErrorCode"] = str(
                    parsed.get("lastErrorCode") or "")[:64]
                if session["state"] == "connected" and not _has_sapisid(
                        session["cookies"]):
                    session["state"] = "expired"
        except Exception:
            session = None
        if session is None:
            session = _legacy_cookie_to_session(raw.decode("utf-8", "replace"))
        _WEB_SESSION = session
        # Migrate legacy/plain blobs to the protected v2 format.
        if session["cookies"] and not stored.startswith((b"LTDP1", b"LTAK1")):
            try:
                _save_web_session_locked(session)
            except Exception:
                pass
        return _WEB_SESSION


def _save_web_session_locked(session):
    raw = json.dumps(session, ensure_ascii=False).encode("utf-8")
    _write_protected(_path(), raw, "web-session")


def _save_web_session(session):
    global _WEB_SESSION
    with _LOCK:
        _save_web_session_locked(session)
        _WEB_SESSION = session


def web_session_snapshot():
    """Sanitized web-session state: identity/state only, never values."""
    session = _load_web_session()
    identity = session.get("identity") or {}
    state = session.get("state") or "disconnected"
    return {
        "state": state,
        "signedIn": state == "connected" and bool(session.get("cookies")),
        "accountName": identity.get("name", ""),
        "avatarUrl": identity.get("avatarUrl", ""),
        "connectedAt": session.get("connectedAt", 0),
        "lastValidatedAt": session.get("lastValidatedAt", 0),
        "code": session.get("lastErrorCode", ""),
    }


def has_web_session():
    session = _load_web_session()
    return bool(session.get("cookies")) and session.get("state") in (
        "connected", "expired")


def has_cookie():
    """Legacy alias: a stored web session exists."""
    return has_web_session()


def web_session_cookies():
    return list(_load_web_session().get("cookies") or [])


def begin_web_capture(profile_id):
    """Start a native capture for the active profile.

    Returns a generation the native side must present back on commit;
    a profile switch, disconnect or clear in between invalidates it,
    so a captured session can never land in the wrong profile.
    """
    global _CAPTURE
    with _LOCK:
        if str(profile_id or "") != _PROFILE_ID:
            return {"success": False, "code": "WEB_SESSION_PROFILE_MISMATCH",
                    "error": "O perfil mudou. Abra o login de novo neste perfil."}
        _CAPTURE = {"profileId": _PROFILE_ID,
                    "generation": _WEB_GENERATION,
                    "expiresAt": time.time() + 900}
        return {"success": True, "profileId": _PROFILE_ID,
                "generation": _WEB_GENERATION}


def _capture_valid(profile_id, generation):
    return bool(_CAPTURE
                and _CAPTURE.get("profileId") == _PROFILE_ID
                and str(profile_id or "") == _PROFILE_ID
                and int(generation if generation is not None else -1)
                == _CAPTURE.get("generation")
                and time.time() < _CAPTURE.get("expiresAt", 0))


def commit_web_session(cookies, identity, profile_id, generation,
                       set_cookie_headers=None):
    """Persist a validated capture. Native-only; JS never sees values."""
    global _WEB_GENERATION, _CAPTURE
    with _LOCK:
        if not _capture_valid(profile_id, generation):
            return {"success": False, "code": "WEB_SESSION_STALE_CAPTURE",
                    "error": "O login expirou ou o perfil mudou. Tente de novo."}
        jar = _normalize_cookies(cookies)
        jar = _merge_set_cookie(jar, set_cookie_headers or [],
                                "music.youtube.com")
        if not _has_sapisid(jar):
            return {"success": False, "code": "WEB_SESSION_INVALID",
                    "error": "A página não concluiu o login. Tente de novo."}
        now = time.time()
        session = _empty_web_session("connected")
        session["cookies"] = jar
        session["identity"] = {
            "name": str((identity or {}).get("name") or "")[:120],
            "avatarUrl": str((identity or {}).get("avatarUrl") or "")}
        session["connectedAt"] = now
        session["lastValidatedAt"] = now
        try:
            _save_web_session_locked(session)
        except Exception:
            return {"success": False, "code": "WEB_SESSION_STORAGE_FAILED",
                    "error": "Não foi possível guardar a sessão protegida neste aparelho."}
        globals()["_WEB_SESSION"] = session
        _CAPTURE = None
        _WEB_GENERATION += 1
        return {"success": True, "web": web_session_snapshot()}


def cancel_web_capture():
    global _CAPTURE
    with _LOCK:
        _CAPTURE = None
    return {"success": True}


def _parse_set_cookie(header, request_host):
    parts = [part.strip() for part in str(header or "").split(";")]
    if not parts:
        return None
    name, sep, value = parts[0].partition("=")
    if not sep:
        return None
    cookie = {"name": name.strip(), "value": value.strip(),
              "domain": request_host, "path": "/",
              "secure": False, "httpOnly": False, "expires": None}
    max_age = None
    for attr in parts[1:]:
        key, _, val = attr.partition("=")
        key = key.strip().lower()
        val = val.strip()
        if key == "domain" and val:
            cookie["domain"] = val.lower()
        elif key == "path" and val:
            cookie["path"] = val
        elif key == "secure":
            cookie["secure"] = True
        elif key == "httponly":
            cookie["httpOnly"] = True
        elif key == "max-age":
            try:
                max_age = int(val)
            except ValueError:
                pass
        elif key == "expires" and val:
            try:
                from email.utils import parsedate_to_datetime
                cookie["expires"] = parsedate_to_datetime(val).timestamp()
            except Exception:
                pass
    if max_age is not None:
        cookie["expires"] = time.time() + max_age
    # A Set-Cookie may only set its own host or a parent domain.
    domain = cookie["domain"].lstrip(".")
    if not (request_host == domain
            or request_host.endswith("." + domain)):
        return None
    return _normalize_cookie(cookie)


def _merge_set_cookie(jar, headers, request_host):
    by_key = {(c["name"], c["domain"], c["path"]): c for c in jar}
    now = time.time()
    for header in headers or []:
        cookie = _parse_set_cookie(header, request_host)
        if not cookie:
            continue
        key = (cookie["name"], cookie["domain"], cookie["path"])
        if cookie["expires"] is not None and cookie["expires"] <= now:
            by_key.pop(key, None)
        else:
            by_key[key] = cookie
    return list(by_key.values())


def apply_set_cookie(headers, request_host, profile_id, generation):
    """Persist cookie rotation from an authenticated response.

    A late response from another profile/generation must never
    overwrite the current jar.
    """
    if not headers:
        return False
    with _LOCK:
        if profile_id != _PROFILE_ID or generation != _WEB_GENERATION:
            return False
        session = _load_web_session()
        if not session.get("cookies"):
            return False
        merged = _merge_set_cookie(list(session["cookies"]), headers,
                                   request_host)
        if merged == session["cookies"]:
            return False
        session = dict(session)
        session["cookies"] = merged
        try:
            _save_web_session_locked(session)
        except Exception:
            return False
        globals()["_WEB_SESSION"] = session
        return True


def mark_web_session_validated(name, avatar_url):
    with _LOCK:
        session = dict(_load_web_session())
        if not session.get("cookies"):
            return web_session_snapshot()
        session["state"] = "connected"
        session["identity"] = {"name": str(name or "")[:120],
                               "avatarUrl": str(avatar_url or "")}
        session["lastValidatedAt"] = time.time()
        session["lastErrorCode"] = ""
        try:
            _save_web_session_locked(session)
            globals()["_WEB_SESSION"] = session
        except Exception:
            pass
        return web_session_snapshot()


def mark_web_session_expired(code="WEB_SESSION_EXPIRED"):
    with _LOCK:
        session = dict(_load_web_session())
        if session.get("cookies"):
            session["state"] = "expired"
            session["lastErrorCode"] = code
            try:
                _save_web_session_locked(session)
                globals()["_WEB_SESSION"] = session
            except Exception:
                pass
        return web_session_snapshot()


def mark_web_session_error(code):
    """Transient failure (400/403/429/network): keep the credential."""
    with _LOCK:
        session = dict(_load_web_session())
        if session.get("cookies") and session.get("state") == "connected":
            session["lastErrorCode"] = str(code or "")[:64]
            try:
                _save_web_session_locked(session)
                globals()["_WEB_SESSION"] = session
            except Exception:
                pass
        return web_session_snapshot()


def clear_web_session():
    """Disconnect only the web session of the active profile."""
    global _WEB_SESSION, _WEB_GENERATION, _CAPTURE
    with _LOCK:
        _WEB_SESSION = _empty_web_session()
        _CAPTURE = None
        _WEB_GENERATION += 1
        try:
            os.remove(_path())
        except OSError:
            pass
        if _is_android():
            _android_delete_key("web-session")
    return {"success": True, "web": web_session_snapshot()}


def clear_cookie():
    return clear_web_session()


def cookie_headers(origin, host=None, cookies=None):
    """Web-session headers for one host, {} when absent.

    Only cookies matching the request domain/path/expiry are sent;
    SAPISIDHASH proves possession for that exact origin.
    """
    jar = cookies if cookies is not None else web_session_cookies()
    parsed = urlparse(origin or "")
    request_host = host or parsed.hostname or "music.youtube.com"
    request_path = parsed.path or "/"
    now = time.time()
    selected = []
    for cookie in jar:
        if cookie.get("expires") is not None and cookie["expires"] <= now:
            continue
        if not _domain_matches(cookie["domain"], request_host):
            continue
        if not _path_matches(cookie["path"], request_path):
            continue
        if cookie.get("secure") and parsed.scheme != "https":
            continue
        selected.append(cookie)
    if not selected:
        return {}
    headers = {"Cookie": "; ".join(
        f"{c['name']}={c['value']}" for c in selected)}
    proofs = []
    stamp = int(time.time())
    for cookie in selected:
        label = {"SAPISID": "SAPISIDHASH",
                 "__Secure-1PAPISID": "SAPISID1PHASH",
                 "__Secure-3PAPISID": "SAPISID3PHASH"}.get(cookie["name"])
        if label:
            digest = hashlib.sha1(
                f"{stamp} {cookie['value']} {origin}".encode()).hexdigest()
            proofs.append(f"{label} {stamp}_{digest}")
    if proofs:
        headers["Authorization"] = " ".join(proofs)
    return headers


def auth_headers(origin, client_name=None, purpose="oauth"):
    """Auth headers for one InnerTube client and purpose.

    OAuth Bearer only as TVHTML5. The web session is sent only when
    the caller explicitly asks for purpose="web" (Music home, radio
    queue, account-menu validation and the user-facing music
    search): extraction, downloads, library and history never ride
    on the web credential.
    """
    if client_name == "TVHTML5":
        token = _access_token()
        return {"Authorization": f"Bearer {token}"} if token else {}
    if purpose == "web" and client_name in ("WEB", "WEB_REMIX"):
        return cookie_headers(origin)
    return {}


def auth_proof(headers):
    """Safe proof label for auth headers: "sapisid", "oauth" or "".

    A Cookie header alone is not authentication: visitor/preference
    cookies match the Music host without proving any account. Only a
    SAPISID-family hash (web session) or a Bearer token (OAuth) counts,
    and only the label -- never a value -- may reach meta/logs.
    """
    authorization = str((headers or {}).get("Authorization") or "")
    if any(label in authorization for label in
           ("SAPISIDHASH", "SAPISID1PHASH", "SAPISID3PHASH")):
        return "sapisid"
    if authorization.startswith("Bearer "):
        return "oauth"
    return ""


def auth_headers_with_proof(origin, client_name=None, purpose="oauth"):
    """(headers, proof label); proof is "" when nothing authenticates."""
    headers = auth_headers(origin, client_name, purpose=purpose)
    return headers, auth_proof(headers)


# --- Google OAuth device flow (TV / limited-input) -------------------------
# Like Google's own TV apps: the app shows a short code, the user approves
# it on google.com/device (password + 2FA stay on Google's page), and the
# app polls for tokens. No cookie copying, no password in the app.
# Needs an OAuth client of type "TVs and Limited Input devices" created by
# the project owner in Google Cloud; credentials come from the build
# (oauth-client.json in the installed python-app/ytdlp, generated from CI
# secrets, never committed and never published in a hot-update payload --
# that payload carries only .py) or LOMATUNES_GOOGLE_CLIENT_ID/SECRET
# environment variables. The lookup below also finds the installed copy
# when this module itself was loaded from the hot-update override tree,
# which deliberately does not contain the credential.
import json as _json
import urllib.error as _urlerr
import urllib.parse as _urlparse
import urllib.request as _urlreq

_SCOPE = "https://www.googleapis.com/auth/youtube"


def _oauth_client_candidates():
    """oauth-client.json locations, most explicit first.

    The installed layout is <exe dir>/python-app/ytdlp/, but a
    hot update loads this module from
    <data>/hotupdate/current/python-app/ytdlp/ -- a tree that
    must never carry the credential (the payload is public).
    Beside-this-package alone therefore lost Google login after
    every hot update.

    Safe paths only: explicit env override, env exe/install dir,
    the executable's own folder (embedded CPython reports the
    host exe), sys.path entries INSIDE that exe folder (the
    native loader puts the installed python-app there, behind
    the hot override), and beside this package (installed/APK
    layout). Never the working directory, arbitrary sys.path
    entries, ancestors of this file, or the per-user data
    folder: a planted oauth-client.json in any of those would
    silently redirect the device flow to someone else's OAuth
    client. Reading only: the credential is never copied.
    """
    candidates = []
    seen = set()

    def add(path):
        if not path:
            return
        try:
            normalized = os.path.normpath(os.path.abspath(path))
        except Exception:
            return
        key = os.path.normcase(normalized)
        if key not in seen:
            seen.add(key)
            candidates.append(normalized)

    def add_install_root(root):
        if not root:
            return
        add(os.path.join(root, "python-app", "ytdlp",
                         "oauth-client.json"))
        add(os.path.join(root, "ytdlp", "oauth-client.json"))

    exe_dir = ""
    for raw in (getattr(sys, "executable", ""),
                sys.argv[0] if getattr(sys, "argv", None) else ""):
        raw = str(raw or "").strip()
        if raw and os.path.dirname(raw):
            exe_dir = os.path.dirname(os.path.abspath(raw))
            break
    override = os.environ.get(
        "LOMATUNES_OAUTH_CLIENT_JSON", "").strip()
    if override:
        if os.path.isdir(override):
            add(os.path.join(override, "oauth-client.json"))
        elif os.path.isabs(override):
            add(override)
        elif exe_dir:
            # Relative override resolves against the exe folder
            # only, never the (arbitrary) working directory.
            add(os.path.join(exe_dir, override))
    for name in ("LOMATUNES_EXE_DIR", "LOMATUNES_INSTALL_DIR",
                 "LOMATUNES_INSTDIR", "LOMATUNES_APP_DIR"):
        add_install_root(os.environ.get(name, "").strip())
    add_install_root(exe_dir)
    if exe_dir:
        exe_root = os.path.normcase(os.path.abspath(exe_dir))
        for entry in list(getattr(sys, "path", []) or []):
            entry = str(entry or "").strip()
            if not entry or not os.path.isabs(entry):
                continue
            normalized = os.path.normcase(os.path.abspath(entry))
            if normalized == exe_root or normalized.startswith(
                    exe_root + os.sep):
                add(os.path.join(entry, "ytdlp", "oauth-client.json"))
                add(os.path.join(entry, "oauth-client.json"))
    here = os.path.dirname(os.path.abspath(__file__))
    add(os.path.join(here, "oauth-client.json"))
    return candidates


def _client_credentials():
    cid = os.environ.get("LOMATUNES_GOOGLE_CLIENT_ID", "").strip()
    secret = os.environ.get("LOMATUNES_GOOGLE_CLIENT_SECRET", "").strip()
    if cid and secret:
        return cid, secret
    for candidate in _oauth_client_candidates():
        try:
            with open(candidate) as fh:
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
            data = _json.loads(exc.read().decode("utf-8", "replace"))
            if isinstance(data, dict):
                data.setdefault("_http_status", exc.code)
                return data
            return {"error": f"http_{exc.code}", "_http_status": exc.code}
        except Exception:
            return {"error": f"http_{exc.code}", "_http_status": exc.code}
    except Exception:
        return {"error": "network"}


def _save_tokens(tokens):
    global _TOKENS
    _TOKENS = tokens
    _write_protected(_token_path(), _json.dumps(tokens).encode(), "oauth")


def _load_tokens():
    global _TOKENS
    if _TOKENS is not None:
        return _TOKENS
    try:
        raw, stored = _read_protected(_token_path(), "oauth")
        loaded = _json.loads(raw.decode())
        _TOKENS = loaded if isinstance(loaded, dict) else {}
        if _TOKENS and not stored.startswith((b"LTDP1", b"LTAK1")):
            try:
                _save_tokens(_TOKENS)
            except Exception:
                pass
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
    # A transient failure (network drop, Google 429/5xx, garbled body) must
    # NOT kill the flow: the user may already have approved the code on
    # Google's page, and abandoning the device_code here is exactly how a
    # connected account ended up reported as "login não concluído".
    http_status = int(data.get("_http_status") or 0)
    if error == "network" or http_status == 429 or http_status >= 500:
        return {"success": True, "pending": True, "interval": _DEVICE.get("interval", 5)}
    if error or not data.get("access_token"):
        _DEVICE.clear()
        if error == "expired_token":
            return {"success": False, "code": "OAUTH_EXPIRED", "pending": False,
                    "error": "O código expirou. Toque para gerar outro."}
        return {"success": False, "code": "OAUTH_DENIED", "pending": False,
                "error": "Login não autorizado ou cancelado no Google."}
    data.pop("_http_status", None)
    try:
        data["expires_at"] = time.time() + int(data.get("expires_in", 3600))
    except (TypeError, ValueError):
        data["expires_at"] = time.time() + 3600
    try:
        _save_tokens(data)
    except Exception:
        # Tokens are already live in memory; a storage hiccup must not turn
        # a completed login into a failure on screen.
        global _TOKENS
        _TOKENS = data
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
        if data.get("error") == "invalid_grant":
            # Refresh token revoked/expired (e.g. 7 days in Testing): the
            # session is really over, so drop it instead of reporting a
            # connected account that can never authenticate again. A
            # transient network failure keeps the session for next time.
            global _TOKENS
            _TOKENS = {}
            try:
                os.remove(_token_path())
            except OSError:
                pass
        return ""
    data.pop("_http_status", None)
    tokens.update(data)
    try:
        tokens["expires_at"] = time.time() + int(data.get("expires_in", 3600))
    except (TypeError, ValueError):
        tokens["expires_at"] = time.time() + 3600
    try:
        _save_tokens(tokens)
    except Exception:
        pass
    return tokens["access_token"]


def force_refresh():
    """Refresh even if the stored expiry looks valid (server rejected
    the token early). Returns the new access token or ''."""
    tokens = _load_tokens()
    if tokens.get("refresh_token"):
        tokens["expires_at"] = 0
        global _TOKENS
        _TOKENS = tokens
    return _access_token()


def access_token():
    """Current OAuth access token, refreshing when needed ('' if none)."""
    return _access_token()


def has_oauth_session():
    """A stored OAuth session exists, even if refreshing just failed
    transiently; the account is still connected and logout must stay
    reachable."""
    tokens = _load_tokens()
    return bool(tokens.get("refresh_token") or tokens.get("access_token"))


def oauth_signed_in():
    return has_oauth_session()


def signed_in():
    """Either credential connected (OAuth or web session)."""
    return bool(has_oauth_session() or web_session_snapshot()["signedIn"])


def clear_oauth():
    """Disconnect only the OAuth/device-code account."""
    global _TOKENS
    with _LOCK:
        _TOKENS = {}
        _DEVICE.clear()
        try:
            os.remove(_token_path())
        except OSError:
            pass
        if _is_android():
            _android_delete_key("oauth")
    return {"success": True, "oauth": {"signedIn": False,
                                       "accountName": "", "avatarUrl": ""},
            "oauthConfigured": oauth_configured()}


def clear_all():
    """Clear-data logout: both credentials of the active profile."""
    clear_oauth()
    clear_web_session()
    return {"success": True, "signedIn": False, "accountName": "",
            "avatarUrl": "", "oauthConfigured": oauth_configured(),
            "oauth": {"signedIn": False, "accountName": "", "avatarUrl": ""},
            "web": web_session_snapshot()}
