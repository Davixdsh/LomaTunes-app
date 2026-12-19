import { onMusicPreferencesChange, getPreferenceScope } from './musicPreferencesService';
import { getUrlExpiryMs } from '../utils/streamMetadata';
/**
 * Prepare the audio AND music-video URLs for the next three queue
 * tracks, sequentially (one native extraction at a time, so prefetch
 * never competes with playback or the karaoke animation). Clicking
 * "ver videoclipe" on a track that was upcoming then starts from the
 * prefetched clip instead of searching/extracting only on click.
 */

import { getStreamUrl } from './mediaService';
import { getVideoId } from './artistService';
import { prefetchLyricsForTrack } from './lyricsService';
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

const listeners = new Set();
const states = new Map();
let activeSession = 0;
let windowPromise = null;
let activeWindowKey = null;
let pendingWindow = null;
let enabled = true;
let consecutiveErrors = 0;
let retryTimer = null;
let retryPayload = null;
let retryAttempts = 0;

/**
 * Identity proof for the Next #N log detail: same FNV-1a hash as
 * recommendationService.queueIdsHash([track]) (videoId extraction
 * mirrored from its validVideoId), so a prefetched track can be
 * matched against the queue/grid hashes without logging the id or
 * title. Duplicated here instead of imported so prefetch does not
 * pull recommendationService (and its Firebase dependencies) into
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

export function isPrefetched(track, mediaType = 'audio') {
  const state = getPrefetchState(track, mediaType);
  return state?.status === 'ready' && !isStreamExpired(state);
}

/**
 * Prefetched streaming URL that is still valid (or null). The player uses it
 * as a shortcut; the URL is still revalidated by the media service cache.
 */
export function getPrefetchedStream(track, mediaType = 'audio') {
  const state = getPrefetchState(track, mediaType);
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

async function prepareTask(track, mediaType, role, displayRole, session) {
  const originalKey = taskKey(track, mediaType);
  const existing = states.get(originalKey);

  if (existing?.status === 'ready' && !isStreamExpired(existing)) return 'ready';
  if (existing?.status === 'downloading') return 'downloading';

  const startedMono = monotonicNowMs();
  let effectiveUri = track?.uri || null;
  let resolvedSource = null;

  try {
    resolvedSource = mediaType === 'video'
      ? await resolveVideoSource(track, { allowLocalSearch: true })
      : await resolveAudioSource(track);
    if (resolvedSource?.uri) effectiveUri = resolvedSource.uri;
  } catch (error) {
    logEvent('PREFETCH', 'Falha ao identificar fonte', { level: 'error', detail: { error: error.message } });
    return 'error';
  }
  // The remote search may have finished after the user changed tracks.
  // Never start native extraction for an already-canceled window.
  if (session !== activeSession || !enabled || pendingWindow) return 'cancelled';
  if (!resolvedSource?.uri || resolvedSource.fallback) {
    if (mediaType === 'video') {
      // No official clip for this track: a settled answer, not an error.
      // Retrying it every window would burn searches for nothing; the
      // state is pruned when the track leaves the next-three window.
      setState(originalKey, { key: originalKey, type: mediaType, status: 'unavailable', title: track?.title || '', error: null });
      logEvent('PREFETCH', 'Clipe indisponível para a faixa (sem nova tentativa na janela)', { level: 'warn' });
      return 'unavailable';
    }
    setState(originalKey, { key: originalKey, type: mediaType, status: 'error', title: track?.title || '', error: 'Sem endereço para a faixa selecionada' });
    logEvent('PREFETCH', `${mediaType} ignorado: fonte oficial não confirmada`, { level: 'warn' });
    return 'error';
  }

  const quality = mediaType === 'video' ? '1440p' : AUDIO_QUALITY;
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
    const result = await getStreamUrl(effectiveUri, mediaType, { quality, trackMeta: track });

    if (session !== activeSession || !enabled) {
      operation.warn('URL descartada: janela de pré-carga cancelada');
      return 'cancelled';
    }

    if (!result?.success || !result.url) {
      if (result?.code === 'CANCELLED') {
        const latencyMs = elapsedSince(startedMono);
        setState(originalKey, { status: 'cancelled', error: null, latencyMs });
        operation.warn('Pré-carga cancelada por outra requisição (será reagendada)');
        return 'cancelled';
      }
      consecutiveErrors += 1;
      const latencyMs = elapsedSince(startedMono);
      setState(originalKey, {
        status: 'error',
        error: result?.error || 'Falha no prefetch.',
        latencyMs,
      });
      operation.fail(`Falha ao pré-carregar (${result?.code || 'UNKNOWN'})`, {
        code: result?.code || null,
      });
      return 'error';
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
    });
    operation.success('URL de streaming pronta', {
      latencyMs,
      fromCache: result.fromCache === true,
      fonte: resolvedSource?.kind || 'original',
    });
    return 'ready';
  } catch (error) {
    if (session !== activeSession || !enabled) {
      operation.warn('Resposta descartada: janela de pré-carga cancelada');
      return 'cancelled';
    }
    consecutiveErrors += 1;
    setState(originalKey, {
      status: 'error',
      error: error?.message || 'Exceção.',
      latencyMs: elapsedSince(startedMono),
    });
    operation.fail('Exceção ao pré-carregar', { erro: error?.message || 'exceção' });
    return 'error';
  }
}

async function runWindow(session, tasks, payload) {
  if (!tasks.length || !enabled) return;
  let cancelled = false;
  let hadError = false;

  for (const task of tasks) {
    if (session !== activeSession || !enabled || pendingWindow) return;
    // An error in one song must not prevent trying the other two.
    if (totalCachedBytes() >= MAX_CACHE_BYTES) break;

    const outcome = await prepareTask(
      task.track,
      task.mediaType,
      `FILA#${task.offset}`,
      `Next #${task.offset}`,
      session
    );

    if (session !== activeSession || !enabled || pendingWindow) return;
    if (outcome === 'error') hadError = true;
    if (outcome === 'cancelled') {
      cancelled = true;
      break;
    }
  }

  if (cancelled) {
    // The native module was taken by another operation (search/track change).
    // Reschedule instead of giving up: that is what ensures the NEXT song
    // is ready before the current one ends.
    scheduleRetry(payload);
  } else if (hadError || consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
    scheduleRetry(payload, RETRY_DELAY_MS * 3);
  }

  for (const { track } of tasks) {
    if (isPrefetched(track, 'audio')) prefetchLyricsForTrack(track).catch(() => {});
  }
}

function buildWindowTasks(ahead, current) {
  const tasks = [];
  const seen = new Set(current
    ? [taskKey(current, 'audio'), taskKey(current, 'video')]
    : []);
  for (let index = 0; index < ahead.length; index += 1) {
    const track = ahead[index];
    if (!track) continue;
    // Audio first, then the clip, per track: the imminent next song is
    // fully ready (both versions) before work starts on the one after.
    for (const mediaType of ['audio', 'video']) {
      const key = taskKey(track, mediaType);
      const state = states.get(key);
      if (seen.has(key) || state?.status === 'downloading'
        || state?.status === 'unavailable'
        || (state?.status === 'ready' && !isStreamExpired(state))) continue;
      seen.add(key);
      tasks.push({ track, mediaType, offset: index + 1 });
    }
  }
  return tasks;
}

export function schedulePrefetch({ queue = [], currentIndex = 0, mediaType = 'audio' } = {}, options = {}) {
  if (!enabled || !Array.isArray(queue) || !queue.length) return;

  const ahead = queue.slice(currentIndex + 1, currentIndex + 1 + MAX_AHEAD_TRACKS);
  const current = queue[currentIndex];
  const key = JSON.stringify([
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

  if (!options.isRetry) {
    // A new explicit scheduling is a clean attempt: never leave
    // prefetch disabled forever because of old errors.
    consecutiveErrors = 0;
    retryAttempts = 0;
    retryPayload = null;
    clearRetryTimer();
  }



  const session = ++activeSession;
  pruneStaleStates(queue, currentIndex);
  const tasks = buildWindowTasks(ahead, current);

  if (!tasks.length) return;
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
  if (state && (state.status === 'ready' || state.status === 'error')) {
    removeState(key);
    return true;
  }
  return false;
}

export function clearAllPrefetchStates() {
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
  onPrefetchChange,
  clearPrefetchState,
  clearAllPrefetchStates,
  setPrefetchEnabled,
};
