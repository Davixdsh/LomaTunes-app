"""Own abuse limiter for the videoclip network path (Davi, 2026-12-29).

Exact rule he set: at most 50 requests in any 1 minute window on the
clip path (PO-token generation, player/extraction, re-resolution and
clip prefetch); the 51st request inside the window blocks that path
for 1 hour. Settled audio playback and normal app use are not on this
path and are never punished. Range slices of a clip already playing
are NOT counted -- only the network calls that resolve/generate.

The limiter is per LomaTunes profile: one profile's burst never
blocks another profile, and switching profiles does not reset a
block. Diagnostic logs carry only profile/kind/timestamps -- never a
token, cookie, header or signed URL.
"""
import threading
import time
from collections import deque

LIMIT = 50
WINDOW_SECONDS = 60.0
BLOCK_SECONDS = 3600.0


class AbuseBlocked(Exception):
    """The clip path is blocked by our own limiter."""

    def __init__(self, profile_id, kind, blocked_until, now):
        self.code = "CLIP_ABUSE_BLOCKED"
        self.profile_id = profile_id
        self.kind = kind
        self.blocked_until = blocked_until
        self.retry_after_seconds = max(0.0, blocked_until - now)
        super().__init__(
            "Limite próprio do videoclipe atingido "
            "(50 requisições/minuto); caminho bloqueado por 1 hora.")


class AbuseLimiter:
    def __init__(self, limit=LIMIT, window_seconds=WINDOW_SECONDS,
                 block_seconds=BLOCK_SECONDS, clock=time.time,
                 logger=None):
        self.limit = int(limit)
        self.window_seconds = float(window_seconds)
        self.block_seconds = float(block_seconds)
        self._clock = clock
        self._logger = logger or self._default_logger
        self._lock = threading.Lock()
        self._hits = {}          # profile -> deque[timestamps]
        self._blocked_until = {}  # profile -> epoch seconds

    @staticmethod
    def _default_logger(message):
        print(f"[ClipLimiter] {message}", flush=True)

    def acquire(self, profile_id, kind="extraction"):
        """Count one clip-path network call, or raise AbuseBlocked.

        The first ``limit`` calls inside the window pass; the next
        one trips a block of ``block_seconds`` and is itself refused
        (the network call must not happen). Calls during the block
        are refused without extending it.
        """
        profile = str(profile_id or "principal")
        now = float(self._clock())
        with self._lock:
            blocked_until = self._blocked_until.get(profile, 0.0)
            if blocked_until > now:
                self._logger(
                    f"refused profile={profile} kind={kind} "
                    f"blockedUntil={int(blocked_until)} "
                    f"retryAfter={int(blocked_until - now)}s")
                raise AbuseBlocked(profile, kind, blocked_until, now)
            if blocked_until:
                # Block expired: fresh window, no memory of the burst.
                del self._blocked_until[profile]
                self._hits.pop(profile, None)
            hits = self._hits.setdefault(profile, deque())
            cutoff = now - self.window_seconds
            while hits and hits[0] <= cutoff:
                hits.popleft()
            if len(hits) >= self.limit:
                blocked_until = now + self.block_seconds
                self._blocked_until[profile] = blocked_until
                hits.clear()
                self._logger(
                    f"BLOCKED profile={profile} kind={kind} "
                    f"limit={self.limit}/{int(self.window_seconds)}s "
                    f"blockedUntil={int(blocked_until)} "
                    f"blockSeconds={int(self.block_seconds)}")
                raise AbuseBlocked(profile, kind, blocked_until, now)
            hits.append(now)
            return len(hits)

    def blocked_until(self, profile_id):
        profile = str(profile_id or "principal")
        with self._lock:
            until = self._blocked_until.get(profile, 0.0)
            return until if until > float(self._clock()) else 0.0

    def forget_profile(self, profile_id):
        """Profile deleted: its limiter state goes with it."""
        profile = str(profile_id or "principal")
        with self._lock:
            self._hits.pop(profile, None)
            self._blocked_until.pop(profile, None)

    def reset(self):
        """Test hook: clear every profile (never called by the app)."""
        with self._lock:
            self._hits.clear()
            self._blocked_until.clear()


# One limiter for the process; the profile key isolates users.
LIMITER = AbuseLimiter()


def acquire(profile_id, kind="extraction"):
    return LIMITER.acquire(profile_id, kind)


def reset_for_tests():
    LIMITER.reset()
