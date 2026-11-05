/**
 * SearchService - LomaTunes Mobile
 *
 * Busca musical com yt-dlp local (APK Android) e fallback remoto para
 * builds sem o módulo nativo. A camada também normaliza contratos diferentes
 * entre os dois provedores para que a tela sempre receba uma faixa válida.
 */

import * as YtDlpBridge from '../native/YtDlpBridge';
import {
  startOperation,
  logEvent,
  monotonicNowMs,
  elapsedSince,
} from './diagnosticsService';

const SERVER_URL = process.env.EXPO_PUBLIC_API_URL || 'https://lavalink-do-bot-discord-crbo.onrender.com';
const REQUEST_TIMEOUT_MS = 25000;
const cache = new Map();
const CACHE_TTL = 10 * 60 * 1000;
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
    return await fetch(url, { ...options, signal: controller.signal });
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
  } catch (_) {
    data = { error: text.slice(0, 300) };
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
  if (typeof duration === 'string') return duration;
  if (!Number.isFinite(Number(duration)) || Number(duration) <= 0) return '00:00';
  const totalSeconds = Math.floor(Number(duration) > 1000 ? Number(duration) / 1000 : Number(duration));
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

function normalizeTrack(track) {
  if (!track || typeof track !== 'object') return null;

  const videoId = track.video_id || track.videoId || (
    typeof track.id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(track.id) ? track.id : null
  );
  const uri = [track.uri, track.webpage_url, track.webpageUrl]
    .find(isHttpUrl) || (
      videoId ? `https://www.youtube.com/watch?v=${videoId}` : null
    );

  // Não transformar `encoded` de Lavalink em URL: ele pode ser um identificador
  // opaco, não um ID de vídeo. Sem uma URL navegável o resultado não é tocável.
  if (!uri) return null;

  const id = String(track.id || videoId || track.encoded || uri);
  return {
    id,
    title: track.title || 'Sem título',
    artist: track.artist || track.author || track.uploader || 'Desconhecido',
    duration: formatDuration(track.duration),
    uri,
    artworkUrl: track.artworkUrl || track.thumbnail || null,
    sourceName: track.sourceName || 'youtube',
    isMusicTrack: track.isMusicTrack || false,
  };
}

function normalizeTracks(data, maxResults) {
  const rawTracks = Array.isArray(data)
    ? data
    : data?.tracks || data?.results || data?.items || data?.data || [];
  return rawTracks
    .map(normalizeTrack)
    .filter(Boolean)
    .slice(0, maxResults);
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

    const tracks = normalizeTracks(result.tracks || result.results || [], maxResults);
    return {
      success: true,
      tracks,
      count: tracks.length,
      query,
      source: 'local-ytdlp',
    };
  } catch (error) {
    console.error('[SearchService] Busca local falhou:', error.code || 'ERROR', error.message);
    return { success: false, code: error.code || 'LOCAL_SEARCH_ERROR', error: error.message };
  }
}

async function searchRemote(query, maxResults, type = 'music') {
  try {
    console.log(`[SearchService] Busca remota (${type}):`, query);
    const response = await fetchWithTimeout(
      `${SERVER_URL}/api/search?q=${encodeURIComponent(query)}&type=${type}`,
      { method: 'GET', headers: { Accept: 'application/json' } }
    );
    const data = await readJsonResponse(response, 'Busca remota');
    const tracks = normalizeTracks(data, maxResults);
    return {
      success: true,
      tracks,
      count: tracks.length,
      query,
      source: data.source || 'remote-server',
    };
  } catch (error) {
    console.error('[SearchService] Busca remota falhou:', error.code || 'ERROR', error.message);
    return { success: false, code: error.code || 'REMOTE_SEARCH_ERROR', error: error.message };
  }
}

export async function searchTracks(query, options = {}) {
  const {
    maxResults = 15,
    useCache = true,
    forceLocal = false,
    type = 'music', // 'music' (YouTube Music) ou 'video' (YouTube Normal)
  } = options;

  const trimmedQuery = typeof query === 'string' ? query.trim() : '';
  if (!trimmedQuery) {
    return { success: false, tracks: [], count: 0, query: '', error: 'Digite o nome de uma música.' };
  }

  const safeMaxResults = Math.max(1, Math.min(Number(maxResults) || 15, 50));
  const cacheKey = `search:${type}:${trimmedQuery.toLowerCase()}:${safeMaxResults}`;
  const operation = startOperation('SEARCH', `Pesquisando (${type}): "${trimmedQuery}"`, {
    detail: { type, maxResults: safeMaxResults },
  });

  if (useCache) {
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
      operation.success(`Cache: ${cached.data?.count || 0} resultado(s)`, { fromCache: true });
      return cached.data;
    }
    if (cached) cache.delete(cacheKey);
  }

  let localAttempt = null;
  if (useLocalYtDlp) {
    localAttempt = await searchLocal(trimmedQuery, safeMaxResults, type);
    if (localAttempt.success) {
      const result = { ...localAttempt, success: true };
      if (useCache) cache.set(cacheKey, { data: result, timestamp: Date.now() });
      logEvent('SEARCH', `Busca local: ${result.count} resultado(s)`, {
        level: 'success',
        detail: { type, fonte: 'local-ytdlp' },
      });
      operation.success(`Local: ${result.count} resultado(s)`, { fonte: 'local-ytdlp' });
      return result;
    }
    logEvent('SEARCH', `Busca local falhou: ${localAttempt.code || 'LOCAL_SEARCH_ERROR'}`, {
      level: 'warn',
      detail: { type },
    });
    if (forceLocal) {
      operation.fail(`Busca local obrigatória falhou: ${localAttempt.code || 'LOCAL_SEARCH_ERROR'}`);
      return {
        success: false,
        tracks: [],
        count: 0,
        query: trimmedQuery,
        source: 'local-ytdlp',
        error: localAttempt.error,
        code: localAttempt.code,
      };
    }
  }

  // Um único fallback é feito somente depois de uma falha local. Resultado
  // vazio local é válido e não dispara chamadas duplicadas.
  const remoteAttempt = await searchRemote(trimmedQuery, safeMaxResults, type);
  if (remoteAttempt.success) {
    const result = {
      ...remoteAttempt,
      fallbackFrom: localAttempt?.code || null,
    };
    if (useCache) cache.set(cacheKey, { data: result, timestamp: Date.now() });
    logEvent('SEARCH', `Busca remota (fallback): ${result.count} resultado(s)`, {
      level: 'warn',
      detail: { type, fallbackFrom: localAttempt?.code || null },
    });
    operation.success(`Remota: ${result.count} resultado(s)`, { fonte: 'remote-server' });
    return result;
  }

  const causes = [
    localAttempt && `local (${localAttempt.code}): ${localAttempt.error}`,
    `remoto (${remoteAttempt.code}): ${remoteAttempt.error}`,
  ].filter(Boolean).join(' | ');
  operation.fail(`Nenhuma fonte respondeu: ${localAttempt?.code || 'local'} + ${remoteAttempt.code || 'remoto'}`);
  return {
    success: false,
    tracks: [],
    count: 0,
    query: trimmedQuery,
    error: `Não foi possível pesquisar agora. ${causes}`,
    code: remoteAttempt.code || localAttempt?.code || 'SEARCH_ERROR',
    details: { local: localAttempt, remote: remoteAttempt },
  };
}

export async function getVideoInfo(url) {
  if (!isHttpUrl(url)) return { success: false, code: 'INVALID_URL', error: 'URL não fornecida ou inválida.' };

  if (useLocalYtDlp) {
    try {
      const result = await YtDlpBridge.extractInfo(url);
      if (result?.success) return { success: true, info: result.info, source: 'local-ytdlp' };
      if (result?.code === 'CANCELLED') return result;
    } catch (error) {
      console.warn('[SearchService] Info local falhou:', error.message);
    }
  }

  try {
    const response = await fetchWithTimeout(`${SERVER_URL}/api/stream?url=${encodeURIComponent(url)}&type=info`);
    const data = await readJsonResponse(response, 'Informações do vídeo');
    return { success: true, info: data, source: 'remote-server' };
  } catch (error) {
    return { success: false, code: error.code || 'REMOTE_INFO_ERROR', error: error.message };
  }
}

export function clearSearchCache() {
  cache.clear();
}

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
