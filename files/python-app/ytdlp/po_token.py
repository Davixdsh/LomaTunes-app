"""Anonymous PO-token plumbing, isolated per profile (Davi 2026-12-29).

Route rule he set, per LomaTunes profile:

- Profile LOGGED IN to the person's own account: the videoclip uses
  that account's route and NO anonymous token is generated. One
  profile's account is never lent to another profile.
- Profile LOGGED OUT: an anonymous token is generated in an isolated
  hidden WebView (own user-data folder per profile, no account
  cookies, no web/OAuth session) with bgutils-js (MIT), the minter
  living in that WebView; minting is per video, on demand.

Honest use of the token today: the direct-URL clients that feed the
clip (visionos/ios_producer) need no proof, and a web token does not
unlock direct H.264+AAC URLs (web went SABR-only; the token does not
transfer to android/ios/android_vr). So the token is generated,
isolated and held here as the SABR reserve plumbing -- it is never
attached where it does not work pretending to be a route. The SABR
protocol itself is the next step, declared as such.

Tokens live only in memory, keyed by (profile, video), with a short
TTL; they are never persisted, never logged, never shared between
profiles, and deleting a profile forgets its tokens and visitor.
"""
import threading
import time

from . import abuse_limiter

# Minted tokens are content-bound and short-lived in practice; the
# integrity token behind the minter lasts ~6-12 h in the WebView,
# but a minted token is only reused for a few minutes here.
TOKEN_TTL_SECONDS = 600.0

_lock = threading.Lock()
_tokens = {}    # (profile, video_id) -> (token, visitor, expires_at)
_visitors = {}  # profile -> visitor identity string


def clip_route(logged_in):
    """Which route a profile's clip takes: 'account' or 'anonymous'."""
    return "account" if logged_in else "anonymous"


def store_minted(profile_id, video_id, token, visitor="",
                 ttl_seconds=TOKEN_TTL_SECONDS, now=None):
    """Hold a token the isolated WebView minted for this profile.

    Refuses empty tokens. The visitor identity is the profile's own
    (from its isolated WebView folder); storing a token for one
    profile never touches another profile's entry.
    """
    profile = str(profile_id or "principal")
    video = str(video_id or "")
    token = str(token or "")
    if not video or not token:
        return False
    moment = time.time() if now is None else float(now)
    with _lock:
        _tokens[(profile, video)] = (
            token, str(visitor or ""), moment + float(ttl_seconds))
        if visitor:
            _visitors[profile] = str(visitor)
    # Diagnostic only: route + profile, never the token/visitor value.
    print(f"[PoToken] stored route=anonymous-token profile={profile} "
          f"video={video}", flush=True)
    return True


def token_for(profile_id, video_id, logged_in=False, now=None):
    """The profile's own minted token for this video, or ''.

    A logged-in profile never gets an anonymous token back, even if
    one was minted before the person signed in -- the account route
    is theirs and the anonymous identity stays out of it.
    """
    if logged_in:
        return ""
    profile = str(profile_id or "principal")
    video = str(video_id or "")
    moment = time.time() if now is None else float(now)
    with _lock:
        entry = _tokens.get((profile, video))
        if entry is None:
            return ""
        token, _visitor, expires_at = entry
        if expires_at <= moment:
            del _tokens[(profile, video)]
            return ""
        return token


def visitor_for(profile_id):
    profile = str(profile_id or "principal")
    with _lock:
        return _visitors.get(profile, "")


def forget_profile(profile_id):
    """Profile deleted (or signed out of everything): forget its
    tokens, its visitor identity and its limiter state."""
    profile = str(profile_id or "principal")
    with _lock:
        for key in [k for k in _tokens if k[0] == profile]:
            del _tokens[key]
        _visitors.pop(profile, None)
    abuse_limiter.LIMITER.forget_profile(profile)


def mint_request_allowed(profile_id, logged_in):
    """Gate before asking the native WebView to mint.

    Logged in -> never generate (account route). Logged out -> the
    generation counts on Davi's abuse limiter like every other
    clip-path network call; AbuseBlocked propagates to the caller.
    """
    if logged_in:
        print("[PoToken] mint skipped route=account "
              f"profile={str(profile_id or 'principal')}", flush=True)
        return False
    abuse_limiter.acquire(profile_id, kind="po-token")
    return True


def reset_for_tests():
    with _lock:
        _tokens.clear()
        _visitors.clear()
