/**
 * SearchService - LomaTunes Mobile
 *
 * Default rule: music search always searches YouTube Music
 * (WEB_REMIX, official Songs filter, proven ATV items only) --
 * never regular YouTube or TVHTML5/OAuth. Only the user-facing
 * Músicas search opts in (personalized) to authenticating that same
 * request with the active profile's web session, so its ranking is
 * the account's; without a session it is the anonymous search, and
 * a failed/expired session falls back to anonymous labelled as
 * such. Internal matching searches stay anonymous. Clip (video)
 * search always searches regular YouTube, unchanged.
 */

import * as YtDlpBridge from '../native/YtDlpBridge';
import { pickLargestArtworkUrl } from '../utils/artworkUrl';
import { onYouTubeAccountChange, getYouTubeAccountStatus } from './youtubeAccountService';
import { getActiveProfileId, onProfileChange } from './profileService';
import { cleanArtistName, cleanTrackArtistFields } from './artistService';
import {
  startOperation,
  logEvent,
  monotonicNowMs,
  elapsedSince,
} from './diagnosticsService';

const SERVER_URL = process.env.EXPO_PUBLIC_API_URL || 'https://lavalink-do-bot-discord-crbo.onrender.com';
const REQUEST_TIMEOUT_MS = 25000;
const cache = new Map();
const pendingSearches = new Map();
const searchVersions = new Map();
const CACHE_TTL = 10 * 60 * 1000;
// v4: artist/channel fields are cleaned of shelf category prefixes
// ("M\u00fasica \u2022 Artist") on every surface, so results cached by older
// builds with a contaminated artist must never be served again.
// (v3 added the local profile + auth scope to the key.) The versioned
// key never reads older entries; user data is untouched.
export const SEARCH_CACHE_VERSION = 'v4';
// Bumped on every clear (account/profile change): a search that
// started before the clear must not write its results afterwards,
// even if a same-key search since reused its version number.
let cacheGeneration = 0;
const useLocalInnerTube = YtDlpBridge.isAvailable();

function makeError(code, message, cause = null) {
  const error = new Error(message);
  error.code = code;
  error.cause = cause;
  return error;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const body = await response.text();
    return { ok: response.ok, status: response.status, text: async () => body };
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw makeError('TIMEOUT', `A busca excedeu ${Math.round(timeoutMs / 1000)} segundos.`);
    }
    throw makeError('NETWORK_ERROR', error?.message || 'Não foi possível conectar ao serviço de busca.', error);
  } finally {
    clearTimeout(timeout);
  }
}

async function readJsonResponse(response, operation) {
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch (error) {
    throw makeError('INVALID_JSON_RESPONSE', `${operation}: resposta JSON inválida.`, error);
  }

  if (!response.ok) {
    const detail = data.error || data.message || `status HTTP ${response.status}`;
    throw makeError('REMOTE_HTTP_ERROR', `${operation}: HTTP ${response.status} (${detail})`, {
      status: response.status,
      body: text.slice(0, 500),
    });
  }
  return data;
}

function formatDuration(duration) {
  if (typeof duration === 'string' && !/^\d+(?:\.\d+)?$/.test(duration)) return duration;
  if (!Number.isFinite(Number(duration)) || Number(duration) <= 0) return '00:00';
  const totalSeconds = Math.floor(Number(duration));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return hours > 0
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

function textValue(value) {
  if (Array.isArray(value)) return value.map(textValue).filter(Boolean).join(' feat. ');
  return typeof value === 'string' ? value : value?.name || value?.title || value?.text || '';
}

// The category-strip lives in artistService (single source of truth
// for every surface); re-exported here for existing importers.
export { cleanArtistName };

function normalizeTrack(track) {
  if (!track || typeof track !== 'object') return null;
  // Lavalink wraps playable metadata in info; encoded stays opaque.
  if (track.info && typeof track.info === 'object') {
    track = { ...track, ...track.info, duration: track.info.length != null ? Number(track.info.length) / 1000 : track.info.duration };
  }

  const videoId = track.video_id || track.videoId || track.identifier || (
    typeof track.id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(track.id) ? track.id : null
  );
  const uri = [track.uri, track.webpage_url, track.webpageUrl, track.url]
    .find(isHttpUrl) || (
      videoId ? `https://www.youtube.com/watch?v=${videoId}` : null
    );

  // Do not turn a Lavalink `encoded` into a URL: it may be an opaque
  // identifier, not a video ID. Without a navigable URL the result is not playable.
  if (!uri) return null;

  const id = String(track.id || videoId || track.encoded || uri);
  const artists = Array.isArray(track.artists)
    ? track.artists.map(textValue).map(cleanArtistName).filter(Boolean) : [];
  const channel = cleanArtistName(textValue(track.channel))
    || cleanArtistName(textValue(track.channelTitle))
    || cleanArtistName(textValue(track.uploader))
    || cleanArtistName(textValue(track.author));
  return {
    ...track,
    id,
    videoId,
    channel,
    channelTitle: cleanArtistName(textValue(track.channelTitle)) || channel,
    uploader: cleanArtistName(textValue(track.uploader)) || channel,
    author: cleanArtistName(textValue(track.author)) || channel,
    channel_is_verified: track.channel_is_verified === true || track.channelIsVerified === true || track.author?.isVerified === true,
    title: textValue(track.title) || track.track || 'Sem título',
    artist: cleanArtistName(textValue(track.artist)) || artists.join(' feat. ')
      || channel || 'Desconhecido',
    artists,
    album: textValue(track.album),
    duration: formatDuration(track.duration_seconds || track.duration),
    uri,
    artworkUrl: pickLargestArtworkUrl(track),
    sourceName: track.sourceName || 'youtube',
    isMusicTrack: track.isMusicTrack || false,
  };
}

function normalizeTracks(data, maxResults, type) {
  const rawTracks = Array.isArray(data)
    ? data
    : data?.tracks || data?.results || data?.items || data?.data?.tracks || data?.data;
  if (!Array.isArray(rawTracks)) throw makeError('INVALID_SEARCH_RESPONSE', 'Resposta de busca sem lista de resultados.');
  const tracks = rawTracks
    .map(normalizeTrack)
    .filter(Boolean);
  if (type === 'video') return tracks.slice(0, maxResults);

  const songs = new Map();
  for (const track of tracks) {
    // Only a proven ATV (audio track) is a song: OMV/UGC/
    // OFFICIAL_SOURCE/generic or untyped items are rejected even
    // when a stamped resultType claims "song". The type kept is the
    // item's real musicVideoType, so seed/flip logic sees ATV.
    const videoType = track.musicVideoType || track.videoType || track.video_type;
    const resultType = track.resultType || track.result_type;
    if (videoType !== 'MUSIC_VIDEO_TYPE_ATV' || (resultType && resultType !== 'song')
      || !/^[A-Za-z0-9_-]{11}$/.test(track.videoId || '') || songs.has(track.videoId)) continue;
    songs.set(track.videoId, {
      ...track,
      id: track.videoId,
      uri: `https://www.youtube.com/watch?v=${track.videoId}`,
      resultType: 'song',
      videoType,
      musicVideoType: videoType,
      sourceName: 'youtube_music',
      isMusicTrack: true,
    });
    if (songs.size >= maxResults) break;
  }
  return [...songs.values()];
}

export function isLocalInnerTubeAvailable() {
  return useLocalInnerTube;
}

export async function checkServerHealth() {
  try {
    const response = await fetchWithTimeout(`${SERVER_URL}/api/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    }, 10000);
    const data = await readJsonResponse(response, 'Saúde do servidor');
    return {
      online: true,
      status: data.status,
      innertubeServer: data.ytdlp_server || 'NÃO CONFIGURADO',
    };
  } catch (error) {
    console.error('[SearchService] Saúde do servidor:', error.code || 'ERROR', error.message);
    return { online: false, status: 'OFFLINE', innertubeServer: 'NÃO CONFIGURADO', error: error.message };
  }
}

const MUSIC_SEARCH_SOURCES = [
  'youtube-music', 'youtube-music-account',
  'youtube-music-anonymous-fallback',
];

async function searchLocal(query, maxResults, type = 'music', personalized = false) {
  const startedAt = monotonicNowMs();
  try {
    console.log(`[SearchService] Busca local (${type}):`, query);
    const result = await YtDlpBridge.search(query, maxResults, type, personalized);
    // Safe labels only (source/authProof/accountState): never a
    // cookie, token or secret. The fallback source makes a failed
    // or expired web session visible instead of masked.
    console.log(`[SEARCH] type=${type} ms=${elapsedSince(startedAt)} success=${result?.success === true} source=${result?.accountSearch?.source || ''} authProof=${result?.accountSearch?.authProof || ''} accountState=${result?.accountSearch?.accountState || ''}`);
    if (!result?.success) {
      return {
        success: false,
        code: result?.code || 'LOCAL_SEARCH_ERROR',
        error: result?.error || 'O InnerTube local não retornou resultados.',
      };
    }

    const tracks = normalizeTracks(result.tracks || result.results || [], maxResults, type);
    // Music search is always YouTube Music; its source says whether
    // the account ranking ran (youtube-music-account), plain
    // anonymous, or the labelled anonymous fallback after a failed
    // session -- never the TV/OAuth account search. Clips keep
    // reporting the regular-YouTube account search when it ran.
    const musicSource = MUSIC_SEARCH_SOURCES.includes(result.accountSearch?.source)
      ? result.accountSearch.source : 'youtube-music';
    return {
      success: true,
      tracks,
      count: tracks.length,
      query,
      source: type === 'music' ? musicSource
        : result.accountSearch?.account ? 'youtube-account' : 'youtube-innertube',
      accountSearch: result.accountSearch || null,
    };
  } catch (error) {
    console.error('[SearchService] Busca local falhou:', error.code || 'ERROR', error.message);
    return { success: false, code: error.code || 'LOCAL_SEARCH_ERROR', error: error.message };
  }
}

async function searchRemote(query, type = 'music', operation, timeoutMs = REQUEST_TIMEOUT_MS) {
  try {
    operation?.info('Busca remota iniciada', { query, type, source: SERVER_URL });
    const response = await fetchWithTimeout(
      `${SERVER_URL}/api/search?q=${encodeURIComponent(query)}&type=${type}`,
      { method: 'GET', headers: { Accept: 'application/json' } }, timeoutMs
    );
    operation?.info('Resposta remota recebida', { status: response.status });
    const data = await readJsonResponse(response, 'Busca remota');
    if (data?.success === false || data?.error) throw makeError(data.code || 'REMOTE_SEARCH_ERROR', data.error || 'Busca recusada pelo servidor.');
    const tracks = normalizeTracks(data, 50, type);
    return {
      success: true,
      tracks,
      count: tracks.length,
      query,
      source: data.source || 'remote-server',
    };
  } catch (error) {
    console.error('[SearchService] Busca remota falhou:', error.code || 'ERROR');
    return { success: false, code: error.code || 'REMOTE_SEARCH_ERROR', error: error.message };
  }
}

export async function searchTracks(query, options = {}) {
  const {
    maxResults = 15,
    useCache = true,
    forceLocal = false,
    type = 'music', // 'music' (YouTube Music) or 'video' (regular YouTube)
  } = options;

  const trimmedQuery = typeof query === 'string' ? query.trim() : '';
  if (!trimmedQuery) {
    return { success: false, tracks: [], count: 0, query: '', error: 'Digite o nome de uma música.' };
  }

  const safeMaxResults = Math.max(1, Math.min(Number(maxResults) || 15, 50));
  const engine = forceLocal || options.engine === 'local' || (type === 'music' && useLocalInnerTube) ? 'local' : 'remote';
  // Only the user-facing Músicas search opts in to the web session;
  // it can only authenticate on the local engine (the remote server
  // never sees the session and stays anonymous).
  const personalized = options.personalized === true && type === 'music' && engine === 'local';
  // Expected auth scope for the cache key: a stored web session
  // (connected, or expired-but-present like Home/queue attempt)
  // means the account ranking is expected. The write below re-keys
  // by what actually ran, so a labelled anonymous fallback is never
  // stored -- or later served -- as the account's results.
  let expectedScope = 'anonymous';
  if (personalized) {
    const status = await getYouTubeAccountStatus().catch(() => null);
    if (status?.web?.signedIn === true || status?.web?.state === 'expired') {
      expectedScope = 'web-account';
    }
  }
  const profileId = getActiveProfileId();
  // Canonical identity: query text only (case/whitespace folded),
  // never maxResults/timeout/refresh. Those used to split one
  // identical search into several concurrent Python calls (user
  // search 20 vs recommendation 12/25 vs box 10); a larger
  // in-flight/cached page now serves every smaller caller by
  // slicing, and a smaller page only re-searches when it was
  // not exhaustive.
  const canonicalQuery = trimmedQuery.replace(/\s+/g, ' ').toLowerCase();
  const keyFor = (scope) => `search:${SEARCH_CACHE_VERSION}:${profileId}:${scope}:${engine}:${type}:${canonicalQuery}`;
  const cacheKey = keyFor(expectedScope);
  const operation = startOperation(options.refresh ? 'REFRESH' : 'SEARCH', 'Busca iniciada', {
    operationId: options.operationId,
    detail: { engine, type, query: trimmedQuery, maxResults: safeMaxResults, personalized, expectedScope },
  });
  const present = (result, fromCache) => {
    const tracks = result.tracks.slice(0, safeMaxResults);
    return { ...result, query: trimmedQuery, count: tracks.length, tracks: tracks.map(track => ({ ...track })),
      fromCache, operationId: operation.id };
  };
  const cached = cache.get(cacheKey);
  const cachedFresh = cached && Date.now() - cached.timestamp < CACHE_TTL;
  const cachedServes = cachedFresh
    && ((cached.maxResults || 0) >= safeMaxResults
      || (cached.data?.count || 0) < (cached.maxResults || 0));
  logEvent('CACHE', useCache && cachedServes ? 'Consulta encontrada' : useCache ? 'Consulta ausente ou expirada' : 'Cache ignorado', {
    detail: { operationId: operation.id, reason: useCache ? 'search' : options.refresh ? 'refresh' : 'explicit-bypass', cachedMaxResults: cached?.maxResults || null },
  });
  if (useCache && cachedServes) {
    const result = present(cached.data, true);
    operation.success('Resultados do cache enviados à interface', { count: result.count });
    return result;
  }
  if (cached && !cachedFresh) cache.delete(cacheKey);
  const pendingKey = `${cacheKey}:${personalized ? 'personalized' : 'plain'}`;
  let pending = pendingSearches.get(pendingKey) || null;
  if (pending && pending.maxResults < safeMaxResults) {
    // A smaller identical search is already running: wait for it
    // instead of firing a concurrent duplicate, then re-enter --
    // its page serves this caller if exhaustive, otherwise the
    // larger search starts once, sequentially.
    operation.info('Busca idêntica menor em andamento; aguardando para ampliar', {
      maxResults: safeMaxResults, pendingMaxResults: pending.maxResults,
    });
    await pending.request.catch(() => null);
    return searchTracks(query, {...options, operationId: operation.id});
  }
  const joinedInFlight = Boolean(pending);
  operation.info(joinedInFlight
    ? 'Busca idêntica em andamento; reutilizando a mesma chamada'
    : type === 'music' ? 'Buscando no catálogo de músicas' : 'Buscando no YouTube normal');
  if (!pending) {
    const version = (searchVersions.get(cacheKey) || 0) + 1;
    searchVersions.set(cacheKey, version);
    const request = engine === 'local'
      ? useLocalInnerTube ? searchLocal(trimmedQuery, safeMaxResults, type, personalized) : Promise.resolve({ success: false, code: 'LOCAL_UNAVAILABLE', error: 'Busca local indisponível.' })
      : searchRemote(trimmedQuery, type, operation, options.timeoutMs);
    pending = { request, version, generation: cacheGeneration, maxResults: safeMaxResults };
    pendingSearches.set(pendingKey, pending);
  }
  const { version, generation } = pending;
  let attempt;
  try { attempt = await pending.request; } finally {
    if (pendingSearches.get(pendingKey) === pending) pendingSearches.delete(pendingKey);
  }
  if (!attempt.success) {
    operation.fail('Busca falhou', { code: attempt.code, error: attempt.error });
    return { ...attempt, tracks: [], count: 0, operationId: operation.id };
  }
  operation.info('Resposta recebida e normalizada', {
    count: attempt.count, source: attempt.source,
    authProof: attempt.accountSearch?.authProof || '',
    accountState: attempt.accountSearch?.accountState || '',
  });
  // Store under the scope that ACTUALLY ran: account results only
  // under web-account, anonymous/fallback only under anonymous --
  // whichever scope was expected when the search started. A clear
  // (connect/disconnect/profile switch) or a profile move since
  // the search started also blocks the write.
  const actualScope = attempt.source === 'youtube-music-account' ? 'web-account' : 'anonymous';
  const writeKey = keyFor(actualScope);
  const mayCache = generation === cacheGeneration
    && getActiveProfileId() === profileId
    && searchVersions.get(cacheKey) === version && attempt.count > 0;
  // Bypass affects reads only: refresh must replace the cached value too.
  if (mayCache) {
    const existing = cache.get(writeKey);
    const existingFresh = existing
      && Date.now() - existing.timestamp < CACHE_TTL;
    // A smaller page never evicts a larger fresh one.
    if (!existingFresh || safeMaxResults >= (existing.maxResults || 0)) {
      cache.set(writeKey, {
        data: attempt, timestamp: Date.now(), maxResults: safeMaxResults,
      });
      if (cache.size > 200) cache.delete(cache.keys().next().value);
    }
  }
  const result = present(attempt, false);
  logEvent('CACHE', attempt.count === 0 ? 'Resposta vazia não armazenada' : mayCache ? 'Cache atualizado' : 'Gravação de cache antiga ignorada', { detail: { operationId: operation.id, count: attempt.count, expectedScope, actualScope, source: attempt.source } });
  operation.success('Resultados enviados à interface', { count: result.count, source: attempt.source, performanceStage: engine === 'remote' ? 'remoteSearch' : null });
  return result;
}

export async function getVideoInfo(url, options = {}) {
  if (!isHttpUrl(url)) return { success: false, code: 'INVALID_URL', error: 'URL não fornecida ou inválida.' };

  if (useLocalInnerTube && !options.remoteOnly) {
    try {
      const result = await YtDlpBridge.extractInfo(url);
      if (result?.success) return { success: true, info: cleanTrackArtistFields(result.info || {}), source: 'youtube-innertube' };
      if (result?.code === 'CANCELLED') return result;
    } catch (error) {
      console.warn('[SearchService] Info local falhou:', error.message);
    }
  }

  try {
    const response = await fetchWithTimeout(`${SERVER_URL}/api/stream?url=${encodeURIComponent(url)}&type=info`, {}, options.timeoutMs);
    const data = await readJsonResponse(response, 'Informações do vídeo');
    const info = data.info || data;
    if (data.success === false || data.error || !info?.title) return { success: false, code: 'INVALID_VIDEO_INFO', error: 'O provedor não retornou metadados de vídeo válidos.' };
    return { success: true, info: cleanTrackArtistFields(info), source: 'remote-server' };
  } catch (error) {
    return { success: false, code: error.code || 'REMOTE_INFO_ERROR', error: error.message };
  }
}

export function clearSearchCache() {
  cacheGeneration += 1;
  cache.clear();
  searchVersions.clear();
  pendingSearches.clear();
}

// Results can differ by account state (personalized music ranking,
// clip account search) and by local profile: never serve one
// state's cached results in another. Connecting, disconnecting or
// switching profile invalidates everything, on top of the
// profile+scope cache keys.
onYouTubeAccountChange(() => clearSearchCache());
onProfileChange(() => clearSearchCache());

export function getCacheStats() {
  return { size: cache.size, keys: Array.from(cache.keys()) };
}

export default {
  isLocalInnerTubeAvailable,
  checkServerHealth,
  searchTracks,
  getVideoInfo,
  clearSearchCache,
  getCacheStats,
};
