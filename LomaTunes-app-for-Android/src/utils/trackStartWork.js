// Track-start quiet window (Davi 0.1.20Testing): the lyrics bug
// only happens on the first lines. Branch-added background work
// (next-track prefetch window, counterpart metadata fetches for
// current+3, next artwork prefetch, cache maintenance) all fired
// at track start and competed with playback + the current lyrics;
// main did not have most of it, so its first lines flowed.
//
// Non-essential start work waits out a quiet window after the
// track starts. Playback and the current track's lyrics are never
// deferred. Work becomes urgent -- no deferral -- when the track
// is nearly over (short track, seek to the end), so the next
// track is still ready in time.
export const TRACK_START_QUIET_MS = 12000;
export const TRACK_START_URGENT_REMAINING_MS = 45000;
// Counterpart fetches run one by one with breathing room instead
// of back-to-back Python requests.
export const COUNTERPART_GAP_MS = 2000;

export function trackStartDeferMs({
  startedAtMs = 0,
  nowMs = 0,
  remainingMs = null,
  urgent = false,
} = {}) {
  if (urgent) return 0;
  if (remainingMs != null && Number.isFinite(remainingMs)
      && remainingMs <= TRACK_START_URGENT_REMAINING_MS) {
    return 0;
  }
  const started = Number(startedAtMs) || 0;
  const now = Number(nowMs) || 0;
  if (!started) return 0;
  return Math.max(0, started + TRACK_START_QUIET_MS - now);
}
