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

export const LOMAMIX_VISUAL_DURATION_MS = 1200;

/** RNW Animated native driver does not animate opacity reliably
 * (Davi Testing 0.1.0Testing: dry swap, no visible fade; the Windows
 * controls adapter already forces the JS driver for hudOpacity).
 * Android keeps the native driver. */
export function useNativeDriverForPlatform(os) {
  return os !== 'windows';
}

/** A component load/error URI counts only if it is one of the exact
 * candidates requested for that layer; no-URI events count only when
 * there were no candidates (placeholder/fallback settled). */
export function artworkEventUriAccepted(uri, candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  return uri ? list.includes(uri) : list.length === 0;
}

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

/** Ease-in-out for state-driven progress (no Animated node). */
export function easeInOutProgress(progress) {
  // Smootherstep: zero slope at both ends, gentler than the old
  // quadratic ease (Davi: transitions felt too fast/abrupt).
  const t = Math.min(1, Math.max(0, Number.isFinite(progress) ? progress : 0));
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/**
 * Opacities for the shared progress values.
 *
 * Davi's direction (2026-12-24, after testing 0.1.6Testing): the
 * CURRENT cover/backdrop opacity lowers to zero, revealing the next
 * cover/backdrop already at 100% behind it, untouched, track after
 * track. The incoming layer never animates. Same on both platforms:
 * preview/incoming stay at 1, current (lead) and outgoing (skip)
 * fade OUT with the one shared progress.
 *
 * Windows paint order: RNW Fabric paints a later-mounted TrackArtwork
 * Image above siblings regardless of tree order, so the Windows
 * adapter remounts the current layer (key includes the preview id)
 * when the preview appears -- the current image then paints on top
 * and its fade-out is what the eye sees. The outgoing layer mounts
 * last on skip, so it is already on top.
 */
export function layerOpacities(progress, options = {}) {
  const t = Math.min(1, Math.max(0, Number.isFinite(progress) ? progress : 0));
  const leadRaw = Number(options.leadProgress);
  const lead = Math.min(1, Math.max(0, Number.isFinite(leadRaw) ? leadRaw : 0));
  // Windows (Davi 0.1.16Testing): a preview Image mounted under the
  // current cover still PAINTS OVER it on RNW Fabric (Composition
  // visual order is not tree order), so the next cover appeared the
  // moment the track started. The proven Windows blend is the
  // preview fading IN over the opaque current layer (0.1.6Testing,
  // Davi saw the crossfade); the visual result is the same gradual
  // reveal, and the current cover stays fully visible until the
  // lead window. Android tree order is honoured, so there the
  // current layer fades OUT over the untouched preview (Davi's
  // exact design).
  if (options.os === 'windows' && !options.hasOutgoing) {
    return { outgoing: 1 - t, incoming: 1, preview: lead, current: 1 };
  }
  return {
    outgoing: 1 - t,
    incoming: 1,
    preview: 1,
    current: options.hasOutgoing ? 1 : 1 - lead,
  };
}

/**
 * Animated counterparts of layerOpacities: same assignment, but as
 * interpolations of the progress/lead Animated.Values so each frame
 * writes only the artwork layers' native opacity -- no React
 * re-render of the Player (lyrics/controls/title untouched, Davi:
 * opacity only on the cover area and the background). Writing state
 * per frame re-rendered the whole tree and RNW committed only a
 * few frames, so the fade stepped instead of blending.
 */
export function animatedLayerOpacities(progressValue, leadValue, options = {}) {
  const alpha = Number.isFinite(options.backdropAlpha)
    ? options.backdropAlpha : 1;
  const fadeOut = value => value.interpolate({
    inputRange: [0, 1], outputRange: [1, 0],
  });
  const fadeOutBackdrop = value => value.interpolate({
    inputRange: [0, 1], outputRange: [alpha, 0],
  });
  const fadeInBackdrop = value => value.interpolate({
    inputRange: [0, 1], outputRange: [0, alpha],
  });
  if (options.os === 'windows' && !options.hasOutgoing) {
    return {
      outgoing: fadeOut(progressValue),
      outgoingBackdrop: fadeOutBackdrop(progressValue),
      preview: leadValue,
      previewBackdrop: fadeInBackdrop(leadValue),
      current: 1,
      currentBackdrop: alpha,
    };
  }
  return {
    outgoing: fadeOut(progressValue),
    outgoingBackdrop: fadeOutBackdrop(progressValue),
    preview: 1,
    previewBackdrop: alpha,
    current: options.hasOutgoing ? 1 : fadeOut(leadValue),
    currentBackdrop: options.hasOutgoing ? alpha : fadeOutBackdrop(leadValue),
  };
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

/**
 * Artwork readiness, split by proof level (Davi review 2026-12-23):
 * Image.prefetch success is NOT drawable proof -- on React Native
 * Windows 0.85.4 it is NYI and resolves true without downloading
 * (ImageViewManagerModule.cpp). Only the rendered image component's
 * onLoad proves a layer can be revealed. Cover and backdrop confirm
 * separately; prefetch absence/failure is never definitive failure.
 *
 * state: { signature, prefetch, cover, backdrop, timedOut }
 *   prefetch: 'idle'|'started'|'done'|'unavailable'|'failed'
 *   cover/backdrop: 'pending'|'ready'|'failed'
 */
export function initialArtworkReadiness(signature) {
  return { signature: signature || null, prefetch: 'idle',
    cover: 'pending', backdrop: 'pending', timedOut: false };
}

export function artworkReadinessAfter(state, event) {
  const current = state || initialArtworkReadiness(null);
  switch (event) {
    case 'prefetch-start': return { ...current, prefetch: 'started' };
    case 'prefetch-done': return { ...current, prefetch: 'done' };
    case 'prefetch-unavailable': return { ...current, prefetch: 'unavailable' };
    case 'prefetch-failed': return { ...current, prefetch: 'failed' };
    case 'cover-load': return { ...current, cover: 'ready' };
    case 'cover-error': return { ...current, cover: 'failed' };
    case 'backdrop-load': return { ...current, backdrop: 'ready' };
    case 'backdrop-error': return { ...current, backdrop: 'failed' };
    case 'timeout': return { ...current, timedOut: true };
    default: return current;
  }
}

/** Reveal only when both layers are component-proven (ready or
 * definitively failed -> fallback) or the bounded wait expired.
 * Prefetch state never settles a layer. */
/** A component load/error event only counts for the artwork
 * signature it was requested under. Late events from a previous URL
 * (same track, new cover) or a previous track are discarded. */
export function artworkEventAccepted(state, eventSignature) {
  return Boolean(state) && Boolean(eventSignature) &&
    state.signature === eventSignature;
}

export function artworkSettled(state) {
  if (!state) return false;
  if (state.timedOut) return true;
  // Cover proof starts the fade; the backdrop shares the same
  // progress and is normally already cached from the queue. Also
  // requiring the backdrop component event held the outgoing cover
  // opaque for the full 1500 ms wait whenever that event lagged on
  // RNW, so the change read as a dry swap (Davi 0.1.4Testing).
  return state.cover === 'ready' || state.cover === 'failed';
}

/**
 * Transition lifecycle controller, pure and testable. Identity is
 * separated from the metadata object: metadata/counterpart/cover-URL
 * updates for the same track id never interrupt a running animation.
 * A real new track interrupts in a controlled way with a new
 * generation; only the current generation may clear its outgoing
 * layer. Final cleanup is animation end or dispose() (unmount).
 *
 * deps: startAnimation(plan, onFinished) -> { stop() }
 *       onOutgoingChange(trackOrNull)
 *       schedule(fn, ms) -> cancelFn
 *       isArtworkSettled(trackId) -> boolean
 *       onWaitTimeout(plan)
 */
export function createTransitionController(deps) {
  let generation = 0;
  let activeAnimation = null;
  let activePlan = null;
  let waitingPlan = null;
  let cancelWait = null;
  let disposed = false;
  let currentId = null;
  let latestTrack = null;

  const stopWaiting = () => {
    if (cancelWait) cancelWait();
    cancelWait = null;
    waitingPlan = null;
  };
  const startFade = (plan) => {
    stopWaiting();
    if (activeAnimation) activeAnimation.stop();
    activePlan = plan;
    activeAnimation = deps.startAnimation(plan, () => {
      if (disposed || plan.generation !== generation) return;
      activeAnimation = null;
      activePlan = null;
      deps.onOutgoingChange(null);
    });
  };

  return {
    /** Real identity change (or first track). Returns the plan. */
    trackChanged(previousTrack, nextTrack) {
      if (disposed) return null;
      const nextId = trackIdentity(nextTrack);
      if (!shouldTransition(previousTrack, nextTrack)) {
        if (nextId) { currentId = nextId; latestTrack = nextTrack; }
        return null;
      }
      // Outgoing layer is the latest valid version of the previous
      // track, even if the caller still holds a stale object.
      const outgoingTrack = latestTrack &&
        trackIdentity(latestTrack) === trackIdentity(previousTrack)
        ? latestTrack : previousTrack;
      generation += 1;
      const plan = createTransitionPlan(previousTrack, nextTrack, generation);
      currentId = nextId;
      latestTrack = nextTrack;
      deps.onOutgoingChange(outgoingTrack);
      if (deps.isArtworkSettled(nextId)) {
        startFade(plan);
      } else {
        // Hold outgoing opaque; a previous animation is interrupted
        // in a controlled way, its generation is now stale.
        if (activeAnimation) { activeAnimation.stop(); activeAnimation = null; }
        activePlan = null;
        stopWaiting();
        waitingPlan = plan;
        cancelWait = deps.schedule(() => {
          if (disposed || plan.generation !== generation) return;
          if (deps.onWaitTimeout) deps.onWaitTimeout(plan);
          startFade(plan);
        }, LOMAMIX_INCOMING_WAIT_MS);
      }
      return plan;
    },
    /** Lead fade already revealed this track: adopt it as current
     * without an outgoing fade (natural end). */
    adoptTrack(track) {
      if (disposed) return;
      const id = trackIdentity(track);
      if (!id) return;
      generation += 1;
      stopWaiting();
      if (activeAnimation) { activeAnimation.stop(); activeAnimation = null; }
      activePlan = null;
      currentId = id;
      latestTrack = track;
      deps.onOutgoingChange(null);
    },
    /** Same-id metadata/counterpart/cover update: never interrupts. */
    metadataUpdated(track) {
      if (disposed) return;
      const id = trackIdentity(track);
      if (id && id === currentId) { latestTrack = track; return; }
      // Identity actually changed without trackChanged: ignore here;
      // the identity effect owns real changes.
    },
    /** Incoming artwork settled while waiting: fade now. */
    artworkSettled(trackId) {
      if (disposed || !waitingPlan) return;
      if (waitingPlan.incomingTrackId !== trackId) return;
      if (waitingPlan.generation !== generation) return;
      startFade(waitingPlan);
    },
    dispose() {
      disposed = true;
      stopWaiting();
      if (activeAnimation) { activeAnimation.stop(); activeAnimation = null; }
      activePlan = null;
    },
    get generation() { return generation; },
    get latestTrack() { return latestTrack; },
    get activePlan() { return activePlan; },
    get waitingPlan() { return waitingPlan; },
  };
}

/**
 * Lead transition (Davi 2026-12-24): near the end of the track the
 * current cover/backdrop gradually lose opacity revealing the next
 * track underneath, starting `leadMs` before the end (default
 * 3000, user-editable in Profile > Player). The lead is also the
 * fade duration; the TransitionPlan carries it so the future
 * LomaAudioEngine crossfade shares the same plan/progress.
 * Pure decision: given playback position, where are we?
 *   idle: before the lead window (or no next / lead off / paused
 *         before it) -- current fully opaque, no preview layer.
 *   lead: inside the window -- progress 0..1, remainingMs to end.
 *   done: at/past the end -- next fully revealed.
 * Pausing inside the window freezes progress at the position;
 * seeking back before the window returns to idle.
 */
export const LOMAMIX_PRELOAD_MS = 2000;

export function leadTransitionState({ positionMs, durationMs, leadMs, hasNext }) {
  const lead = Number(leadMs);
  const duration = Number(durationMs);
  const position = Number(positionMs);
  if (!hasNext || !(lead > 0) || !(duration > 0)
      || !Number.isFinite(position)) {
    return { phase: 'idle', progress: 0, remainingMs: null };
  }
  const startAt = Math.max(0, duration - lead);
  if (position < startAt) {
    const remainingMs = duration - position;
    // Preload phase: mount the preview layers (progress still 0)
    // shortly before the lead window so their images are loaded
    // and decoded when the fade starts. Mounting only at lead
    // start compressed the visible backdrop fade to under a
    // second while the blurred image loaded (Davi 0.1.20Testing:
    // current background disappeared, next rose very fast).
    if (remainingMs <= lead + LOMAMIX_PRELOAD_MS) {
      return { phase: 'preload', progress: 0, remainingMs };
    }
    return { phase: 'idle', progress: 0, remainingMs };
  }
  if (position >= duration) {
    return { phase: 'done', progress: 1, remainingMs: 0 };
  }
  const remainingMs = duration - position;
  return {
    phase: 'lead',
    progress: Math.min(1, Math.max(0, 1 - remainingMs / lead)),
    remainingMs,
  };
}
