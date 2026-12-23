/**
 * LomaMix visual transition (stage 1) - TransitionPlan contract.
 *
 * A TransitionPlan describes one track-to-track transition shared by
 * every visual layer (cover, backdrop; lyrics later) and, in the
 * future, by the LomaAudioEngine audio crossfade. Stage 1 is visual
 * only: ~900 ms, independent of audio. When the engine lands, the
 * same plan carries the real crossfade duration and progress comes
 * from the engine snapshot instead of a local animation.
 *
 * @typedef {Object} TransitionPlan
 * @property {string} outgoingTrackId
 * @property {string} incomingTrackId
 * @property {number} generation  Monotonic; stale plans are ignored.
 * @property {number} durationMs  Visual duration (future: crossfade).
 * @property {'visual'|'audio'} source  Who drives progress.
 */

export const LOMAMIX_VISUAL_DURATION_MS = 900;

/** Stable identity of a track across audio<->videoclip flips. */
export function trackIdentity(track) {
  if (!track) return null;
  const id = track.videoId || track.id;
  return id ? String(id) : null;
}

/**
 * Decide whether a track change starts a visual transition.
 * Only a real track change counts: same identity (flip between the
 * audio and its official videoclip counterpart) never transitions,
 * and the first track shown appears without a fade.
 */
export function shouldTransition(previousTrack, nextTrack) {
  const prev = trackIdentity(previousTrack);
  const next = trackIdentity(nextTrack);
  return Boolean(prev && next && prev !== next);
}

export function createTransitionPlan(previousTrack, nextTrack, generation, durationMs = LOMAMIX_VISUAL_DURATION_MS) {
  const safeDuration = Number.isFinite(durationMs) && durationMs > 0
    ? durationMs
    : LOMAMIX_VISUAL_DURATION_MS;
  return {
    outgoingTrackId: trackIdentity(previousTrack),
    incomingTrackId: trackIdentity(nextTrack),
    generation,
    durationMs: safeDuration,
    source: 'visual',
  };
}

/** Opacities for one shared progress value in [0, 1]. */
export function layerOpacities(progress) {
  const t = Math.min(1, Math.max(0, Number.isFinite(progress) ? progress : 0));
  return { outgoing: 1 - t, incoming: 1 };
}

/** How long the outgoing layer may cover a still-loading incoming
 * cover before the fade runs anyway with the fallback artwork.
 * Playback is never blocked by artwork. */
export const LOMAMIX_INCOMING_WAIT_MS = 1500;

/**
 * Decide what a track change does, given incoming artwork readiness
 * ('ready' | 'failed' | 'pending' | 'unknown'). Real change + ready
 * or failed artwork fades now (failed uses the placeholder/fallback
 * already rendered behind); pending artwork waits under the outgoing
 * layer instead of revealing an empty image.
 */
export function transitionAction(previousTrack, nextTrack, incomingReadiness) {
  if (!shouldTransition(previousTrack, nextTrack)) return 'none';
  return incomingReadiness === 'pending' ? 'wait' : 'fade';
}

/** A finished animation only clears the outgoing layer of its own
 * generation; interrupted/older generations are stale. */
export function isCurrentGeneration(plan, generation) {
  return Boolean(plan) && plan.generation === generation;
}

/** Readiness bookkeeping for preloaded artwork, keyed by track. */
export function readinessAfter(current, event) {
  if (event === 'load') return 'ready';
  if (event === 'error') return 'failed';
  if (event === 'timeout') return current === 'ready' ? 'ready' : 'failed';
  return current || 'unknown';
}
