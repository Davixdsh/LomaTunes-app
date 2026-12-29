import { Platform } from 'react-native';
import { onMusicPreferencesChange, getPreferenceScope } from './musicPreferencesService';
import { getUrlExpiryMs } from '../utils/streamMetadata';
/**
 * Prepare upcoming URLs sequentially (one native extraction at a
 * time, so prefetch never competes with playback or the karaoke
 * animation). In AUDIO mode (the common case, Davi 0.5.3 CPU
 * 40-50% while playing): audio for the next three tracks plus
 * lyrics, and the music video only for the next track at 720p --
 * extracting three 1440p clips nobody asked for yet was pure
 * CPU/antibot burn. In video mode both versions of the next
 * three stay ready at full quality, as before.
 */

import { getStreamUrl } from './mediaService';
import {
  BLOCKED_COOLDOWN_MS,
  BLOCKED_CODES,
  MAX_BACKOFF_MS,
  tripCircuitBreaker,
  circuitBreakerRemainingMs,
  getCircuitBreakerCode,
  resetCircuitBreaker,
  errorPatch,
} from './prefetchBackoff';
import {
  MAX_AHEAD_TRACKS,
  states,
  inFlightTasks,
  trackIdHash,
  taskKey,
  pruneStaleStates,
  notify,
  getPrefetchState,
  stateMatchesTrack,
  identityPatch,
  isPrefetched,
  getPrefetchedStream,
  isStreamExpired,
  setState,
  removeState,
  totalCachedBytes,
  onPrefetchChange,
  getPrefetchStates,
  waitForPrefetchedStream,
} from './prefetchState';

export {
  onPrefetchChange,
  getPrefetchStates,
  getPrefetchState,
  isPrefetched,
  getPrefetchedStream,
  waitForPrefetchedStream,
};
import { prefetchLyricsForTrack } from './lyricsService';
import { scheduleBackgroundWork, PRIORITY } from './backgroundWorkScheduler';
import { resolveAudioSource, resolveVideoSource } from './audioSourceService';
import {
  startOperation,
  logEvent,
  monotonicNowMs,
  elapsedSince,
} from './diagnosticsService';
import { clipBreakerOpen } from '../utils/clipSessionBreaker';

// Kept for compatibility: URL prefetch does not accumulate media bytes.
const MAX_CACHE_BYTES = 512 * 1024 * 1024;
const AUDIO_QUALITY = 'high';
// Rescheduling after cancellation/error (the native module was busy).
const RETRY_DELAY_MS = 4000;
const MAX_RETRY_ATTEMPTS = 3;
const MAX_CONSECUTIVE_ERRORS = 2;

let activeSession = 0;
let windowPromise = null;
let activeWindowKey = null;
let pendingWindow = null;
let enabled = true;
let consecutiveErrors = 0;
let retryTimer = null;
let retryPayload = null;
let retryAttempts = 0;
// Last explicitly scheduled window key: retryAttempts only reset
// for a DIFFERENT window. Resetting on every explicit scheduling
// of the same window (queue/playback effects reschedule often)
// made the attempt cap unreachable and the retry loop endless.
let lastScheduleKey = null;
export function setPrefetchEnabled(value) {
  enabled = !!value;
  if (!enabled) cancelPrefetch();
}

function clearRetryTimer() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function scheduleRetry(payload, delay = RETRY_DELAY_MS, countAttempt = true) {
  // A wait aligned to a provider-blocked backoff/breaker is not
  // a retry attempt: counting it stranded the Next #1 probe
  // after three waits, with no timer left to ever retry.
  if (!enabled || !payload) return;
  if (countAttempt && retryAttempts >= MAX_RETRY_ATTEMPTS) return;
  if (countAttempt) retryAttempts += 1;
  retryPayload = payload;
  clearRetryTimer();
  retryTimer = setTimeout(() => {
    retryTimer = null;
    const next = retryPayload;
    retryPayload = null;
    if (!enabled || !next) return;
    logEvent('PREFETCH', `Retomando pré-carga (tentativa ${retryAttempts}/${MAX_RETRY_ATTEMPTS})`, {
      detail: { mediaType: next.mediaType },
    });
    consecutiveErrors = 0;
    schedulePrefetch(next, { isRetry: true });
  }, delay);
}

async function prepareTask(track, mediaType, role, displayRole, session, qualityOverride = null) {
  const originalKey = taskKey(track, mediaType);
  let existing = states.get(originalKey);
  if ((existing?.status === 'ready' || existing?.status === 'unavailable')
      && !stateMatchesTrack(existing, track)) {
    removeState(originalKey);
    existing = null;
  }

  if (existing?.status === 'ready' && !isStreamExpired(existing)) return { status: 'ready' };
  if (existing?.status === 'downloading') return { status: 'downloading' };
  // Still inside this task's error backoff: do not re-extract (the
  // window retry timer is aligned to retryAfterAt instead).
  if (existing?.status === 'error' && existing.retryAfterAt > Date.now()) {
    return { status: 'backoff', code: existing.errorCode || null, retryAfterAt: existing.retryAfterAt };
  }

  const startedMono = monotonicNowMs();
  // Crossfade audit correlation for the extraction of a possible
  // next track: same track id/title the prepare line logs.
  // Format/code/duration only -- never the stream URL/headers.
  const auditDetail = {
    auditEvent: 'extraction', mediaType, role, displayRole,
    trackId: track?.videoId || track?.id || null,
    title: track?.title || null, idHash: trackIdHash(track),
  };
  let effectiveUri = track?.uri || null;
  let resolvedSource = null;

  try {
    resolvedSource = mediaType === 'video'
      ? await resolveVideoSource(track)
      : await resolveAudioSource(track);
    if (resolvedSource?.uri) effectiveUri = resolvedSource.uri;
  } catch (error) {
    logEvent('PREFETCH', 'Crossfade audit: extraction_failed', { level: 'error', detail: { ...auditDetail, stage: 'identify-source', error: error.message, code: error?.code || null, latencyMs: elapsedSince(startedMono) } });
    // Only an AUDIO refusal trips the global breaker: a blocked
    // clip (optional, last task) must not starve the audio
    // prefetch every following Crossfade depends on.
    if (mediaType === 'audio') tripCircuitBreaker(error?.code);
    setState(originalKey, {
      key: originalKey, type: mediaType, status: 'error',
      title: track?.title || '', error: error?.message || 'Falha ao identificar fonte',
      ...errorPatch(existing, error?.code, error?.category),
    });
    return { status: 'error', code: error?.code || null };
  }
  // Resolution is local now; still never start native extraction
  // for an already-canceled window.
  // Never start native extraction for an already-canceled window.
  if (session !== activeSession || !enabled || pendingWindow) return { status: 'cancelled' };
  if (!resolvedSource?.uri || resolvedSource.fallback) {
    if (mediaType === 'video'
        && resolvedSource?.fallbackReason === 'no-counterpart') {
      // No official counterpart delivered for this track: a
      // settled answer, not an error, and never a reason to search
      // a clip version (Davi's rule, 2026-12-20). The state is
      // pruned when the track leaves the next-three window.
      setState(originalKey, { key: originalKey, type: mediaType, status: 'unavailable', unavailableReason: 'no-counterpart', title: track?.title || '', error: null, ...identityPatch(track, resolvedSource) });
      logEvent('PREFETCH', 'Crossfade audit: extraction_unavailable', { level: 'warn', detail: { ...auditDetail, stage: 'resolve-source', code: 'no-counterpart', latencyMs: elapsedSince(startedMono) } });
      return { status: 'unavailable' };
    }
    setState(originalKey, {
      key: originalKey, type: mediaType, status: 'error', title: track?.title || '',
      error: 'Sem endereço para a faixa selecionada',
      ...errorPatch(existing, 'SOURCE_NOT_CONFIRMED', 'source'),
    });
    logEvent('PREFETCH', 'Crossfade audit: extraction_failed', { level: 'warn', detail: { ...auditDetail, stage: 'resolve-source', code: 'SOURCE_NOT_CONFIRMED', latencyMs: elapsedSince(startedMono) } });
    return { status: 'error', code: 'SOURCE_NOT_CONFIRMED' };
  }

  const quality = qualityOverride
    || (mediaType === 'video' ? '1440p' : AUDIO_QUALITY);
  const operation = startOperation(
    'PREFETCH',
    `Preparando ${mediaType} "${track?.title || ''}" (${displayRole})`,
    { detail: { ...auditDetail, stage: 'extract-url', fonte: resolvedSource?.kind || 'original' } }
  );

  try {
    setState(originalKey, {
      key: originalKey,
      type: mediaType,
      status: 'downloading',
      role,
      displayRole,
      uri: effectiveUri || null,
      originalUri: track?.uri || null,
      title: track?.title || '',
      ...identityPatch(track, resolvedSource),
      fileSize: 0,
      error: null,
      resolvedSource: resolvedSource || null,
      streamUrl: null,
      expiresAt: null,
      obtainedAt: null,
      latencyMs: null,
    });

    // STREAMING: prefetch only the direct URL + metadata. No file is
    // downloaded; ExoPlayer fetches the bytes on demand.
    // Prefetch is anonymous-only end to end: purpose tells Python
    // to skip the account reserve (and the second anonymous pass),
    // so background preparation never spends the connected
    // account on a track that may not play.
    const extraction = getStreamUrl(effectiveUri, mediaType, { quality, trackMeta: track, prefetch: true, purpose: 'prefetch' });
    inFlightTasks.set(originalKey, extraction);
    let result;
    try {
      result = await extraction;
    } finally {
      if (inFlightTasks.get(originalKey) === extraction) inFlightTasks.delete(originalKey);
    }
    // A cancelled/rescheduled window must not discard a URL that
    // finished extracting: advancing onto this track cancels the
    // window first (loadTrack), and discarding here forced a fresh
    // ~5s extraction for a URL that was already ready.
    const windowMovedOn = session !== activeSession || !enabled;

    if (!result?.success || !result.url) {
      if (result?.code === 'WINDOWS_MP4_PREFETCH_REMUX_SKIPPED') {
        // Windows clip would need a whole download+remux just to
        // prefetch: never burn that CPU/disk during playback. The
        // flip itself extracts (and remuxes) on demand.
        setState(originalKey, { status: 'unavailable', unavailableReason: 'prefetch-remux-skipped', error: null, latencyMs: elapsedSince(startedMono) });
        operation.warn('Crossfade audit: extraction_unavailable', { ...auditDetail, stage: 'extract-url', code: result.code, latencyMs: elapsedSince(startedMono) });
        return { status: 'unavailable' };
      }
      if (result?.code === 'CANCELLED') {
        const latencyMs = elapsedSince(startedMono);
        setState(originalKey, { status: 'cancelled', error: null, latencyMs });
        operation.warn('Crossfade audit: extraction_cancelled', { ...auditDetail, stage: 'extract-url', code: 'CANCELLED', latencyMs });
        return { status: 'cancelled' };
      }
      consecutiveErrors += 1;
      if (mediaType === 'audio') tripCircuitBreaker(result?.code);
      const latencyMs = elapsedSince(startedMono);
      const category = result?.category || result?.diagnostic?.category || null;
      const patch = errorPatch(existing, result?.code, category);
      setState(originalKey, {
        status: 'error',
        error: result?.error || 'Falha no prefetch.',
        latencyMs,
        ...patch,
      });
      operation.fail(`Crossfade audit: extraction_failed (${result?.code || 'UNKNOWN'})`, {
        ...auditDetail, stage: 'extract-url',
        code: result?.code || null, latencyMs,
        // Safe cause + how many clients refused + when this task may
        // be retried: separates antibot from format/network without
        // logging ids, titles or URLs beyond the existing idHash.
        category,
        attempts: Array.isArray(result?.extraction_attempts)
          ? result.extraction_attempts.length
          : (result?.diagnostic?.extractionAttempts?.length || 0),
        retryInMs: Math.max(0, patch.retryAfterAt - Date.now()),
      });
      return { status: 'error', code: result?.code || null, retryAfterAt: patch.retryAfterAt };
    }

    consecutiveErrors = 0;
    // The provider is answering audio again: close the breaker
    // so the rest of the window (Next #2/#3) proceeds instead
    // of waiting out the full 5 minutes.
    if (mediaType === 'audio' && circuitBreakerRemainingMs() > 0) {
      const breakerCode = getCircuitBreakerCode();
      resetCircuitBreaker();
      logEvent('PREFETCH', 'Circuito de pré-carga fechado por extração de áudio', {
        detail: { code: breakerCode },
      });
    }
    const latencyMs = elapsedSince(startedMono);
    const format = result.format || {};
    setState(originalKey, {
      status: 'ready',
      role,
      displayRole,
      fileSize: 0,
      filePath: null,
      streamUrl: result.url,
      headers: result.headers || null,
      obtainedAt: result.obtainedAt || Date.now(),
      expiresAt: result.expiresAt || getUrlExpiryMs(result.url),
      ext: format.ext || result.ext || '',
      protocol: format.protocol || result.protocol || '',
      playback_ext: format.playback_ext || result.playback_ext || '',
      mimeType: format.mime_type || result.mimeType || '',
      quality: result.quality || quality,
      // Extraction duration rides along: after promotion this
      // track is the CURRENT one, and its duration is what the
      // next transition plan is timed against. Dropping it made
      // every later plan DurationUnknown when the queue
      // metadata carried no duration.
      duration: Number(result.duration || format.duration || 0) || 0,
      width: Number(format.width || result.width || 0) || 0,
      height: Number(format.height || result.height || 0) || 0,
      fromCache: result.fromCache === true,
      latencyMs,
      errorCode: null,
      errorCategory: null,
      errorCount: 0,
      retryAfterAt: null,
    });
    operation.success(windowMovedOn
      ? 'Crossfade audit: extraction_success (janela cancelada; URL guardada)'
      : 'Crossfade audit: extraction_success', {
      ...auditDetail, stage: 'extract-url', code: 'OK',
      latencyMs,
      fromCache: result.fromCache === true,
      fonte: resolvedSource?.kind || 'original',
      ext: format.ext || result.ext || null,
      protocol: format.protocol || result.protocol || null,
      mimeType: format.mime_type || result.mimeType || null,
      expiresInMs: result.expiresAt
        ? result.expiresAt - Date.now() : null,
      windowMovedOn,
    });
    return { status: 'ready' };
  } catch (error) {
    if (inFlightTasks.get(originalKey)) inFlightTasks.delete(originalKey);
    consecutiveErrors += 1;
    if (mediaType === 'audio') tripCircuitBreaker(error?.code);
    const patch = errorPatch(existing, error?.code, error?.category);
    setState(originalKey, {
      status: 'error',
      error: error?.message || 'Exceção.',
      latencyMs: elapsedSince(startedMono),
      ...patch,
    });
    operation.fail('Crossfade audit: extraction_failed', {
      ...auditDetail, stage: 'extract-url',
      latencyMs: elapsedSince(startedMono),
      erro: error?.message || 'exceção',
      code: error?.code || null,
      category: error?.category || null,
      retryInMs: Math.max(0, patch.retryAfterAt - Date.now()),
    });
    return { status: 'error', code: error?.code || null, retryAfterAt: patch.retryAfterAt };
  }
}

// The immediate next track is Crossfade-critical: its audio
// extraction is the one prepareNext waits on. The 5-minute
// breaker outlives a whole song, so gating Next #1 on it made
// one provider-blocked Next #2/#3/clip break every following
// transition. Next #1 instead retries on its own per-task
// backoff (60s doubling) as a single probe; success closes the
// breaker for the rest of the window, failure re-trips it.
function nextOneAudioState(payload) {
  const track = payload?.queue?.[payload.currentIndex + 1];
  return track ? states.get(taskKey(track, 'audio')) || null : null;
}

function scheduleBreakerRetry(payload) {
  if (!enabled || !payload) return;
  const remaining = circuitBreakerRemainingMs();
  if (remaining <= 0) return;
  // Wake for the Next #1 probe at its backoff expiry, not only
  // when the full breaker closes.
  const nextOne = nextOneAudioState(payload);
  const probeInMs = nextOne?.status === 'error' && nextOne.retryAfterAt
    ? Math.max(0, nextOne.retryAfterAt - Date.now()) : null;
  const wakeMs = probeInMs !== null && probeInMs < remaining
    ? Math.max(1000, probeInMs) : remaining;
  retryPayload = payload;
  clearRetryTimer();
  retryTimer = setTimeout(() => {
    retryTimer = null;
    const next = retryPayload;
    retryPayload = null;
    if (!enabled || !next) return;
    logEvent('PREFETCH', 'Circuito de pré-carga: retomando (sonda Next #1)', {
      detail: {
        code: getCircuitBreakerCode(),
        breakerRemainingMs: circuitBreakerRemainingMs(),
        probe: wakeMs < remaining,
      },
    });
    schedulePrefetch(next, { isRetry: true });
  }, wakeMs);
}

// Every heavy unit of this window goes through the gradual
// priority scheduler (one job at a time across prefetch, next
// lyrics, counterpart metadata, queue extension and cache
// maintenance, with a short rest between jobs). The old fixed
// 1.5s gap only spaced THIS window's extractions while the other
// subsystems still burst in parallel at track start, and the
// reverted quiet window released everything at once. Priorities:
// next audio first, then its lyrics, then further audios/lyrics,
// clip last. Next lyrics are queued with the window (not after
// every extraction, Davi 0.1.7Testing) but no longer start in
// parallel with the extraction.
function taskPriority(task) {
  if (Number.isFinite(task.priority)) return task.priority;
  if (task.mediaType === 'video') return PRIORITY.LOW + 6 + task.offset;
  return PRIORITY.HIGH + (task.offset - 1) * 10;
}

function lyricsPriority(offset) {
  return PRIORITY.HIGH + 5 + (offset - 1) * 10;
}

// Next lyrics are not extraction: the circuit breaker (a
// provider-blocked InnerTube answer) must not starve them,
// and a track whose audio is already ready still needs its
// lyrics. Schedule them for the whole ahead window, breaker
// or not; the scheduler dedupes repeats.
function scheduleWindowLyrics(ahead, isStale) {
  (ahead || []).forEach((track, index) => {
    if (!track) return;
    const offset = index + 1;
    scheduleBackgroundWork({
      label: `next-lyrics-${offset}`,
      priority: lyricsPriority(offset),
      key: `next-lyrics:${taskKey(track, 'audio')}`,
      dedupe: true,
      isStale,
      run: () => prefetchLyricsForTrack(track),
    }).catch(() => {});
  });
}

async function runWindow(session, tasks, payload) {
  if (!tasks.length || !enabled) return;
  const windowStale = () => session !== activeSession || !enabled || Boolean(pendingWindow);
  scheduleWindowLyrics(
    (payload?.queue || []).slice(
      payload.currentIndex + 1,
      payload.currentIndex + 1 + MAX_AHEAD_TRACKS),
    windowStale);
  // Breaker open: the Next #1 audio probe must be REACHABLE.
  // In video mode the plan orders clips first and the probe
  // audio last, so the breaker check returned on the first
  // clip task and the probe never ran. Probe first; success
  // closes the breaker and the rest of the window proceeds,
  // failure re-trips and the next task schedules the wake.
  if (circuitBreakerRemainingMs() > 0) {
    const probeAt = tasks.findIndex(
      (task) => task.mediaType === 'audio' && task.offset === 1);
    if (probeAt > 0) {
      const [probe] = tasks.splice(probeAt, 1);
      tasks.unshift(probe);
    }
  }
  let cancelled = false;
  let hadError = false;
  let earliestRetryAt = null;

  for (let index = 0; index < tasks.length; index += 1) {
    const task = tasks[index];
    if (session !== activeSession || !enabled || pendingWindow) return;
    // An error in one song must not prevent trying the other two.
    if (totalCachedBytes() >= MAX_CACHE_BYTES) break;

    if (circuitBreakerRemainingMs() > 0
      && !(task.mediaType === 'audio' && task.offset === 1)) {
      // Breaker tripped (by this window or an earlier one): stop
      // extracting and wake for the Next #1 probe / breaker
      // close, without consuming a retry attempt for the wait.
      // The Next #1 audio task itself is the probe and runs:
      // buildWindowTasks only queued it when it was never tried
      // or its own backoff already expired.
      scheduleBreakerRetry(payload);
      return;
    }
    // eslint-disable-next-line no-await-in-loop
    const outcome = await scheduleBackgroundWork({
      label: `prefetch-${task.mediaType}-${task.offset}`,
      priority: taskPriority(task),
      isStale: windowStale,
      staleValue: { status: 'cancelled' },
      run: () => prepareTask(
        task.track,
        task.mediaType,
        `FILA#${task.offset}`,
        `Next #${task.offset}`,
        session,
        task.quality || null
      ),
    });

    if (session !== activeSession || !enabled || pendingWindow) return;
    if (outcome?.status === 'error' || outcome?.status === 'backoff') {
      hadError = true;
      if (outcome.retryAfterAt) {
        earliestRetryAt = earliestRetryAt === null
          ? outcome.retryAfterAt
          : Math.min(earliestRetryAt, outcome.retryAfterAt);
      }
    }
    if (outcome?.status === 'cancelled') {
      cancelled = true;
      break;
    }
    // Blocked/auth refusal: cool down before extracting the next
    // track, instead of walking straight into the same antibot
    // answer for every following Next track.
    if (outcome?.status === 'error' && BLOCKED_CODES.has(outcome.code)
        && index < tasks.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, BLOCKED_COOLDOWN_MS));
      if (session !== activeSession || !enabled || pendingWindow) return;
    }
  }

  if (cancelled) {
    // The native module was taken by another operation (search/track change).
    // Reschedule instead of giving up: that is what ensures the NEXT song
    // is ready before the current one ends.
    scheduleRetry(payload);
  } else if (hadError || consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
    // Retry when the earliest failed task leaves its backoff, not on
    // a fixed 12s hammer that re-extracts blocked tracks.
    const backoffDelay = earliestRetryAt
      ? Math.max(0, earliestRetryAt - Date.now()) : 0;
    scheduleRetry(payload, Math.min(
      MAX_BACKOFF_MS, Math.max(RETRY_DELAY_MS * 3, backoffDelay)),
    circuitBreakerRemainingMs() <= 0);
  }

}

function buildWindowTasks(ahead, current, mode = 'audio') {
  const tasks = [];
  const seen = new Set(current
    ? [taskKey(current, 'audio'), taskKey(current, 'video')]
    : []);
  // Prefetch only the mode the advance will present (item 76):
  // video intent prepares the next clips first plus ONE audio
  // fallback; audio intent prepares the next audios plus one
  // clip for an instant flip. Preparing both versions of all
  // three burned antibot/bridge on media never presented.
  const plan = [];
  // Clip session breaker open: following tracks settle in
  // audio, so zero clip extraction in the window (not even the
  // one flip-reserve clip of audio mode).
  const breakerOpen = clipBreakerOpen();
  if (mode === 'video' && !breakerOpen) {
    ahead.forEach((track, index) => {
      if (track) plan.push({ track, mediaType: 'video', offset: index + 1 });
    });
    if (ahead[0]) plan.push({ track: ahead[0], mediaType: 'audio', offset: 1 });
  } else {
    ahead.forEach((track, index) => {
      if (track) plan.push({ track, mediaType: 'audio', offset: index + 1 });
    });
    if (ahead[0] && !breakerOpen) plan.push({ track: ahead[0], mediaType: 'video', offset: 1 });
  }
  for (const planned of plan) {
    const { track, mediaType, offset } = planned;
    const key = taskKey(track, mediaType);
    let state = states.get(key);
    if ((state?.status === 'ready' || state?.status === 'unavailable')
        && !stateMatchesTrack(state, track)) {
      states.delete(key);
      state = null;
    }
    if (seen.has(key) || state?.status === 'downloading'
      || state?.status === 'unavailable'
      // Error backoff: a blocked/failed task is not re-extracted
      // until its retryAfterAt, however often the window is
      // rescheduled by queue/playback effects.
      || (state?.status === 'error' && state.retryAfterAt > Date.now())
      || (state?.status === 'ready' && !isStreamExpired(state))) continue;
    seen.add(key);
    tasks.push({
      track,
      mediaType,
      offset,
      // Windows clip prefetch stays 720p muxed-ready as a
      // reserve only: playback extracts 1080p first (Davi) and
      // reuses prefetch directly only at the target quality.
      quality: mediaType === 'video'
        && (mode !== 'video' || Platform.OS === 'windows')
        ? '720p' : null,
      priority: mediaType === mode
        ? PRIORITY.HIGH + (offset - 1) * 10
        : PRIORITY.LOW + 6 + offset,
    });
  }
  return tasks;
}

export function schedulePrefetch({ queue = [], currentIndex = 0, mediaType = 'audio' } = {}, options = {}) {
  if (!enabled || !Array.isArray(queue) || !queue.length) return;

  const ahead = queue.slice(currentIndex + 1, currentIndex + 1 + MAX_AHEAD_TRACKS);
  const current = queue[currentIndex];
  const key = JSON.stringify([
    mediaType,
    current ? taskKey(current, 'audio') : null,
    ...ahead.flatMap(track => (track
      ? [taskKey(track, 'audio'), taskKey(track, 'video')]
      : [null])),
  ]);
  const payload = { queue, currentIndex, mediaType, key };
  if (windowPromise) {
    pendingWindow = key === activeWindowKey ? null : payload;
    return;
  }
  if (retryTimer && retryPayload?.key === key && !options.isRetry) return;

  if (circuitBreakerRemainingMs() > 0) {
    // Breaker open: everything waits EXCEPT a Next #1 audio
    // probe that is due (never tried, or its own backoff
    // expired). A ready/backing-off/unavailable Next #1 needs
    // no probe, so the window waits for the probe wake /
    // breaker close instead of extracting into the block.
    const nextOne = nextOneAudioState(payload);
    const probeDue = ahead.length > 0 && (!nextOne
      || nextOne.status === 'cancelled'
      || (nextOne.status === 'error'
        && !(nextOne.retryAfterAt > Date.now()))
      || (nextOne.status === 'ready' && isStreamExpired(nextOne)));
    if (!probeDue) {
      // Extraction waits, lyrics do not.
      const sessionAtSchedule = activeSession;
      scheduleWindowLyrics(ahead,
        () => sessionAtSchedule !== activeSession || !enabled);
      scheduleBreakerRetry(payload);
      return;
    }
  }

  if (!options.isRetry) {
    // A NEW window is a clean attempt; rescheduling the SAME
    // window keeps its retryAttempts so the cap stays reachable.
    consecutiveErrors = 0;
    if (key !== lastScheduleKey) retryAttempts = 0;
    lastScheduleKey = key;
    retryPayload = null;
    clearRetryTimer();
  }



  const session = ++activeSession;
  pruneStaleStates(queue, currentIndex);
  const tasks = buildWindowTasks(ahead, current, mediaType);

  if (!tasks.length) {
    // Everything ahead is ready/unavailable or waiting out an error
    // backoff: wake up when the earliest backoff expires instead of
    // dropping the retry (explicit scheduling cleared the old timer).
    let earliestRetryAt = null;
    for (const track of ahead) {
      if (!track) continue;
      for (const type of ['audio', 'video']) {
        const state = states.get(taskKey(track, type));
        if (state?.status === 'error' && state.retryAfterAt > Date.now()) {
          earliestRetryAt = earliestRetryAt === null
            ? state.retryAfterAt
            : Math.min(earliestRetryAt, state.retryAfterAt);
        }
      }
    }
    if (earliestRetryAt) {
      scheduleRetry(payload, Math.min(
        MAX_BACKOFF_MS, Math.max(1000, earliestRetryAt - Date.now())),
      circuitBreakerRemainingMs() <= 0);
    }
    return;
  }
  activeWindowKey = key;
  logEvent('PREFETCH', `Janela de pré-carga: ${tasks.length} mídia(s)`, {
    detail: { currentIndex, mediaType },
  });
  windowPromise = runWindow(session, tasks, payload)
    .catch(error => logEvent('PREFETCH', 'Janela falhou', { level: 'error', detail: { error: error.message } }))
    .finally(() => {
      windowPromise = null;
      activeWindowKey = null;
      const next = pendingWindow;
      pendingWindow = null;
      if (next && enabled) schedulePrefetch(next);
    });
}

export function cancelPrefetch() {
  pendingWindow = null;
  activeWindowKey = null;
  activeSession += 1;
  clearRetryTimer();
  retryPayload = null;
  retryAttempts = 0;
  let changed = false;
  states.forEach(state => {
    if (state.status === 'downloading') { state.status = 'cancelled'; state.error = null; changed = true; }
  });
  if (changed) notify();
}

export function clearPrefetchState(track, mediaType = 'audio') {
  const key = taskKey(track, mediaType);
  const state = states.get(key);
  if (state && (state.status === 'ready' || state.status === 'error'
      || state.status === 'unavailable')) {
    removeState(key);
    return true;
  }
  return false;
}

export function clearAllPrefetchStates() {
  resetCircuitBreaker();
  lastScheduleKey = null;
  pendingWindow = null;
  activeWindowKey = null;
  activeSession += 1;
  clearRetryTimer();
  retryPayload = null;
  retryAttempts = 0;
  states.clear();
  notify();
}

onMusicPreferencesChange(event => {
  if (event.sourceChanged) { cancelPrefetch(); states.clear(); notify(); }
});

export default {
  schedulePrefetch,
  cancelPrefetch,
  getPrefetchStates,
  getPrefetchState,
  isPrefetched,
  getPrefetchedStream,
  waitForPrefetchedStream,
  onPrefetchChange,
  clearPrefetchState,
  clearAllPrefetchStates,
  setPrefetchEnabled,
};
