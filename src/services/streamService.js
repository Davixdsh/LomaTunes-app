/**
 * StreamService - LomaTunes Mobile
 *
 * O caminho local yt-dlp é preferido em builds Android com Chaquopy. O endpoint
 * remoto é uma compatibilidade/fallback único para builds sem o módulo nativo.
 */

import * as YtDlpBridge from '../native/YtDlpBridge';
import { createStreamDiagnostic } from '../utils/errors';
import { resolveAudioSource } from './AudioSourceService'; // <- ADICIONE ESTA LINHA

const SERVER_URL = process.env.EXPO_PUBLIC_API_URL || 'https://lavalink-do-bot-discord-crbo.onrender.com';
const REQUEST_TIMEOUT_MS = 30000;
const streamCache = new Map();
const CACHE_TTL = 5 * 60 * 1000;
const STREAM_EXPIRY_SAFETY_MS = 60 * 1000;

// ExoPlayer/OkHttpDataSource acrescenta estes headers em cada requisição.
// Não os duplicar com os valores retornados pelo yt-dlp.
const EXOPLAYER_MANAGED_HEADERS = new Set(['user-agent', 'accept-encoding']);

function normalizeHeaders(headers, { forPlayer = false } = {}) {
  if (!headers || typeof headers !== 'object') return undefined;
  const normalized = Object.fromEntries(
    Object.entries(headers)
      .filter(([key]) => !forPlayer || !EXOPLAYER_MANAGED_HEADERS.has(String(key).toLowerCase()))
      .map(([key, value]) => [key, String(value)])
  );
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizePlayerHeaders(headers) {
  return normalizeHeaders(headers, { forPlayer: true });
}

function makeError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

async function remoteStream(url, type, quality) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(
      `${SERVER_URL}/api/stream?url=${encodeURIComponent(url)}&type=${encodeURIComponent(type)}&quality=${encodeURIComponent(quality)}`,
      { headers: { Accept: 'application/json' }, signal: controller.signal }
    );
    const text = await response.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (_) {
      data = { error: text.slice(0, 500) };
    }
    if (!response.ok) {
      throw makeError('REMOTE_HTTP_ERROR', `HTTP ${response.status}: ${data.error || data.message || 'sem detalhes'}`, {
        status: response.status,
        stage: 'HTTP_RESPONSE',
        source: 'BACKEND',
        providerError: data.error || data.message || '',
        body: text.slice(0, 500),
      });
    }
    const streamUrl = data.url || data.streamUrl;
    if (!streamUrl) throw makeError('INVALID_STREAM_RESPONSE', 'Servidor não retornou URL de stream.');
    return {
      success: true,
      url: streamUrl,
      title: data.title || '',
      headers: normalizePlayerHeaders(data.headers || data.http_headers),
      source: 'remote-server',
    };
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw makeError('STREAM_TIMEOUT', `Servidor de stream excedeu ${REQUEST_TIMEOUT_MS / 1000} segundos.`, {
        stage: 'HTTP_REQUEST',
        source: 'BACKEND',
      });
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function getUrlExpiryMs(url) {
  if (!url) return null;
  const match = String(url).match(/[?&](?:expire|exp|expires|deadline)=(\d+)/i);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return value < 1e12 ? value * 1000 : value;
}

function getCached(key, useCache) {
  if (!useCache) return null;
  const item = streamCache.get(key);
  if (!item) return null;
  const now = Date.now();
  const ttlExpired = now - item.timestamp >= CACHE_TTL;
  const urlExpired = item.expiresAt && now + STREAM_EXPIRY_SAFETY_MS >= item.expiresAt;
  if (ttlExpired || urlExpired) {
    streamCache.delete(key);
    return null;
  }
  return item.data;
}

function cacheResult(key, data, useCache) {
  if (useCache && data?.success) {
    streamCache.set(key, {
      data,
      timestamp: Date.now(),
      expiresAt: getUrlExpiryMs(data.url),
    });
  }
  return data;
}

async function getStream(url, type, quality, useCache) {
  if (!url) {
    const diagnostic = createStreamDiagnostic(
      { code: 'STREAM_URL_ERROR', message: 'URL não fornecida.', exceptionClass: 'InvalidUrlError' },
      { stage: 'STREAM_URL', source: 'MEDIA_SERVICE', mediaType: type }
    );
    return { success: false, code: diagnostic.code, error: diagnostic.message, diagnostic };
  }
  const key = `${type}:${url}:${quality}`;
  const cached = getCached(key, useCache);
  if (cached) return cached;

  let localFailure = null;
  if (YtDlpBridge.isAvailable()) {
    try {
      const result = type === 'audio'
        ? await YtDlpBridge.getAudioStream(url, quality)
        : await YtDlpBridge.getVideoStream(url, quality);
      if (result?.success && result.url) {
        return cacheResult(key, {
          ...result,
          source: 'local-ytdlp',
          headers: normalizePlayerHeaders(result.http_headers),
        }, useCache);
      }
      if (result?.code === 'CANCELLED') return result;
      localFailure = {
        ...result,
        ...(result?.diagnostic ? { diagnostic: result.diagnostic } : {}),
      };
      if (!localFailure.diagnostic) {
        localFailure.diagnostic = createStreamDiagnostic(result || { code: 'YTDLP_EXTRACTION_ERROR' }, {
          stage: 'YTDLP_EXTRACTION',
          source: 'YTDLP',
          mediaType: type,
          url,
        });
      }
      localFailure.code = localFailure.diagnostic.code;
      localFailure.error = localFailure.diagnostic.message;
    } catch (error) {
      localFailure = {
        code: error.code,
        error: error.message,
        diagnostic: createStreamDiagnostic(error, { stage: 'YTDLP_EXTRACTION', source: 'YTDLP', mediaType: type, url }),
      };
      localFailure.code = localFailure.diagnostic.code;
      localFailure.error = localFailure.diagnostic.message;
    }
    if (localFailure.code === 'CANCELLED') return { success: false, ...localFailure };

    // Builds com o módulo local não caem no endpoint remoto externo: a falha
    // local é exibida como está (códigos YTDLP_*/PYTHON_ERROR reais), evitando
    // que um erro do servidor mascare a causa. O fallback remoto permanece
    // somente para builds sem Chaquopy (Expo Go / não-Android).
    if (localFailure) return { ...localFailure, remoteFallback: 'SKIPPED' };
  }

  try {
    return cacheResult(key, await remoteStream(url, type, quality), useCache);
  } catch (error) {
    const remoteDiagnostic = createStreamDiagnostic(error, {
      stage: error.stage || 'HTTP_RESPONSE',
      source: 'BACKEND',
      mediaType: type,
      url,
      causes: localFailure?.diagnostic ? [localFailure.diagnostic] : undefined,
    });
    return {
      success: false,
      code: remoteDiagnostic.code,
      error: remoteDiagnostic.message,
      diagnostic: remoteDiagnostic,
      details: { local: localFailure?.diagnostic || localFailure, remote: remoteDiagnostic },
    };
  }
}

export function isLocalStreamAvailable() {
  return YtDlpBridge.isAvailable();
}

export async function getAudioStream(url, options = {}) {
  const { quality = 'high', useCache = true, trackMeta = null } = options;
  
  // Passa a URL pelo filtro para pegar o áudio de estúdio
  const cleanAudioUrl = await resolveAudioSource(url, trackMeta);
  
  // Envia a URL limpa para o extrator
  return getStream(cleanAudioUrl, 'audio', quality, useCache);
}


export function getVideoStream(url, options = {}) {
  const { quality = '720p', useCache = true } = options;
  return getStream(url, 'video', quality, useCache);
}

export async function getStreamInfo(url) {
  if (!url) return { success: false, code: 'INVALID_URL', error: 'URL não fornecida.' };
  if (YtDlpBridge.isAvailable()) {
    const result = await YtDlpBridge.getStreamInfo(url);
    if (result?.success) return { ...result, source: 'local-ytdlp' };
  }

  try {
    const response = await fetch(`${SERVER_URL}/api/stream?url=${encodeURIComponent(url)}&type=info`);
    const text = await response.text();
    const data = text ? JSON.parse(text) : {};
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${data.error || data.message || 'sem detalhes'}`);
    return { success: true, ...data, source: 'remote-server' };
  } catch (error) {
    const diagnostic = createStreamDiagnostic(error, {
      stage: 'STREAM_URL',
      source: 'BACKEND',
      mediaType: 'audio',
      url,
    });
    return { success: false, code: diagnostic.code, error: diagnostic.message, diagnostic };
  }
}

export function clearStreamCache() {
  streamCache.clear();
}

export function getCacheStats() {
  return { size: streamCache.size, keys: Array.from(streamCache.keys()) };
}

export default {
  isLocalStreamAvailable,
  getAudioStream,
  getVideoStream,
  getStreamInfo,
  clearStreamCache,
  getCacheStats,
};
