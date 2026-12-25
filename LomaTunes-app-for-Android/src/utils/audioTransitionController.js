/**
 * Audio transition (crossfade / AutoMix) state machine.
 *
 * The native engine owns the actual mixing. This controller owns
 * the JS-side contract:
 * - prepare the next track only when the mode is on and its stream
 *   URL was already resolved by the existing prefetch window;
 * - the queue identity advances ONLY on the engine's transition
 *   completed event (never on didJustFinish, which belongs to the
 *   outgoing deck while the incoming one is already playing);
 * - a skip pressed while a transition is running completes that
 *   transition (lands on the incoming track) instead of skipping
 *   past it;
 * - a seek cancels the prepared transition and re-prepares it
 *   against the new position.
 *
 * The engine service is assumed to expose `prepareNext` and
 * `setTransitionMode`; both are guarded, so a build without them
 * simply never prepares and the player keeps the classic
 * end-of-track advance. `completeTransition` / `cancelTransition`
 * (and aliases) are used when present, also guarded.
 *
 * This is independent from the LomaMix visual lead
 * (`transitionLeadMs`): neither reads nor changes the other.
 */

export function audioTransitionTrackKey(track) {
  if (!track) return '';
  return String(
    track.uri || track.videoId || track.id
    || `${track.title || ''}|${track.artist || ''}`,
  );
}

function transitionStateOf(status) {
  if (!status || typeof status !== 'object') return null;
  if (status.transitionCompleted === true) return 'completed';
  const raw = status.transitionState
    || status.transition?.state
    || status.transition?.status
    || status.transitionEvent
    || status.event;
  if (typeof raw === 'string') {
    const value = raw.toLowerCase();
    if (value.includes('complet') || value === 'done' || value === 'finished') {
      return 'completed';
    }
    if (value.includes('start') || value.includes('active')
      || value.includes('progress') || value.includes('running')) {
      return 'active';
    }
    if (value.includes('cancel') || value.includes('abort')) return 'cancelled';
  }
  if (status.isTransitioning === true || status.transitionActive === true) {
    return 'active';
  }
  const progress = Number(
    status.transitionProgress ?? status.transition?.progress,
  );
  if (Number.isFinite(progress) && progress > 0 && progress < 1) return 'active';
  if (Number.isFinite(progress) && progress >= 1) return 'completed';
  return null;
}

export function createAudioTransitionController({ getEngine, onCompleted } = {}) {
  let prepared = null; // { key, currentKey, nextKey, nextIndex, nextTrack, mode, url }
  let active = false;
  let preparingKey = null;

  const resolveEngine = async () => {
    try {
      const engine = typeof getEngine === 'function' ? await getEngine() : getEngine;
      return engine || null;
    } catch (_) {
      return null;
    }
  };

  const callEngine = async (names, payload) => {
    const engine = await resolveEngine();
    if (!engine) return false;
    for (const name of names) {
      if (typeof engine[name] === 'function') {
        await engine[name](payload);
        return true;
      }
    }
    return false;
  };

  function complete(source) {
    if (!prepared) return false;
    const done = { ...prepared, source: source || 'event' };
    prepared = null;
    active = false;
    preparingKey = null;
    if (typeof onCompleted === 'function') onCompleted(done);
    return true;
  }

  async function cancelPrepared(reason) {
    const had = prepared !== null;
    prepared = null;
    active = false;
    preparingKey = null;
    if (had) {
      await callEngine(
        ['cancelTransition', 'cancelPreparedNext', 'clearNext'],
        { reason: reason || 'cancel' },
      ).catch(() => false);
    }
    return had;
  }

  const controller = {
    isPrepared: () => prepared !== null,
    isActive: () => active && prepared !== null,
    // While a transition is prepared/running the engine owns the
    // end of the outgoing track: didJustFinish must not advance.
    shouldSuppressFinish: () => prepared !== null,
    getPrepared: () => (prepared ? { ...prepared } : null),

    async prepare({ settings, currentTrack, nextTrack, nextIndex, stream, force = false } = {}) {
      const mode = settings?.audioTransitionMode;
      if (!mode || mode === 'off' || !nextTrack || !stream?.url) {
        if (mode === 'off' && prepared) await cancelPrepared('mode-off');
        return false;
      }
      const key = [
        audioTransitionTrackKey(currentTrack),
        audioTransitionTrackKey(nextTrack),
        nextIndex,
        mode,
        settings.crossfadeDurationMs,
        settings.autoMixMaxDurationMs,
        stream.url,
      ].join('::');
      if (!force && (prepared?.key === key || preparingKey === key)) return true;
      const engine = await resolveEngine();
      // Guard: a service without the transition API never prepares,
      // so the classic advance stays in charge.
      if (!engine
        || typeof engine.prepareNext !== 'function'
        || typeof engine.setTransitionMode !== 'function') {
        return false;
      }
      preparingKey = key;
      try {
        await engine.setTransitionMode({
          mode,
          crossfadeDurationMs: settings.crossfadeDurationMs,
          autoMixMaxDurationMs: settings.autoMixMaxDurationMs,
        });
        await engine.prepareNext({
          uri: stream.url,
          url: stream.url,
          headers: stream.headers || null,
          track: nextTrack,
          title: nextTrack.title || '',
          artist: nextTrack.artist || '',
          durationMs: Number(nextTrack.durationMs)
            || (Number(nextTrack.duration) > 0
              ? Number(nextTrack.duration) * 1000 : 0),
          mode,
          crossfadeDurationMs: settings.crossfadeDurationMs,
          autoMixMaxDurationMs: settings.autoMixMaxDurationMs,
        });
      } catch (_) {
        preparingKey = null;
        return false;
      }
      preparingKey = null;
      prepared = {
        key,
        currentKey: audioTransitionTrackKey(currentTrack),
        nextKey: audioTransitionTrackKey(nextTrack),
        nextIndex,
        nextTrack,
        mode,
        url: stream.url,
        crossfadeDurationMs: settings.crossfadeDurationMs,
        autoMixMaxDurationMs: settings.autoMixMaxDurationMs,
      };
      active = false;
      return true;
    },

    // Engine status/event intake. Returns true when the event was
    // a completion and the queue identity was advanced via
    // onCompleted.
    handleStatus(status) {
      const state = transitionStateOf(status);
      if (!state || !prepared) return false;
      if (state === 'active') {
        active = true;
        return false;
      }
      if (state === 'cancelled') {
        prepared = null;
        active = false;
        return false;
      }
      return complete('event');
    },

    // Position-based inference for engines that do not emit a
    // started event: inside the overlap window the transition is
    // running, so a skip completes it.
    notePosition({ positionMs, durationMs } = {}) {
      if (!prepared || active) return active;
      const duration = Number(durationMs) || 0;
      const position = Number(positionMs) || 0;
      if (duration <= 0 || position <= 0) return false;
      const windowMs = prepared.mode === 'crossfade'
        ? prepared.crossfadeDurationMs
        : prepared.autoMixMaxDurationMs;
      if (windowMs > 0 && duration - position <= windowMs) active = true;
      return active;
    },

    // Skip during a running transition completes it (identity
    // advances to the incoming track). Before it starts, returns
    // false so the caller performs the normal manual next.
    async skip() {
      if (!prepared || !active) return false;
      await callEngine(
        ['completeTransition', 'finishTransition', 'skipTransition'],
        { nextIndex: prepared.nextIndex },
      ).catch(() => false);
      // If the engine emitted completion synchronously, prepared is
      // already null; otherwise advance identity now — the user
      // asked to land on the incoming track.
      if (prepared) complete('skip');
      return true;
    },

    cancel: cancelPrepared,

    // Seek: drop the prepared overlap (it was timed against the
    // old position) and prepare it again from the new one.
    async cancelAndReprepare(args) {
      await cancelPrepared('seek');
      return controller.prepare({ ...args, force: true });
    },
  };
  return controller;
}
