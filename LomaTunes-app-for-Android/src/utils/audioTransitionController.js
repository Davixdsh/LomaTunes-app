/**
 * Audio transition (Crossfade) state machine.
 *
 * The native engine owns the actual mixing. This controller owns
 * the JS-side contract, driven ONLY by native confirmation:
 *
 *   idle -> preparing -> planned -> crossfading -> completed
 *                    \-> fallback / failed / cancelled
 *
 * - `preparing`: prepareNext() was accepted (InProgress). This is
 *   NOT a prepared transition and never suppresses the normal
 *   end-of-track advance.
 * - `planned`: the engine emitted TransitionPlanned with a valid
 *   plan (fade > 0, finite start/exit, not DurationUnknown). A
 *   fallback plan counts only when its concrete timing is valid.
 * - `crossfading`: the engine emitted CrossfadeStarted for the
 *   current pair. Only now may didJustFinish be suppressed.
 * - `completed`: CrossfadeCompleted; queue identity advances once,
 *   with the incoming track's real consumed position.
 *
 * Events arrive via the native transition listener (primary) and
 * via status snapshots (complement); eventSeq dedupes the two
 * copies and stale generations/identities are dropped.
 *
 * Independent from the LomaMix visual lead (`transitionLeadMs`).
 *
 * Instrumented audit (0.4.10Testing, diagnostic only): every
 * prepare attempt gets a transitionId (`tx-N`) that rides to the
 * native engine and back on its audit events, so the JS lines
 * (selection/extraction/prepare/cancel) and the native lines
 * (decoder/buffer/planning/gains) correlate in Diagnóstico e
 * Logs. No audit path changes state, timing or mixing; stream
 * URLs/headers are never logged (the pair key embeds the URL and
 * is therefore never logged either).
 */

export function audioTransitionTrackKey(track) {
  if (!track) return '';
  // Canonical identity: the video id, however the uri is spelled
  // (music/www/youtu.be, extra params). Raw-uri keys broke the
  // completion match when identification rewrote the uri between
  // prepare and completion, vetoing identity promotion.
  if (track.videoId) return String(track.videoId);
  const uri = String(track.uri || '');
  const match = uri.match(/[?&]v=([A-Za-z0-9_-]{6,})/)
    || uri.match(/youtu\.be\/([A-Za-z0-9_-]{6,})/);
  if (match) return match[1];
  return String(
    track.id || uri
    || `${track.title || ''}|${track.artist || ''}`,
  );
}

// Track durations arrive as seconds (number), "3:45" / "1:02:03"
// strings, or durationMs. Number("3:45") is NaN, which used to
// reach the engine as duration 0 -> DurationUnknown plan -> the
// crossfade never started.
export function parseTrackDurationMs(track) {
  if (!track || typeof track !== 'object') return 0;
  const direct = Number(track.durationMs ?? track.durationMillis);
  if (Number.isFinite(direct) && direct > 0) return Math.round(direct);
  const raw = track.durationSeconds ?? track.duration;
  if (typeof raw === 'string' && raw.includes(':')) {
    const parts = raw.split(':').map((part) => Number(part));
    if (parts.length >= 2 && parts.length <= 3
      && parts.every((part) => Number.isFinite(part) && part >= 0)) {
      const seconds = parts.reduce((acc, part) => acc * 60 + part, 0);
      return seconds > 0 ? Math.round(seconds * 1000) : 0;
    }
    return 0;
  }
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0
    ? Math.round(seconds * 1000) : 0;
}

export function isValidTransitionPlan(plan) {
  if (!plan || typeof plan !== 'object') return false;
  if (plan.valid === false || plan.validPlan === false) return false;
  const kind = String(plan.kind || '').toLowerCase();
  if (kind === 'off' || kind === '') return false;
  const fallback = String(plan.fallbackReason || '').toLowerCase();
  if (fallback === 'duration-unknown' || fallback === 'durationunknown') {
    return false;
  }
  const fade = Number(plan.fadeSeconds);
  const startIn = Number(plan.startInSeconds);
  const exit = Number(plan.exitSeconds);
  if (!Number.isFinite(fade) || fade <= 0) return false;
  if (!Number.isFinite(startIn) || startIn < 0) return false;
  if (!Number.isFinite(exit) || exit <= 0) return false;
  // exit is absolute; startIn is relative to the planning
  // position, so only sanity-check magnitudes here.
  if (fade > exit + 1) return false;
  return true;
}

// Native audit lines are space-separated key=value tokens with
// sanitized values (no spaces/URLs/tokens; see PublicApi.cpp).
// Parse them into a detail object for diagnostics; numeric
// values become numbers. Anything unparsable is dropped, never
// echoed raw beyond the bounded token set.
export function parseTransitionAuditLine(line) {
  if (typeof line !== 'string' || !line) return null;
  const out = {};
  for (const token of line.slice(0, 900).split(' ')) {
    const eq = token.indexOf('=');
    if (eq <= 0) continue;
    const key = token.slice(0, eq);
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key)) continue;
    const raw = token.slice(eq + 1);
    if (!raw || raw.length > 80) continue;
    const num = Number(raw);
    out[key] = Number.isFinite(num) && /^-?\d+(\.\d+)?$/.test(raw)
      ? num : raw;
    if (Object.keys(out).length >= 40) break;
  }
  return Object.keys(out).length ? out : null;
}

function normalizeNativeEvent(input) {
  if (!input || typeof input !== 'object') return null;
  const transition = input.transition && typeof input.transition === 'object'
    ? input.transition : input;
  const event = String(
    transition.event || input.transitionEvent || input.event || '',
  );
  const state = String(
    transition.state || input.transitionState || input.state || '',
  ).toLowerCase();
  const audit = typeof transition.audit === 'string' ? transition.audit
    : typeof input.audit === 'string' ? input.audit : '';
  const hasSignal = event !== '' || state !== '' || audit !== ''
    || input.transitionCompleted === true
    || input.isTransitioning === true;
  if (!hasSignal) return null;
  return {
    event,
    state,
    eventSeq: Number(transition.eventSeq ?? input.eventSeq) || 0,
    result: String(transition.result || input.result || ''),
    stage: String(transition.stage || input.stage || ''),
    fromTrackId: String(transition.fromTrackId || input.fromTrackId || ''),
    toTrackId: String(
      transition.toTrackId || transition.nextTrackId
      || input.toTrackId || input.nextTrackId || '',
    ),
    generation: Number(transition.generation ?? input.generation) || 0,
    nextGeneration: Number(
      transition.nextGeneration ?? input.nextGeneration,
    ) || 0,
    plan: transition.plan && typeof transition.plan === 'object'
      ? transition.plan : null,
    positionMs: Number(
      transition.positionMillis ?? input.positionMillis
      ?? input.positionMs,
    ),
    durationMs: Number(
      transition.durationMillis ?? input.durationMillis
      ?? input.durationMs,
    ),
    error: input.error || null,
    audit,
  };
}

export function createAudioTransitionController(
  { getEngine, onCompleted, onDiagnostic, onStuck, onStateChange, watchdogSlackMs = 5000 } = {},
) {
  let state = 'idle';
  let prepared = null; // pair identity + mode/url (any non-idle state)
  let epoch = 0; // invalidates in-flight prepares
  let preparingKey = null;
  let lastEventSeq = 0;
  let lastEventName = '';
  let lastReason = '';
  let failedKey = null;
  let failedAtMs = 0;
  let watchdog = null;
  let playbackPlaying = true; // watchdog only runs while sounding
  let startedAtMs = 0;
  let lastReconciledSeq = 0;
  let lastReconciledKey = '';
  let transitionCounter = 0;
  // Audit dedupe: status snapshots repeat the same eventSeq many
  // times per second; a dropped/duplicate copy is logged once.
  const auditSeen = new Set();
  const auditOnce = (signature) => {
    if (auditSeen.has(signature)) return false;
    auditSeen.add(signature);
    if (auditSeen.size > 400) auditSeen.clear();
    return true;
  };

  // Allowlisted audit fields only: prepared.url / prepared.key
  // (which embeds the stream URL) must never reach diagnostics.
  const log = (event, detail = {}) => {
    if (typeof onDiagnostic === 'function') {
      try {
        onDiagnostic({
          event,
          // Explicit null (native audit with tx=none) must not
          // be misattributed to the current pair, and a pair
          // that is gone must not lend its id to later lines:
          // no stale-tx fallback. Callers that clear the pair
          // pass its id explicitly for that pair's last line.
          transitionId: 'transitionId' in detail
            ? detail.transitionId
            : prepared?.transitionId || null,
          state,
          mode: prepared?.mode || detail.mode || null,
          currentKey: detail.currentKey || prepared?.currentKey || null,
          nextKey: detail.nextKey || prepared?.nextKey || null,
          currentTitle: detail.currentTitle
            || prepared?.currentTitle || null,
          nextTitle: detail.nextTitle || prepared?.nextTitle || null,
          nextIndex: detail.nextIndex ?? prepared?.nextIndex ?? null,
          reason: detail.reason || lastReason || null,
          // Explicit level hint for the diagnostics sink: an
          // expected dedupe drop is info, never a WARN.
          level: detail.level || null,
          prepareReason: detail.prepareReason || null,
          eventSeq: detail.eventSeq || null,
          generation: detail.generation || null,
          nextGeneration: detail.nextGeneration || null,
          result: detail.result || null,
          stage: detail.stage || null,
          plan: detail.plan || prepared?.plan || null,
          audit: detail.audit || null,
          extra: detail.extra || null,
        });
      } catch (_) { /* diagnostics never break playback */ }
    }
  };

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
    if (!engine) return null;
    for (const name of names) {
      if (typeof engine[name] === 'function') {
        return engine[name](payload);
      }
    }
    return null;
  };

  function armWatchdog() {
    if (watchdog) clearTimeout(watchdog);
    watchdog = null;
    // Paused mid-fade the decks freeze: the watchdog must not
    // fire, advance the queue and start playing over the pause.
    if (state !== 'crossfading' || !playbackPlaying) return;
    // A confirmed fade that never completes must not absorb
    // finish forever: after fade + slack, fall back to the
    // normal advance exactly once.
    const fadeMs = (prepared?.plan?.fadeSeconds > 0
      ? prepared.plan.fadeSeconds * 1000
      : prepared?.crossfadeDurationMs) || 4000;
    watchdog = setTimeout(() => {
      watchdog = null;
      if (state !== 'crossfading' || !playbackPlaying) return;
      const watchdogTx = prepared?.transitionId || null;
      clearPair('fallback', 'transition-watchdog');
      log('transition_fallback', {
        reason: 'transition-watchdog', transitionId: watchdogTx,
      });
      if (typeof onStuck === 'function') onStuck();
    }, fadeMs + watchdogSlackMs);
    if (typeof watchdog?.unref === 'function') watchdog.unref();
  }

  function setState(next, reason, detail = {}) {
    const changed = state !== next;
    state = next;
    if (next === 'crossfading' && changed) armWatchdog();
    else if (next !== 'crossfading' && watchdog) {
      clearTimeout(watchdog);
      watchdog = null;
    }
    if (reason) lastReason = reason;
    if (changed) log(`transition_${next}`, { reason, ...detail });
    if (changed && typeof onStateChange === 'function') {
      if (next === 'crossfading' && !startedAtMs) startedAtMs = Date.now();
      if (next !== 'crossfading' && next !== 'completed') startedAtMs = 0;
      try { onStateChange({ state: next, mode: prepared?.mode || null,
        nextTrack: prepared?.nextTrack || null, nextKey: prepared?.nextKey || null,
        nextIndex: prepared?.nextIndex ?? null, plan: prepared?.plan || detail.plan || null,
        startedAtMs }); } catch (_) {}
    }
  }

  function clearPair(nextState, reason) {
    // Invalidate any in-flight prepare(): a pair cleared by a
    // seek/fallback event mid-prepare must not still call native
    // prepareNext and recreate an untracked deck whose
    // completion would be dropped.
    epoch += 1;
    if ((nextState === 'fallback' || nextState === 'failed') && prepared) {
      failedKey = prepared.key;
      failedAtMs = Date.now();
    }
    const clearedTx = prepared?.transitionId || null;
    prepared = null;
    preparingKey = null;
    setState(nextState, reason, { transitionId: clearedTx });
  }

  function complete(source, positionMs) {
    if (!prepared) return false;
    if (state === 'completed') return false;
    // A completed event without a real incoming position arrives
    // as 0 (bridge default), which flashed 0:00 on promotion --
    // most visible on long fades. The incoming deck
    // consumed the fade, so estimate from the plan until the
    // next status sample refines it.
    const fadeEstimateMs = prepared.plan?.fadeSeconds > 0
      ? Math.round(((prepared.plan.entrySeconds || 0) + prepared.plan.fadeSeconds) * 1000)
      : prepared.crossfadeDurationMs;
    const done = {
      ...prepared,
      source: source || 'event',
      positionMs: Number.isFinite(positionMs) && positionMs > 0
        ? positionMs
        : (fadeEstimateMs > 0 ? fadeEstimateMs : null),
    };
    epoch += 1;
    lastReconciledKey = prepared.nextKey || lastReconciledKey;
    const doneTransitionId = prepared.transitionId || null;
    prepared = null;
    preparingKey = null;
    setState('completed', source, { transitionId: doneTransitionId });
    log('transition_completed', {
      reason: source, transitionId: doneTransitionId,
      nextKey: done.nextKey, nextIndex: done.nextIndex,
      extra: { positionMs: done.positionMs },
    });
    if (typeof onCompleted === 'function') onCompleted(done);
    return true;
  }

  async function cancelPrepared(reason) {
    const had = prepared !== null || preparingKey !== null;
    // No-op cancels repeat on every status tick while the next
    // track is unavailable; log the first of each signature only.
    if (had || auditOnce(`cancel-noop:${reason}:${state}`)) {
      log('transition_cancel_requested', {
        reason: reason || 'cancel',
        extra: { hadPair: had, stateBefore: state },
      });
    }
    const wasCrossfading = state === 'crossfading' && prepared !== null;
    // A sounding fade cannot be cancelled by the next URL expiring
    // or the mode being switched off: those apply to the NEXT
    // transition. Dropping the pair here lost CrossfadeCompleted
    // (handleNativeEvent drops events with no pair), so audio moved
    // to the next track while title/cover/lyrics stayed behind.
    if (wasCrossfading
      && (reason === 'next-unavailable' || reason === 'mode-off')) {
      log('transition_cancel_deferred', { reason });
      return false;
    }
    epoch += 1;
    const pairSnapshot = prepared;
    if (!wasCrossfading) {
      prepared = null;
      preparingKey = null;
      setState('cancelled', reason || 'cancel', {
        transitionId: pairSnapshot?.transitionId || null,
      });
    }
    if (had) {
      const status = await callEngine(
        ['cancelPrepareNext', 'cancelTransition', 'cancelPreparedNext', 'clearNext'],
        { reason: reason || 'cancel',
          transitionId: pairSnapshot?.transitionId || null },
      ).catch(() => null);
      const ev = normalizeNativeEvent(status);
      log('transition_cancel_result', {
        reason: reason || 'cancel',
        transitionId: pairSnapshot?.transitionId || null,
        result: ev?.result || null, stage: ev?.stage || null,
        eventSeq: ev?.eventSeq || null,
        generation: ev?.generation || null,
        nextGeneration: ev?.nextGeneration || null,
        extra: { nativeState: ev?.state || null,
          nativeEvent: ev?.event || null, wasCrossfading },
      });
      if (ev && (ev.state === 'crossfading'
        || ev.result === 'invalid-state')) {
        // Engine refused (fade already sounding, possibly started
        // during this cancel): pair AND state stay/restore intact
        // so the completed event still promotes identity once.
        if (!prepared && pairSnapshot) prepared = pairSnapshot;
        if (prepared === pairSnapshot && state !== 'crossfading') {
          setState('crossfading', 'cancel-refused');
        }
        log('transition_cancel_refused', {
          reason,
          transitionId: pairSnapshot?.transitionId || null,
        });
        return false;
      }
      if (wasCrossfading) {
        prepared = null;
        preparingKey = null;
        setState('cancelled', reason || 'cancel', {
          transitionId: pairSnapshot?.transitionId || null,
        });
      }
    }
    return had;
  }

  // Identity check for native events: when the bridge reports a
  // toTrackId it must be the pair we prepared; empty means the
  // bridge did not know (older payloads) and state/seq decide.
  function eventMatchesPair(ev) {
    if (!prepared) return false;
    if (ev.toTrackId && prepared.nativeNextId
      && ev.toTrackId !== prepared.nativeNextId) return false;
    return true;
  }

  function handleNativeEvent(input) {
    const ev = normalizeNativeEvent(input);
    if (!ev) return false;
    // Native audit lines are diagnostic only: they never touch
    // state, eventSeq dedupe or identity promotion.
    if (ev.audit) {
      const audit = parseTransitionAuditLine(ev.audit);
      if (audit) {
        log('native_audit', {
          transitionId: audit.tx && audit.tx !== 'none'
            ? String(audit.tx) : null,
          reason: audit.ev ? String(audit.ev) : null,
          audit,
        });
      }
      return false;
    }
    if (ev.eventSeq > 0 && ev.eventSeq <= lastEventSeq) {
      // Duplicate copy -- unless it is the status complement of a
      // started/completed whose first copy was dropped (no pair
      // yet, reprepare gap): eventSeq poisoning made that loss
      // permanent. Exact event + matching pair + live state
      // reconciles; anything else stays deduped.
      const exactName = ev.event.toLowerCase();
      if (prepared && eventMatchesPair(ev)
        && (exactName === 'transitioncompleted'
          || input?.transitionCompleted === true)
        && ['preparing', 'planned', 'crossfading'].includes(state)) {
        return complete('status-reconciled', ev.positionMs);
      }
      if (prepared && eventMatchesPair(ev)
        && exactName === 'transitionstarted'
        && (state === 'preparing' || state === 'planned')) {
        setState('crossfading', 'native-started-reconciled',
          { eventSeq: ev.eventSeq });
        return false;
      }
      // The status snapshot complement of the event just
      // processed (same seq, repeated every status tick) is the
      // EXPECTED dedupe path, not a warning: it is dropped
      // silently. Only an older seq arriving late is evidence
      // worth one info line. State/timing/mixing are untouched
      // either way -- the reconciliation above already ran.
      if (ev.eventSeq === lastEventSeq
        && (!ev.event || ev.event === lastEventName)) return false;
      if (auditOnce(`drop-dup:${ev.eventSeq}`)) {
        log('transition_event_dropped', {
          reason: 'duplicate-event-seq', level: 'info',
          eventSeq: ev.eventSeq,
          generation: ev.generation,
          extra: { nativeEvent: ev.event, nativeState: ev.state,
            lastEventSeq },
        });
      }
      return false;
    }
    if (ev.eventSeq > 0) {
      lastEventSeq = ev.eventSeq;
      lastEventName = ev.event;
    }
    if (!prepared) {
      // Identity reconciliation independent of the pair: a
      // completed event whose pair was lost (stale clear, seek
      // batch) still promotes the incoming track once.
      const name0 = ev.event.toLowerCase();
      if ((name0.includes('completed') || input?.transitionCompleted === true)
        && ev.state === 'completed'
        && ev.toTrackId && typeof onCompleted === 'function'
        && ev.eventSeq !== lastReconciledSeq
        && ev.toTrackId !== lastReconciledKey) {
        lastReconciledSeq = ev.eventSeq; lastReconciledKey = ev.toTrackId;
        log('transition_completed_no_pair', {
          reason: 'reconciled-no-pair', eventSeq: ev.eventSeq,
          generation: ev.generation, nextKey: ev.toTrackId,
          plan: ev.plan,
        });
        setState('completed', 'reconciled-no-pair',
          { transitionId: null });
        onCompleted({ nextKey: ev.toTrackId, nextIndex: -1, nextTrack: null,
          currentKey: '', mode: null, plan: ev.plan,
          transitionId: null,
          positionMs: Number.isFinite(ev.positionMs) && ev.positionMs > 0 ? ev.positionMs : null,
          source: 'reconciled-no-pair' });
        return true;
      }
      if (ev.event && auditOnce(`drop-nopair:${ev.eventSeq}`)) {
        // Informational copies with no pair (mode change,
        // analysis, preserved idle/preparing snapshots) are
        // expected noise; a lost started/completed/fallback
        // with no pair stays a warning.
        const informational = name0.includes('modechanged')
          || name0.includes('analysiscompleted')
          || ev.state === 'idle' || ev.state === 'preparing';
        log('transition_event_dropped', {
          reason: 'no-pair',
          level: informational ? 'info' : null,
          eventSeq: ev.eventSeq,
          generation: ev.generation, nextKey: ev.toTrackId || null,
          extra: { nativeEvent: ev.event, nativeState: ev.state },
        });
      }
      return false;
    }
    // Anti-stale: events recorded before this pair was created
    // (seek batch delivered late) never clear/demote it.
    if (ev.eventSeq > 0 && prepared.seqAtCreate
      && ev.eventSeq <= prepared.seqAtCreate
      && !ev.event.toLowerCase().includes('completed')) {
      if (auditOnce(`drop-stale:${ev.eventSeq}`)) {
        log('transition_event_dropped', {
          reason: 'stale-before-pair', level: 'info',
          eventSeq: ev.eventSeq,
          generation: ev.generation,
          extra: { nativeEvent: ev.event, seqAtCreate: prepared.seqAtCreate },
        });
      }
      return false;
    }
    if (!eventMatchesPair(ev)) {
      log('transition_event_stale', {
        eventSeq: ev.eventSeq, generation: ev.generation,
        reason: 'pair-mismatch',
        extra: { nativeEvent: ev.event, evToTrackId: ev.toTrackId,
          nativeNextId: prepared.nativeNextId },
      });
      return false;
    }
    const name = ev.event.toLowerCase();
    const detail = {
      eventSeq: ev.eventSeq, generation: ev.generation,
      nextGeneration: ev.nextGeneration, result: ev.result || null,
      stage: ev.stage || null, plan: ev.plan,
      extra: { nativeEvent: ev.event, nativeState: ev.state,
        fromTrackId: ev.fromTrackId || null,
        toTrackId: ev.toTrackId || null,
        positionMs: Number.isFinite(ev.positionMs) ? ev.positionMs : null,
        durationMs: Number.isFinite(ev.durationMs) ? ev.durationMs : null },
    };
    // Dispatch by event NAME first; the carried state is only a
    // fallback for nameless payloads. The bridges record
    // informational events (transitionModeChanged and legacy
    // analysis-completed) with the PRESERVED transition
    // state, and prepare() calls setTransitionMode before
    // prepareNext: after a load/seek that state is 'idle', which
    // the old state-based dispatch read as a seek cancellation
    // and cleared the just-created pair. The engine still faded
    // to the next track, but CrossfadeCompleted was dropped
    // with no pair, so title/cover/lyrics stayed on the
    // previous track while its audio was already gone (Davi's
    // MEGAVERSE -> Walkin On Water video). Likewise a preserved
    // 'completed' must not complete the new pair early.
    if (name.includes('modechanged')
      || name.includes('analysiscompleted')) {
      return false;
    }
    const stateOnly = (wanted) => name === '' && ev.state === wanted;
    // 'seekCompleted' contains 'completed': it must cancel a
    // planned pair, never promote the next track's identity.
    if (name.includes('seekcompleted')) {
      if (state === 'preparing' || state === 'planned') {
        clearPair('cancelled', 'seek');
      }
      return false;
    }

    if (name.includes('completed') || stateOnly('completed')
      || input?.transitionCompleted === true) {
      // Completion is only believable after a confirmed start,
      // or as the synthesized completion of an explicit skip.
      if (state === 'crossfading' || state === 'planned'
        || state === 'preparing') {
        return complete('event', ev.positionMs);
      }
      return false;
    }
    if ((name.includes('started') || stateOnly('crossfading')) && ev.plan && prepared && (!prepared.plan || ev.plan.entrySeconds)) prepared.plan = ev.plan;
    if (name.includes('started') || stateOnly('crossfading')
      || input?.isTransitioning === true) {
      if (state === 'preparing' || state === 'planned'
        || state === 'crossfading') {
        setState('crossfading', 'native-started', detail);
        log('transition_started', detail);
      }
      return false;
    }
    if (name.includes('planned') || stateOnly('planned')) {
      // A late planned/fallback copy must never demote a fade
      // that is already sounding (cancel-refused records
      // transitionFallback with state 'crossfading').
      if (state === 'crossfading') return false;
      if (isValidTransitionPlan(ev.plan)) {
        prepared.plan = ev.plan;
        setState('planned', 'native-planned', detail);
      } else {
        // Planned event with an unusable plan (e.g.
        // DurationUnknown): never suppress finish; the normal
        // advance owns the end of the track.
        const reason = ev.plan?.fallbackReason || ev.stage
          || 'invalid-plan';
        const fallbackTx = prepared?.transitionId || null;
        clearPair('fallback', reason);
        log('transition_fallback',
          { reason, ...detail, transitionId: fallbackTx });
      }
      return false;
    }
    if (name.includes('fallback') || stateOnly('fallback')) {
      if (state === 'crossfading') return false;
      // A fallback with a concrete valid plan is still a usable
      // transition; without one it is not.
      if (isValidTransitionPlan(ev.plan)) {
        prepared.plan = ev.plan;
        setState('planned', ev.stage || 'fallback-plan', detail);
      } else {
        const fallbackTx = prepared?.transitionId || null;
        clearPair('fallback', ev.stage || 'fallback');
        log('transition_fallback',
          { ...detail, transitionId: fallbackTx });
      }
      return false;
    }
    if (name.includes('cancel') || stateOnly('cancelled')) {
      if (state !== 'crossfading') clearPair('cancelled', ev.stage);
      return false;
    }
    if (name.includes('preparing') || stateOnly('preparing')) {
      if (state === 'idle') setState('preparing', 'native-preparing', detail);
      return false;
    }
    if (stateOnly('failed') || name.includes('failed')
      || (ev.result === 'failure' && name.includes('transition'))) {
      clearPair('failed', ev.stage || 'native-failure');
      return false;
    }
    if (stateOnly('idle')) {
      // A nameless idle is a preserved status snapshot (load /
      // unload clears the event name), not a fresh event: since
      // status snapshots started carrying transition fields it
      // could clear a just-prepared pair and the crossfade
      // never appeared. Real seek cancellation arrives named
      // seekCompleted above; load/unload cancel JS-side.
      return false;
    }
    return false;
  }

  const controller = {
    getState: () => state,
    getReason: () => lastReason,
    // A pair exists in the engine (preparing/planned/crossfading).
    isPrepared: () => prepared !== null
      && ['preparing', 'planned', 'crossfading'].includes(state),
    isActive: () => state === 'crossfading' && prepared !== null,
    // ONLY a natively confirmed, currently sounding transition
    // may absorb didJustFinish. Preparing/planned never do: if
    // the track ends first, the normal advance runs.
    shouldSuppressFinish: () => state === 'crossfading'
      && prepared !== null,
    getPrepared: () => (prepared ? { ...prepared, state } : null),

    async prepare({ settings, currentTrack, nextTrack, nextIndex, stream, force = false, reason = 'unspecified' } = {}) {
      // A stored 'automix' migrates to Crossfade at the
      // profile's crossfadeDurationMs (settings service does the
      // same; this guards stale callers/snapshots).
      const mode = settings?.audioTransitionMode === 'automix'
        ? 'crossfade' : settings?.audioTransitionMode;
      if (!mode || mode === 'off' || !nextTrack || !stream?.url) {
        const skipReason = !mode || mode === 'off' ? 'mode-off'
          : !nextTrack ? 'no-next-track' : 'no-stream-url';
        if (auditOnce(`prepare-skip:${skipReason}:${nextIndex}:`
          + `${audioTransitionTrackKey(nextTrack)}`)) {
          log('transition_prepare_skipped', {
            mode: mode || null, reason: skipReason,
            prepareReason: reason, nextIndex: nextIndex ?? null,
            currentKey: audioTransitionTrackKey(currentTrack) || null,
            nextKey: audioTransitionTrackKey(nextTrack) || null,
            nextTitle: nextTrack?.title || null,
          });
        }
        // Any stale pair must die, whatever the reason the new
        // pair is unavailable (mode off, queue shrank, no URL,
        // provider blocked): it must never suppress finish.
        if (prepared || preparingKey) {
          await cancelPrepared(mode === 'off' ? 'mode-off' : 'next-unavailable');
        } else if (state !== 'idle') {
          setState('idle', 'next-unavailable');
        }
        return false;
      }
      // Never re-prepare or demote a fade that is already sounding:
      // a re-extracted next URL changes the key below, and the old
      // code overwrote the pair and fell back to `preparing`, losing
      // the completed event. Same pair (by identity) is a no-op;
      // a different pair waits for completion, then re-prepares.
      if (state === 'crossfading' && prepared) {
        const samePair = prepared.currentKey === audioTransitionTrackKey(currentTrack)
          && prepared.nextKey === audioTransitionTrackKey(nextTrack)
          && prepared.nextIndex === nextIndex;
        if (auditOnce(`prepare-deferred:${prepared.transitionId}:`
          + `${samePair}:${nextIndex}`)) log('transition_prepare_deferred', {
          mode, prepareReason: reason,
          reason: samePair ? 'already-crossfading-same-pair'
            : 'crossfading-different-pair',
          extra: { requestedNextKey:
            audioTransitionTrackKey(nextTrack) || null,
            requestedNextIndex: nextIndex ?? null },
        });
        return samePair;
      }
      const key = [
        audioTransitionTrackKey(currentTrack),
        audioTransitionTrackKey(nextTrack),
        nextIndex,
        mode,
        settings.crossfadeDurationMs,
        stream.url,
      ].join('::');
      if (!force && prepared?.key === key
        && ['preparing', 'planned', 'crossfading'].includes(state)) {
        if (auditOnce(`prepare-dedupe:${prepared.transitionId}:${state}`)) {
          log('transition_prepare_deduped', {
            mode, prepareReason: reason,
            reason: `already-${state}`,
          });
        }
        return true;
      }
      if (!force && preparingKey === key) {
        if (auditOnce(
          `prepare-dedupe-inflight:${prepared?.transitionId || 'none'}`)) {
          log('transition_prepare_deduped', {
            mode, prepareReason: reason, reason: 'prepare-in-flight',
          });
        }
        return true;
      }
      // A pair that just fell back/failed (provider blocked,
      // invalid plan) is not retried every status tick; the
      // normal advance owns the end until the pair changes.
      if (!force && failedKey === key
        && Date.now() - failedAtMs < 30000) {
        if (auditOnce(`prepare-cooldown:${failedAtMs}`)) {
          log('transition_prepare_skipped', {
            mode, prepareReason: reason, reason: 'failed-pair-cooldown',
            nextIndex: nextIndex ?? null,
            currentKey: audioTransitionTrackKey(currentTrack) || null,
            nextKey: audioTransitionTrackKey(nextTrack) || null,
            nextTitle: nextTrack?.title || null,
            extra: { cooldownRemainingMs:
              Math.max(0, 30000 - (Date.now() - failedAtMs)) },
          });
        }
        return false;
      }
      const myEpoch = ++epoch;
      preparingKey = key;
      const nativeNextId = String(
        nextTrack.videoId || nextTrack.id || '',
      );
      // Queue metadata sometimes carries no duration; the
      // extraction that produced this stream does. After
      // promotion this duration times the FOLLOWING transition,
      // so sending 0 here made every later plan
      // DurationUnknown even though the first fade worked.
      const nextDurationMs = parseTrackDurationMs(nextTrack)
        || parseTrackDurationMs(stream);
      const transitionId = `tx-${++transitionCounter}`;
      prepared = {
        key,
        transitionId,
        prepareReason: reason,
        currentKey: audioTransitionTrackKey(currentTrack),
        nextKey: audioTransitionTrackKey(nextTrack),
        currentTitle: currentTrack?.title || '',
        nextTitle: nextTrack?.title || '',
        nativeNextId,
        nextIndex,
        nextTrack,
        mode,
        url: stream.url,
        crossfadeDurationMs: settings.crossfadeDurationMs,
        plan: null,
        seqAtCreate: lastEventSeq,
      };
      setState('preparing', 'prepare-requested');
      log('transition_prepare_started', {
        mode, prepareReason: reason, reason: 'prepare-next-selected',
        extra: {
          force: force === true,
          crossfadeDurationMs: settings.crossfadeDurationMs ?? null,
          currentDurationMs: parseTrackDurationMs(currentTrack),
          nextDurationMs,
          // Extraction evidence for the selected stream (the
          // extraction itself is logged by prefetchService with
          // the same track id/title): format only, never the URL.
          streamExt: stream.ext || null,
          streamProtocol: stream.protocol || null,
          streamMimeType: stream.mimeType || null,
          streamFromCache: stream.fromCache === true,
          extractionLatencyMs: Number.isFinite(stream.latencyMs)
            ? stream.latencyMs : null,
          streamAgeMs: stream.obtainedAt
            ? Math.max(0, Date.now() - stream.obtainedAt) : null,
          streamExpiresInMs: stream.expiresAt
            ? stream.expiresAt - Date.now() : null,
          resolvedKind: stream.resolvedKind || null,
        },
      });
      const engine = await resolveEngine();
      if (myEpoch !== epoch) {
        log('transition_prepare_superseded', {
          mode, prepareReason: reason, reason: 'superseded-before-engine',
        });
        return false; // superseded/cancelled
      }
      if (!engine
        || typeof engine.prepareNext !== 'function'
        || typeof engine.setTransitionMode !== 'function') {
        log('transition_prepare_failed', {
          mode, prepareReason: reason, reason: 'engine-api-unavailable',
        });
        clearPair('fallback', 'engine-api-unavailable');
        return false;
      }
      let status;
      try {
        const modeStatus = await engine.setTransitionMode({
          mode,
          crossfadeDurationMs: settings.crossfadeDurationMs,
          transitionId,
          reason: `prepare:${reason}`,
          });
        const modeEv = normalizeNativeEvent(modeStatus);
        log('transition_mode_set', {
          mode, prepareReason: reason, reason: 'before-prepare-next',
          result: modeEv?.result || null, stage: modeEv?.stage || null,
          eventSeq: modeEv?.eventSeq || null,
          generation: modeEv?.generation || null,
          extra: { crossfadeDurationMs:
              settings.crossfadeDurationMs ?? null,
            nativeEvent: modeEv?.event || null,
            nativeState: modeEv?.state || null },
        });
        // Advance eventSeq past stale copies, but never let a
        // preserved completed state complete the new pair.
        if (modeStatus && String(modeStatus.transition?.event || modeStatus.transitionEvent || '').toLowerCase().includes('modechanged')) handleNativeEvent(modeStatus);
        if (myEpoch !== epoch) {
          log('transition_prepare_superseded', {
            mode, prepareReason: reason,
            reason: 'superseded-after-mode-set',
          });
          return false;
        }
        status = await engine.prepareNext({
          trackId: nativeNextId,
          uri: stream.url,
          url: stream.url,
          headers: stream.headers || null,
          track: nextTrack,
          title: nextTrack.title || '',
          artist: nextTrack.artist || '',
          durationMs: nextDurationMs,
          mode,
          crossfadeDurationMs: settings.crossfadeDurationMs,
          transitionId,
          reason,
          });
      } catch (error) {
        log('transition_prepare_failed', {
          mode, prepareReason: reason, reason: 'prepare-threw',
          extra: { errorName: error?.name || 'Error',
            errorCode: error?.code || null },
        });
        if (myEpoch === epoch) clearPair('failed', 'prepare-threw');
        return false;
      }
      if (myEpoch !== epoch) {
        // Cancelled/superseded while the native call was in
        // flight: make sure the engine drops this pair too --
        // unless a newer pair already owns the deck, whose
        // preparation this cancel would kill instead.
        log('transition_prepare_superseded', {
          mode, prepareReason: reason,
          reason: prepared ? 'newer-pair-owns-deck'
            : 'cancelled-in-flight',
          transitionId,
        });
        if (prepared) return false;
        await callEngine(
          ['cancelPrepareNext', 'cancelTransition'],
          { reason: 'superseded', transitionId },
        ).catch(() => null);
        return false;
      }
      preparingKey = null;
      const ev = normalizeNativeEvent(status);
      log('transition_prepare_result', {
        mode, prepareReason: reason,
        reason: ev?.result || 'no-native-status',
        result: ev?.result || null, stage: ev?.stage || null,
        eventSeq: ev?.eventSeq || null,
        generation: ev?.generation || null,
        nextGeneration: ev?.nextGeneration || null,
        plan: ev?.plan || null,
        extra: { nativeEvent: ev?.event || null,
          nativeState: ev?.state || null,
          fromTrackId: ev?.fromTrackId || null,
          toTrackId: ev?.toTrackId || null },
      });
      if (ev && (ev.result === 'failure' || ev.result === 'invalid-state')
        && ev.state !== 'crossfading') {
        clearPair('fallback', ev.stage || 'prepare-refused');
        log('transition_fallback',
          { reason: ev.stage, transitionId });
        return false;
      }
      // The status snapshot may already carry planned/started;
      // otherwise we stay in `preparing` until the listener
      // confirms. InProgress is never "prepared".
      if (ev) handleNativeEvent(status);
      return state === 'preparing' || state === 'planned'
        || state === 'crossfading';
    },

    // Native listener + status intake (deduped by eventSeq).
    handleNativeEvent,
    handleStatus: handleNativeEvent,

    // Position alone never proves a transition started; kept for
    // call-site compatibility, reports only confirmed state.
    notePosition() {
      return state === 'crossfading';
    },

    // Pause freezes both decks mid-fade: suspend the watchdog so
    // a long pause never advances/plays on its own. Resume
    // re-arms it for the remaining fade.
    notePlayback(isPlaying) {
      const playing = isPlaying === true;
      if (playing === playbackPlaying) return;
      playbackPlaying = playing;
      if (state === 'crossfading') armWatchdog();
    },

    // The user explicitly loaded another track while a sounding
    // fade could not be cancelled in the engine: drop the pair
    // JS-side so its watchdog/completed event can never advance
    // or promote over the new load seconds later.
    abandon(reason) {
      if (!prepared && !preparingKey) return false;
      if (prepared?.nextKey) lastReconciledKey = prepared.nextKey;
      const abandonedId = prepared?.transitionId || null;
      epoch += 1;
      prepared = null;
      preparingKey = null;
      setState('cancelled', reason || 'abandoned',
        { transitionId: abandonedId });
      log('transition_abandoned', {
        reason: reason || 'abandoned', transitionId: abandonedId,
      });
      return true;
    },

    // Leaving the Player mid-fade: the detached controller keeps
    // listening; returning hands its live pair to the new
    // controller so completion still promotes identity once.
    snapshot() {
      if (!prepared) return null;
      return {
        prepared: { ...prepared },
        state,
        lastEventSeq,
        lastEventName,
        lastReason,
        playbackPlaying,
        startedAtMs,
      };
    },
    adopt(snap) {
      if (!snap?.prepared || prepared) return false;
      prepared = { ...snap.prepared };
      if (prepared.transitionId) {
        // Never reuse an adopted transitionId for a later pair.
        const adopted = Number(String(prepared.transitionId)
          .replace(/^tx-/, ''));
        if (Number.isFinite(adopted)) {
          transitionCounter = Math.max(transitionCounter, adopted);
        }
      }
      if ((snap.lastEventSeq || 0) >= lastEventSeq) {
        lastEventName = snap.lastEventName || '';
      }
      lastEventSeq = Math.max(lastEventSeq, snap.lastEventSeq || 0);
      lastReason = snap.lastReason || '';
      playbackPlaying = snap.playbackPlaying !== false;
      startedAtMs = snap.startedAtMs || 0;
      setState(snap.state || 'preparing', 'adopted-detached');
      if (state === 'crossfading') armWatchdog();
      return true;
    },

    // Skip during a confirmed running transition completes it in
    // the engine; identity advances on its completed event (or
    // here only when the engine confirms success). A failed
    // skipToNext never promotes the next track in JS.
    async skip() {
      if (!prepared || state !== 'crossfading') return false;
      const pair = prepared;
      const status = await callEngine(
        ['skipToNext', 'completeTransition', 'finishTransition', 'skipTransition'],
        { nextIndex: pair.nextIndex },
      ).catch(() => null);
      if (prepared !== pair) return true; // completed via event
      const ev = normalizeNativeEvent(status);
      if (ev && (ev.result === 'failure' || ev.result === 'invalid-state')) {
        log('transition_skip_failed', { reason: ev.stage });
        return false;
      }
      if (ev && (ev.state === 'completed'
        || ev.event.toLowerCase().includes('completed'))) {
        return complete('skip', ev.positionMs);
      }
      if (status == null) return false; // no engine confirmation
      // Engine accepted (success/in-progress): completion event
      // follows; do not advance identity twice.
      return true;
    },

    cancel: cancelPrepared,

    async cancelAndReprepare(args) {
      await cancelPrepared(args?.cancelReason || 'seek');
      return controller.prepare({
        ...args, force: true, reason: args?.reason || 'seek-reprepare',
      });
    },
  };
  return controller;
}
