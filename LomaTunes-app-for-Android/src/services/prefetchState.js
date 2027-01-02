/**
 * Prefetch state store (states, listeners, in-flight joins and the
 * read side of the prefetched-stream cache), split out of
 * prefetchService.js unchanged. prefetchService keeps scheduling
 * and extraction and re-exports the public names below.
 */
import { getVideoId, cleanArtistName, isContaminatedArtistName } from './artistService';
import { getPreferenceScope } from './musicPreferencesService';

// Safety margin before the provider's signed URL expires.
export const MAX_AHEAD_TRACKS = 3;
const URL_SAFETY_MS = 60 * 1000;
// Maximum acceptable age of a prefetched URL (even without `expire` in the URL).
const PREFETCHED_URL_MAX_AGE_MS = 20 * 60 * 1000;

const listeners = new Set();
export const states = new Map();
// In-flight extractions by task key, so advancing onto a track whose
// URL is still being prefetched JOINS that extraction instead of
// cancelling it and re-extracting from zero (the ~5s "Preparando URL
// do audio" gap on natural advance, Davi 0.1.7Testing).
export const inFlightTasks = new Map();

/**
 * Identity proof for the Next #N log detail: same FNV-1a hash as
 * recommendationService.queueIdsHash([track]) (videoId extraction
 * mirrored from its validVideoId), so a prefetched track can be
 * matched against the queue/grid hashes without logging the id or
 * title. Duplicated here instead of imported so prefetch does not
 * pull recommendationService (and its dependencies) into
 * every prefetch consumer; keep the two in sync.
 */
export function trackIdHash(track) {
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

export function taskKey(track, mediaType) {
  const videoId = getVideoId(track);
  const idPart = videoId || track?.id || track?.uri || track?.title || 'unknown';
  return `${getPreferenceScope()}:${mediaType}:${idPart}`;
}

export function pruneStaleStates(queue, currentIndex) {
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

export function notify() {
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
export function stateMatchesTrack(state, track) {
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

export function identityPatch(track, resolvedSource = null) {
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
    quality: state.quality || null,
    duration: Number(state.duration || 0) || 0,
    width: Number(state.width || 0) || 0,
    height: Number(state.height || 0) || 0,
    resolvedKind: state.resolvedSource?.kind || null,
    // Extraction evidence for the Crossfade audit prepare line.
    latencyMs: state.latencyMs ?? null,
    fromCache: state.fromCache === true,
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
export function isStreamExpired(state) {
  if (!state || !state.streamUrl) return true;
  if (state.expiresAt && Date.now() + URL_SAFETY_MS >= state.expiresAt) return true;
  if (state.obtainedAt && Date.now() - state.obtainedAt > PREFETCHED_URL_MAX_AGE_MS) return true;
  return false;
}

export function setState(key, patch) {
  const previous = states.get(key) || {};
  states.set(key, { ...previous, ...patch });
  notify();
}

export function removeState(key) {
  states.delete(key);
  notify();
}

export function totalCachedBytes() {
  let total = 0;
  states.forEach((state) => {
    if (state.status === 'ready' && state.fileSize) total += Number(state.fileSize) || 0;
  });
  return total;
}

