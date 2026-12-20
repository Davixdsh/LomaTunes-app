/**
 * SearchService - LomaTunes Mobile
 *
 * Default rule: music search always searches YouTube Music
 * (WEB_REMIX, official Songs filter, proven ATV items only), signed
 * in or out -- never regular YouTube, TVHTML5/OAuth or the web
 * session. Clip (video) search always searches regular YouTube and
 * keeps its existing behaviour.
 */

import * as YtDlpBridge from '../native/YtDlpBridge';
import { pickLargestArtworkUrl } from '../utils/artworkUrl';
import { onYouTubeAccountChange } from './youtubeAccountService';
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
// v2: pre-fix music results could come from the account/TV search
// with stamped song types and contaminated artists. The versioned
// key never reads those entries; user data is untouched.
export const SEARCH_CACHE_VERSION = 'v2';
const useLocalYtDlp = YtDlpBridge.isAvailable();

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

// Category labels YouTube prefixes to the artist line ("Song • Artist",
// localized, bullet-separated) are shelf metadata, not the artist: a
// contaminated artist breaks lyrics and the audio/clip flip search.
const CATEGORY_PREFIX = /^(?:song|music|m\u00fasica|musica|canci\u00f3n|cancion|chanson|video|v\u00eddeo|clip|clipe)\s*\u2022\s*/i;
export function cleanArtistName(value) {
  let cleaned = String(value || '').trim();
  while (CATEGORY_PREFIX.test(cleaned)) cleaned = cleaned.replace(CATEGORY_PREFIX, '').trim();
  return cleaned;
}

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
  const channel = textValue(track.channel) || textValue(track.channelTitle) || textValue(track.uploader) || textValue(track.author);
  return {
    ...track,
    id,
    videoId,
    channel,
    channel_is_verified: track.channel_is_verified === true || track.channelIsVerified === true || track.author?.isVerified === true,
    title: textValue(track.title) || track.track || 'Sem título',
    artist: cleanArtistName(textValue(track.artist)) || artists.join(' feat. ')
      || cleanArtistName(textValue(track.author)) || channel || 'Desconhecido',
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

export function isLocalYtDlpAvailable() {
  return useLocalYtDlp;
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
      ytdlpServer: data.ytdlp_server || 'NÃO CONFIGURADO',
    };
  } catch (error) {
    console.error('[SearchService] Saúde do servidor:', error.code || 'ERROR', error.message);
    return { online: false, status: 'OFFLINE', ytdlpServer: 'NÃO CONFIGURADO', error: error.message };
  }
}

async function searchLocal(query, maxResults, type = 'music') {
  const startedAt = monotonicNowMs();
  try {
    console.log(`[SearchService] Busca local (${type}):`, query);
    const result = await YtDlpBridge.search(query, maxResults, type);
    console.log(`[SEARCH] type=${type} ms=${elapsedSince(startedAt)} success=${result?.success === true}`);
    if (!result?.success) {
      return {
        success: false,
        code: result?.code || 'LOCAL_SEARCH_ERROR',
        error: result?.error || 'O yt-dlp local não retornou resultados.',
      };
    }

    const tracks = normalizeTracks(result.tracks || result.results || [], maxResults, type);
    return {
      success: true,
      tracks,
      count: tracks.length,
      query,
      // Music search is always YouTube Music, signed in or out, so
      // its source never reports the account/TV search. Clips keep
      // reporting the regular-YouTube account search when it ran.
      source: type === 'music' ? 'youtube-music'
        : result.accountSearch?.account ? 'youtube-account' : 'local-ytdlp',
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
  const engine = forceLocal || options.engine === 'local' || (type === 'music' && useLocalYtDlp) ? 'local' : 'remote';
  const cacheKey = `search:${SEARCH_CACHE_VERSION}:${engine}:${type}:${trimmedQuery.toLowerCase()}:${safeMaxResults}`;
  const operation = startOperation(options.refresh ? 'REFRESH' : 'SEARCH', 'Busca iniciada', {
    operationId: options.operationId,
    detail: { engine, type, query: trimmedQuery, maxResults: safeMaxResults },
  });
  const present = (result, fromCache) => {
    const tracks = result.tracks.slice(0, safeMaxResults);
    return { ...result, count: tracks.length, tracks: tracks.map(track => ({ ...track })),
      fromCache, operationId: operation.id };
  };
  const cached = cache.get(cacheKey);
  logEvent('CACHE', useCache && cached && Date.now() - cached.timestamp < CACHE_TTL ? 'Consulta encontrada' : useCache ? 'Consulta ausente ou expirada' : 'Cache ignorado', {
    detail: { operationId: operation.id, reason: useCache ? 'search' : options.refresh ? 'refresh' : 'explicit-bypass' },
  });
  if (useCache && cached && Date.now() - cached.timestamp < CACHE_TTL) {
    const result = present(cached.data, true);
    operation.success('Resultados do cache enviados à interface', { count: result.count });
    return result;
  }
  if (cached) cache.delete(cacheKey);
  operation.info(type === 'music' ? 'Buscando no catálogo de músicas' : 'Buscando no YouTube normal');
  const pendingKey = `${cacheKey}:${useCache ? 'normal' : 'refresh'}:${options.timeoutMs || REQUEST_TIMEOUT_MS}`;
  let pending = useCache ? pendingSearches.get(pendingKey) : null;
  if (!pending) {
    const version = (searchVersions.get(cacheKey) || 0) + 1;
    searchVersions.set(cacheKey, version);
    const request = engine === 'local'
      ? useLocalYtDlp ? searchLocal(trimmedQuery, safeMaxResults, type) : Promise.resolve({ success: false, code: 'LOCAL_UNAVAILABLE', error: 'Busca local indisponível.' })
      : searchRemote(trimmedQuery, type, operation, options.timeoutMs);
    pending = { request, version };
    pendingSearches.set(pendingKey, pending);
  }
  const { version } = pending;
  let attempt;
  try { attempt = await pending.request; } finally {
    if (pendingSearches.get(pendingKey) === pending) pendingSearches.delete(pendingKey);
  }
  if (!attempt.success) {
    operation.fail('Busca falhou', { code: attempt.code, error: attempt.error });
    return { ...attempt, tracks: [], count: 0, operationId: operation.id };
  }
  operation.info('Resposta recebida e normalizada', { count: attempt.count, source: attempt.source });
  // Bypass affects reads only: refresh must replace the cached value too.
  if (searchVersions.get(cacheKey) === version && attempt.count > 0) {
    cache.set(cacheKey, { data: attempt, timestamp: Date.now() });
    if (cache.size > 200) cache.delete(cache.keys().next().value);
  }
  const result = present(attempt, false);
  logEvent('CACHE', attempt.count === 0 ? 'Resposta vazia não armazenada' : searchVersions.get(cacheKey) === version ? 'Cache atualizado' : 'Gravação de cache antiga ignorada', { detail: { operationId: operation.id, count: attempt.count } });
  operation.success('Resultados enviados à interface', { count: result.count, source: attempt.source, performanceStage: engine === 'remote' ? 'remoteSearch' : null });
  return result;
}

export async function getVideoInfo(url, options = {}) {
  if (!isHttpUrl(url)) return { success: false, code: 'INVALID_URL', error: 'URL não fornecida ou inválida.' };

  if (useLocalYtDlp && !options.remoteOnly) {
    try {
      const result = await YtDlpBridge.extractInfo(url);
      if (result?.success) return { success: true, info: result.info, source: 'local-ytdlp' };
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
    return { success: true, info, source: 'remote-server' };
  } catch (error) {
    return { success: false, code: error.code || 'REMOTE_INFO_ERROR', error: error.message };
  }
}

export function clearSearchCache() {
  cache.clear();
  searchVersions.clear();
  pendingSearches.clear();
}

// Clip results can differ signed-in (account search) vs signed-out:
// never serve one state's cached results in the other. Music search
// is account-independent, but clearing both keeps one simple rule.
onYouTubeAccountChange(() => clearSearchCache());

export function getCacheStats() {
  return { size: cache.size, keys: Array.from(cache.keys()) };
}

export default {
  isLocalYtDlpAvailable,
  checkServerHealth,
  searchTracks,
  getVideoInfo,
  clearSearchCache,
  getCacheStats,
};
