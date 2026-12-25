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
import { getVideoId, cleanArtistName, isContaminatedArtistName } from './artistService';
import { prefetchLyricsForTrack } from './lyricsService';
import { scheduleBackgroundWork, PRIORITY } from './backgroundWorkScheduler';
import { resolveAudioSource, resolveVideoSource } from './audioSourceService';
import {
  startOperation,
  logEvent,
  monotonicNowMs,
  elapsedSince,
} from './diagnosticsService';

const MAX_AHEAD_TRACKS = 3;
// Kept for compatibility: URL prefetch does not accumulate media bytes.
const MAX_CACHE_BYTES = 512 * 1024 * 1024;
const AUDIO_QUALITY = 'high';
// Safety margin before the provider's signed URL expires.
const URL_SAFETY_MS = 60 * 1000;
// Maximum acceptable age of a prefetched URL (even without `expire` in the URL).
const PREFETCHED_URL_MAX_AGE_MS = 20 * 60 * 1000;
// Rescheduling after cancellation/error (the native module was busy).
const RETRY_DELAY_MS = 4000;
const MAX_RETRY_ATTEMPTS = 3;
const MAX_CONSECUTIVE_ERRORS = 2;
// Per-task error backoff. An antibot/auth refusal (Next tracks
// answering INNERTUBE_PROVIDER_BLOCKED while the current track's own
// extraction succeeds) must not be re-extracted on every window
// scheduling and every 12s window retry: that burst is what keeps
// the block hot. The task waits, doubling per consecutive failure;
// when the track actually becomes current, playback extraction is a
// fresh top-level ladder and never waits on this backoff, so
// autoplay does not depend on prefetch recovering first.
const BLOCKED_BACKOFF_MS = 60 * 1000;
const ERROR_BACKOFF_MS = 20 * 1000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
// Pause before the NEXT task after a blocked/auth refusal, so one
// refused track does not instantly drag the following ones into the
// same antibot answer.
const BLOCKED_COOLDOWN_MS = 3000;
const BLOCKED_CODES = new Set(['INNERTUBE_PROVIDER_BLOCKED', 'INNERTUBE_AUTH_REQUIRED']);
// Global circuit breaker: one PROVIDER_BLOCKED/AUTH refusal stops
// ALL prefetch extraction for 5 minutes. Per-task backoff alone
// still walked the window extracting every following track into
// the same antibot answer (and kept it hot). Playback extraction
// is never gated by this -- only prefetch.
const CIRCUIT_BREAKER_MS = 5 * 60 * 1000;
let circuitBreakerUntil = 0;
let circuitBreakerCode = null;

function tripCircuitBreaker(code) {
  if (!BLOCKED_CODES.has(code)) return;
  circuitBreakerUntil = Date.now() + CIRCUIT_BREAKER_MS;
  circuitBreakerCode = code;
  logEvent('PREFETCH', 'Circuito de pré-carga aberto por bloqueio do provedor', {
    level: 'warn',
    detail: { code, retryInMs: CIRCUIT_BREAKER_MS },
  });
}

function circuitBreakerRemainingMs() {
  return Math.max(0, circuitBreakerUntil - Date.now());
}

function backoffFor(code, errorCount) {
  const base = BLOCKED_CODES.has(code) ? BLOCKED_BACKOFF_MS : ERROR_BACKOFF_MS;
  return Math.min(MAX_BACKOFF_MS, base * (2 ** Math.max(0, errorCount - 1)));
}

function errorPatch(previous, code, category) {
  const errorCount = (Number(previous?.errorCount) || 0) + 1;
  return {
    errorCode: code || 'UNKNOWN',
    errorCategory: category || null,
    errorCount,
    errorAt: Date.now(),
    retryAfterAt: Date.now() + backoffFor(code, errorCount),
  };
}

const listeners = new Set();
const states = new Map();
// In-flight extractions by task key, so advancing onto a track whose
// URL is still being prefetched JOINS that extraction instead of
// cancelling it and re-extracting from zero (the ~5s "Preparando URL
// do audio" gap on natural advance, Davi 0.1.7Testing).
const inFlightTasks = new Map();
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

/**
 * Identity proof for the Next #N log detail: same FNV-1a hash as
 * recommendationService.queueIdsHash([track]) (videoId extraction
 * mirrored from its validVideoId), so a prefetched track can be
 * matched against the queue/grid hashes without logging the id or
 * title. Duplicated here instead of imported so prefetch does not
 * pull recommendationService (and its dependencies) into
 * every prefetch consumer; keep the two in sync.
 */
function trackIdHash(track) {
  let videoId = '';
  for (const candidate of [track?.videoId, track?.id]) {
    if (typeof candidate === 'string' && /^[A-Za-z0-9_-]{11}$/.test(candidate)) {
      videoId = candidate;
      break;
    }
  }
  if (!videoId) {
    const match = String(track?.uri || '').match(/[?&]v=([A-Za-z0-9_-]{11})/);
    videoId = match ? match[1] : '';
  }
  let hash = 0x811c9dc5;
  for (let index = 0; index < videoId.length; index += 1) {
    hash ^= videoId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= 0x0a;
  hash = Math.imul(hash, 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function taskKey(track, mediaType) {
  const videoId = getVideoId(track);
  const idPart = videoId || track?.id || track?.uri || track?.title || 'unknown';
  return `${getPreferenceScope()}:${mediaType}:${idPart}`;
}

function pruneStaleStates(queue, currentIndex) {
  const allowed = new Set();
  const allowTrack = (track) => {
    if (!track) return;
    const videoId = getVideoId(track);
    const idPart = videoId || track?.id || track?.uri || null;
    if (!idPart) return;
    allowed.add(taskKey(track, 'audio'));
    allowed.add(taskKey(track, 'video'));
  };
  for (let index = Math.max(0, currentIndex - 2);
    index <= currentIndex + MAX_AHEAD_TRACKS && index < queue.length;
    index += 1) {
    allowTrack(queue[index]);
  }
  let changed = false;
  states.forEach((state, key) => {
    if (!state || state.status === 'downloading') return;
    if (allowed.has(key)) return;
    states.delete(key);
    changed = true;
  });
  if (changed) notify();
}

function notify() {
  const snapshot = getPrefetchStates();
  listeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch (_) {
      // A failing listener must not interrupt prefetch.
    }
  });
}

export function onPrefetchChange(callback) {
  if (typeof callback === 'function') listeners.add(callback);
  return () => listeners.delete(callback);
}

export function getPrefetchStates() {
  const result = {};
  states.forEach((state, key) => {
    result[key] = { ...state };
  });
  return result;
}

export function getPrefetchState(track, mediaType = 'audio') {
  return states.get(taskKey(track, mediaType)) || null;
}

// A ready/unavailable prefetch is only valid for the exact clean
// artist/title it was resolved under. A state resolved while the
// track carried a contaminated artist ("M\u00fasica \u2022 X") searched the
// wrong clip query, so it must be revalidated, never reused.
function stateMatchesTrack(state, track) {
  if (!state || !track) return false;
  if (state.sourceArtist == null || state.sourceTitle == null) return false;
  if (isContaminatedArtistName(state.sourceArtist)
      || isContaminatedArtistName(state.queryArtist)) return false;
  // Identity is the task key (profile + media type + videoId).
  // Title/artist text drifts after prefetch (category-prefix
  // cleanup, central identification); requiring exact text here
  // discarded a ready audio URL on advance and re-extracted it,
  // the small "Preparando URL do audio" gap Davi reported even
  // with the next tracks loaded. Contaminated-artist states (the
  // old wrong-clip-search guard) are still rejected above.
  return true;
}

function identityPatch(track, resolvedSource = null) {
  return {
    sourceArtist: cleanArtistName(track?.artist),
    sourceTitle: String(track?.title || ''),
    queryArtist: cleanArtistName(resolvedSource?.artist) || cleanArtistName(track?.artist),
    queryTitle: String(resolvedSource?.title || track?.title || ''),
  };
}

export function isPrefetched(track, mediaType = 'audio') {
  const state = getPrefetchState(track, mediaType);
  if (state?.status === 'ready' && !stateMatchesTrack(state, track)) {
    states.delete(taskKey(track, mediaType));
    return false;
  }
  return state?.status === 'ready' && !isStreamExpired(state);
}

/**
 * Prefetched streaming URL that is still valid (or null). The player uses it
 * as a shortcut; the URL is still revalidated by the media service cache.
 */
export function getPrefetchedStream(track, mediaType = 'audio') {
  const state = getPrefetchState(track, mediaType);
  if (state?.status === 'ready' && !stateMatchesTrack(state, track)) {
    states.delete(taskKey(track, mediaType));
    return null;
  }
  if (!state || state.status !== 'ready' || isStreamExpired(state)) return null;
  return {
    url: state.streamUrl,
    headers: state.headers || null,
    obtainedAt: state.obtainedAt || null,
    expiresAt: state.expiresAt || null,
    mediaUrl: state.uri || null,
    mediaType: state.type || mediaType,
    ext: state.ext || '',
    protocol: state.protocol || '',
    playback_ext: state.playback_ext || '',
    mimeType: state.mimeType || '',
    resolvedKind: state.resolvedSource?.kind || null,
    resolvedSource: state.resolvedSource || null,
    fallback: state.resolvedSource?.fallback === true,
  };
}



/**
 * If this track's URL extraction is already in flight as prefetch,
 * wait for it (bounded) and return the ready stream; otherwise null.
 * Playback uses this before starting its own extraction.
 */
export async function waitForPrefetchedStream(track, mediaType = 'audio', timeoutMs = 10000) {
  const ready = getPrefetchedStream(track, mediaType);
  if (ready) return ready;
  const pending = inFlightTasks.get(taskKey(track, mediaType));
  if (!pending) return null;
  let timer = null;
  try {
    await Promise.race([
      pending.catch(() => null),
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return getPrefetchedStream(track, mediaType);
}

/** Can a prefetched URL still be reused? (It is not permanent.) */
function isStreamExpired(state) {
  if (!state || !state.streamUrl) return true;
  if (state.expiresAt && Date.now() + URL_SAFETY_MS >= state.expiresAt) return true;
  if (state.obtainedAt && Date.now() - state.obtainedAt > PREFETCHED_URL_MAX_AGE_MS) return true;
  return false;
}

function setState(key, patch) {
  const previous = states.get(key) || {};
  states.set(key, { ...previous, ...patch });
  notify();
}

function removeState(key) {
  states.delete(key);
  notify();
}

function totalCachedBytes() {
  let total = 0;
  states.forEach((state) => {
    if (state.status === 'ready' && state.fileSize) total += Number(state.fileSize) || 0;
  });
  return total;
}

export function setPrefetchEnabled(value) {
  enabled = !!value;
  if (!enabled) cancelPrefetch();
}

function clearRetryTimer() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function scheduleRetry(payload, delay = RETRY_DELAY_MS) {
  if (!enabled || !payload || retryAttempts >= MAX_RETRY_ATTEMPTS) return;
  retryAttempts += 1;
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
  let effectiveUri = track?.uri || null;
  let resolvedSource = null;

  try {
    resolvedSource = mediaType === 'video'
      ? await resolveVideoSource(track)
      : await resolveAudioSource(track);
    if (resolvedSource?.uri) effectiveUri = resolvedSource.uri;
  } catch (error) {
    logEvent('PREFETCH', 'Falha ao identificar fonte', { level: 'error', detail: { error: error.message, code: error?.code || null } });
    tripCircuitBreaker(error?.code);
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
      logEvent('PREFETCH', 'Clipe sem counterpart oficial (sem busca, sem nova tentativa na janela)', { level: 'warn' });
      return { status: 'unavailable' };
    }
    setState(originalKey, {
      key: originalKey, type: mediaType, status: 'error', title: track?.title || '',
      error: 'Sem endereço para a faixa selecionada',
      ...errorPatch(existing, 'SOURCE_NOT_CONFIRMED', 'source'),
    });
    logEvent('PREFETCH', `${mediaType} ignorado: fonte oficial não confirmada`, { level: 'warn' });
    return { status: 'error', code: 'SOURCE_NOT_CONFIRMED' };
  }

  const quality = qualityOverride
    || (mediaType === 'video' ? '1440p' : AUDIO_QUALITY);
  const operation = startOperation(
    'PREFETCH',
    `Preparando ${mediaType} "${track?.title || ''}" (${displayRole})`,
    { detail: { fonte: resolvedSource?.kind || 'original', idHash: trackIdHash(track) } }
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
    const extraction = getStreamUrl(effectiveUri, mediaType, { quality, trackMeta: track, prefetch: true });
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
        operation.warn('Pré-carga pulada: clipe separado só é remuxado no flip');
        return { status: 'unavailable' };
      }
      if (result?.code === 'CANCELLED') {
        const latencyMs = elapsedSince(startedMono);
        setState(originalKey, { status: 'cancelled', error: null, latencyMs });
        operation.warn('Pré-carga cancelada por outra requisição (será reagendada)');
        return { status: 'cancelled' };
      }
      consecutiveErrors += 1;
      tripCircuitBreaker(result?.code);
      const latencyMs = elapsedSince(startedMono);
      const category = result?.category || result?.diagnostic?.category || null;
      const patch = errorPatch(existing, result?.code, category);
      setState(originalKey, {
        status: 'error',
        error: result?.error || 'Falha no prefetch.',
        latencyMs,
        ...patch,
      });
      operation.fail(`Falha ao pré-carregar (${result?.code || 'UNKNOWN'})`, {
        code: result?.code || null,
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
      fromCache: result.fromCache === true,
      latencyMs,
      errorCode: null,
      errorCategory: null,
      errorCount: 0,
      retryAfterAt: null,
    });
    operation.success(windowMovedOn
      ? 'URL de streaming pronta (janela cancelada; URL guardada)'
      : 'URL de streaming pronta', {
      latencyMs,
      fromCache: result.fromCache === true,
      fonte: resolvedSource?.kind || 'original',
    });
    return { status: 'ready' };
  } catch (error) {
    if (inFlightTasks.get(originalKey)) inFlightTasks.delete(originalKey);
    consecutiveErrors += 1;
    tripCircuitBreaker(error?.code);
    const patch = errorPatch(existing, error?.code, error?.category);
    setState(originalKey, {
      status: 'error',
      error: error?.message || 'Exceção.',
      latencyMs: elapsedSince(startedMono),
      ...patch,
    });
    operation.fail('Exceção ao pré-carregar', {
      erro: error?.message || 'exceção',
      code: error?.code || null,
      category: error?.category || null,
      retryInMs: Math.max(0, patch.retryAfterAt - Date.now()),
    });
    return { status: 'error', code: error?.code || null, retryAfterAt: patch.retryAfterAt };
  }
}

function scheduleBreakerRetry(payload) {
  if (!enabled || !payload) return;
  const remaining = circuitBreakerRemainingMs();
  if (remaining <= 0) return;
  retryPayload = payload;
  clearRetryTimer();
  retryTimer = setTimeout(() => {
    retryTimer = null;
    const next = retryPayload;
    retryPayload = null;
    if (!enabled || !next) return;
    logEvent('PREFETCH', 'Circuito de pré-carga fechado; retomando', {
      detail: { code: circuitBreakerCode },
    });
    schedulePrefetch(next, { isRetry: true });
  }, remaining);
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
  if (task.mediaType === 'video') return PRIORITY.LOW + 6 + task.offset;
  return PRIORITY.HIGH + (task.offset - 1) * 10;
}

function lyricsPriority(offset) {
  return PRIORITY.HIGH + 5 + (offset - 1) * 10;
}

async function runWindow(session, tasks, payload) {
  if (!tasks.length || !enabled) return;
  const windowStale = () => session !== activeSession || !enabled || Boolean(pendingWindow);
  for (const task of tasks) {
    if (task.mediaType !== 'audio') continue;
    scheduleBackgroundWork({
      label: `next-lyrics-${task.offset}`,
      priority: lyricsPriority(task.offset),
      key: `next-lyrics:${taskKey(task.track, 'audio')}`,
      dedupe: true,
      isStale: windowStale,
      run: () => prefetchLyricsForTrack(task.track),
    }).catch(() => {});
  }
  let cancelled = false;
  let hadError = false;
  let earliestRetryAt = null;

  for (let index = 0; index < tasks.length; index += 1) {
    const task = tasks[index];
    if (session !== activeSession || !enabled || pendingWindow) return;
    // An error in one song must not prevent trying the other two.
    if (totalCachedBytes() >= MAX_CACHE_BYTES) break;

    if (circuitBreakerRemainingMs() > 0) {
      // Breaker tripped (by this window or an earlier one): stop
      // extracting and wake when it closes, without consuming a
      // retry attempt for the wait itself.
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
      MAX_BACKOFF_MS, Math.max(RETRY_DELAY_MS * 3, backoffDelay)));
  }

}

function buildWindowTasks(ahead, current, mode = 'audio') {
  const tasks = [];
  const seen = new Set(current
    ? [taskKey(current, 'audio'), taskKey(current, 'video')]
    : []);
  for (let index = 0; index < ahead.length; index += 1) {
    const track = ahead[index];
    if (!track) continue;
    // Audio for all three next tracks first, clip last: extracting
    // Next #1's clip between the audios delayed Next #2/#3 audio
    // (and a clip antibot refusal could trip the circuit breaker
    // before those audios were ready), so advancing re-extracted
    // audio that should have been prefetched.
    const mediaTypes = ['audio'];
    for (const mediaType of mediaTypes) {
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
        offset: index + 1,
        quality: null,
      });
    }
  }
  // Clip tasks after every audio task (audio mode: Next #1 only at
  // 720p; video mode: next three, 720p on Windows so prefetching
  // never triggers a local remux for a track that may not play).
  const videoCount = mode === 'video' ? ahead.length : Math.min(1, ahead.length);
  for (let index = 0; index < videoCount; index += 1) {
    const track = ahead[index];
    if (!track) continue;
    const key = taskKey(track, 'video');
    let state = states.get(key);
    if ((state?.status === 'ready' || state?.status === 'unavailable')
        && !stateMatchesTrack(state, track)) {
      states.delete(key);
      state = null;
    }
    if (seen.has(key) || state?.status === 'downloading'
      || state?.status === 'unavailable'
      || (state?.status === 'error' && state.retryAfterAt > Date.now())
      || (state?.status === 'ready' && !isStreamExpired(state))) continue;
    seen.add(key);
    tasks.push({
      track,
      mediaType: 'video',
      offset: index + 1,
      quality: mode !== 'video' || Platform.OS === 'windows' ? '720p' : null,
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

  if (!options.isRetry && circuitBreakerRemainingMs() > 0) {
    // Global breaker open: no extraction at all until it closes.
    scheduleBreakerRetry(payload);
    return;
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
        MAX_BACKOFF_MS, Math.max(1000, earliestRetryAt - Date.now())));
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
  circuitBreakerUntil = 0;
  circuitBreakerCode = null;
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
