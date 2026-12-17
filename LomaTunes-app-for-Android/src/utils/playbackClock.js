/**
 * Shared smooth playback clock (Android + Windows).
 *
 * Native players only report position a few times per second. The reference
 * player Davi recorded updates its progress fill and lyric word fill every
 * display frame (~16-17ms in the JSON), interpolating from the media clock
 * between samples. These pure helpers are that interpolation: anchored on
 * the last REAL sample, extrapolated only while playing, capped so buffering
 * cannot run away, and monotonic so a slightly late sample never makes the
 * bar or the karaoke fill step backwards.
 */

export const MAX_EXTRAPOLATION_MS = 1000;
export const MAX_BACKWARD_CORRECTION_MS = 750;
export const TRACK_END_TOLERANCE_MS = 350;

/** Display-frame callback (requestAnimationFrame on device, 16ms fallback). */
export function requestFrame(callback) {
  if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(callback);
  return setTimeout(() => callback(Date.now()), 16);
}

export function cancelFrame(id) {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
  clearTimeout(id);
}

function finiteMs(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, number) : 0;
}

/** Interpolated display position for an anchor {pos, at}. */
export function interpolatedPosition(anchor, nowMs, isPlaying, durationMs = 0) {
  const pos = finiteMs(anchor?.pos);
  const duration = finiteMs(durationMs);
  if (!isPlaying) return duration > 0 ? Math.min(pos, duration) : pos;
  const elapsed = Math.min(
    MAX_EXTRAPOLATION_MS,
    Math.max(0, finiteMs(nowMs) - finiteMs(anchor?.at)),
  );
  const candidate = pos + elapsed;
  return duration > 0 ? Math.min(candidate, duration) : candidate;
}

/**
 * Re-anchor on a fresh real sample without stepping backwards: when the
 * sample is only slightly behind where interpolation already painted (the
 * usual case — the sample was captured before it reached JS), keep the
 * painted position as the new anchor. A large drop is a real seek, a track
 * change or long buffering, and snaps to the sample immediately.
 */
export function reanchorPosition(anchor, sampleMs, nowMs, isPlaying, durationMs = 0) {
  const sample = finiteMs(sampleMs);
  const now = finiteMs(nowMs);
  if (!isPlaying || !anchor) return { pos: sample, at: now };
  const painted = interpolatedPosition(anchor, now, true, durationMs);
  if (sample < painted && painted - sample <= MAX_BACKWARD_CORRECTION_MS) {
    return { pos: painted, at: now };
  }
  return { pos: sample, at: now };
}

/**
 * Per-frame display value: interpolate, but never move backwards by a small
 * correction (that visible step is what made the bar/lyrics feel choppy).
 * Pausing and large drops (seek/track change) apply immediately.
 */
export function smoothDisplayPosition(previousMs, anchor, nowMs, isPlaying, durationMs = 0) {
  const candidate = interpolatedPosition(anchor, nowMs, isPlaying, durationMs);
  const previous = finiteMs(previousMs);
  if (!isPlaying) return candidate;
  if (candidate < previous && previous - candidate <= MAX_BACKWARD_CORRECTION_MS) {
    return previous;
  }
  return candidate;
}

/** True when the position is effectively the end of the track. */
export function isAtTrackEnd(positionMs, durationMs, toleranceMs = TRACK_END_TOLERANCE_MS) {
  const duration = finiteMs(durationMs);
  if (!(duration > 0)) return false;
  return finiteMs(positionMs) >= duration - Math.max(0, Number(toleranceMs) || 0);
}

/**
 * One-shot finish guard, keyed by load generation + track. Pausing and
 * resuming while a track is ending can make native players emit
 * didJustFinish more than once (and some restart the track on play after
 * the end); the queue must advance exactly once per finished load. Seeking
 * back into the track clears the key so it can finish again.
 */
export function createFinishGuard() {
  const claimed = new Set();
  return {
    claim(key) {
      if (!key || claimed.has(key)) return false;
      claimed.add(key);
      return true;
    },
    has(key) {
      return !!key && claimed.has(key);
    },
    clear(key) {
      if (key) claimed.delete(key);
    },
  };
}
