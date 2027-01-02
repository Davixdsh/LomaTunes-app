import { getUrlExpiryMs, normalizePlayerHeaders, createPlaybackSource } from '../utils/streamMetadata';
/**
 * StreamService - LomaTunes Mobile
 */
import * as YtDlpBridge from '../native/YtDlpBridge';
import { createStreamDiagnostic } from '../utils/errors.js';
import { resolveAudioSource, resolveVideoSource } from './audioSourceService';
import { startOperation, monotonicNowMs, elapsedSince } from './diagnosticsService';

const SERVER_URL = process.env.EXPO_PUBLIC_API_URL || 'https://lavalink-do-bot-discord-crbo.onrender.com';
const REQUEST_TIMEOUT_MS = 30000;
const streamCache = new Map();
const CACHE_TTL = 5 * 60 * 1000;
const STREAM_EXPIRY_SAFETY_MS = 60 * 1000;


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
    try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { error: text.slice(0, 500) }; }
    
    if (!response.ok) {
      throw makeError('REMOTE_HTTP_ERROR', `HTTP ${response.status}: ${data.error || data.message || 'sem detalhes'}`, {
        status: response.status, stage: 'HTTP_RESPONSE', source: 'BACKEND', providerError: data.error || data.message || '', body: text.slice(0, 500),
      });
    }
    if (data.success === false || data.error) throw makeError(data.code || 'REMOTE_STREAM_ERROR', data.error || data.message || 'Extração remota recusada.');
    const streamUrl = data.url || data.streamUrl;
    if (!streamUrl) throw makeError('INVALID_STREAM_RESPONSE', 'Servidor não retornou URL de stream.');
    
    const result = {
      success: true, url: streamUrl, title: data.title || '', headers: normalizePlayerHeaders(data.headers || data.http_headers), source: 'remote-server',
      ext: data.ext || data.format?.ext, protocol: data.protocol || data.format?.protocol,
      playback_ext: data.playback_ext || data.format?.playback_ext, mimeType: data.mime_type || data.mimeType || data.format?.mime_type,
      format: typeof data.format === 'object' ? data.format : { acodec: data.acodec, vcodec: data.vcodec },
    };
    createPlaybackSource(result, type);
    return result;
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw makeError('STREAM_TIMEOUT', `Servidor de stream excedeu ${REQUEST_TIMEOUT_MS / 1000} segundos.`, { stage: 'HTTP_REQUEST', source: 'BACKEND' });
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}



function getCached(key, useCache) {
  if (!useCache) return null;
  const item = streamCache.get(key);
  if (!item) return null;
  const now = Date.now();
  if (now - item.timestamp >= CACHE_TTL || (item.expiresAt && now + STREAM_EXPIRY_SAFETY_MS >= item.expiresAt)) {
    streamCache.delete(key);
    return null;
  }
  return item.data;
}

function cacheResult(key, data, useCache) {
  if (data?.success && data?.url) {
    streamCache.set(key, { data, timestamp: Date.now(), expiresAt: getUrlExpiryMs(data.url) });
  }
  return data;
}

async function getStream(url, type, quality, useCache, options = {}) {
  if (!url) {
    const diagnostic = createStreamDiagnostic({ code: 'STREAM_URL_ERROR', message: 'URL não fornecida.' }, { stage: 'STREAM_URL', source: 'MEDIA_SERVICE', mediaType: type });
    return { success: false, code: diagnostic.code, error: diagnostic.message, diagnostic };
  }
  const key = `${type}:${url}:${quality}`;
  if (!useCache) streamCache.delete(key);
  const cached = getCached(key, useCache);
  if (cached) return { ...cached, fromCache: true };

  let localFailure = null;
  const extractionStartedAt = monotonicNowMs();
  if (YtDlpBridge.isAvailable()) {
    try {
      const result = type === 'audio'
        ? await YtDlpBridge.getAudioStream(url, quality, { alternateClient: options.alternateClient === true })
        : await YtDlpBridge.getVideoStream(url, quality, { alternateClient: options.alternateClient === true });
        
      if (result?.success && result.url) {
        createPlaybackSource({ ...result, format: result }, type);
        const elapsed = elapsedSince(extractionStartedAt);
        return cacheResult(key, { ...result, source: 'youtube-innertube', extractionMs: elapsed, headers: normalizePlayerHeaders(result.http_headers) }, useCache);
      }
      if (result?.code === 'CANCELLED') return result;
      localFailure = { ...result, ...(result?.diagnostic ? { diagnostic: result.diagnostic } : {}) };
      if (!localFailure.diagnostic) {
        localFailure.diagnostic = createStreamDiagnostic(result || { code: 'INNERTUBE_EXTRACTION_ERROR' }, { stage: 'INNERTUBE_EXTRACTION', source: 'INNERTUBE', mediaType: type, url });
      }
      localFailure.code = localFailure.diagnostic.code;
      localFailure.error = localFailure.diagnostic.message;
    } catch (error) {
      localFailure = { code: error.code, error: error.message, diagnostic: createStreamDiagnostic(error, { stage: 'INNERTUBE_EXTRACTION', source: 'INNERTUBE', mediaType: type, url }) };
    }
    if (localFailure.code === 'CANCELLED') return { success: false, ...localFailure };
    // Same rule as mediaService: no 30s remote (Lavalink) wait after
    // a local failure when local extraction exists, video included;
    // recovery is the local alternate client/format ladder.
    if (localFailure && options.allowRemoteFallback !== true) {
      return {
        ...localFailure,
        category: localFailure.diagnostic?.category || localFailure.category || 'other',
        extraction_attempts: localFailure.diagnostic?.extractionAttempts || [],
        remoteFallback: 'SKIPPED',
      };
    }
  }

  try {
    return cacheResult(key, await remoteStream(url, type, quality), useCache);
  } catch (error) {
    const remoteDiagnostic = createStreamDiagnostic(error, { stage: error.stage || 'HTTP_RESPONSE', source: 'BACKEND', mediaType: type, url, causes: localFailure?.diagnostic ? [localFailure.diagnostic] : undefined });
    return { success: false, code: remoteDiagnostic.code, error: remoteDiagnostic.message, diagnostic: remoteDiagnostic, details: { local: localFailure?.diagnostic || localFailure, remote: remoteDiagnostic } };
  }
}

export function isLocalStreamAvailable() {
  return YtDlpBridge.isAvailable();
}

/** Accept either a full track or a simple URL/URI. */
function toTrack(input, trackMeta) {
  if (!input) return null;
  if (typeof input === 'string') {
    return { ...(trackMeta && typeof trackMeta === 'object' ? trackMeta : {}), uri: input };
  }
  return { ...(trackMeta && typeof trackMeta === 'object' ? trackMeta : {}), ...input };
}

export async function getAudioStream(input, options = {}) {
  const { quality = 'high', useCache = true, trackMeta = null, alternateClient = false } = options;
  const operation = startOperation('STREAMING', 'Extraindo stream de áudio');
  const track = toTrack(input, trackMeta);
  const resolved = await resolveAudioSource(track);
  const mediaUrl = resolved?.uri;
  if (!mediaUrl) {
    operation.fail('Sem URL de mídia para o áudio');
    return { success: false, code: 'INVALID_URL', error: 'URL de áudio não encontrada.' };
  }
  const result = await getStream(mediaUrl, 'audio', quality, useCache, { alternateClient });
  if (result?.success) {
    operation.success('Stream de áudio pronto', {
      fonte: resolved?.kind || 'original',
      fromCache: result.fromCache === true,
    });
  } else if (result?.code !== 'CANCELLED') {
    operation.fail(`Falha no stream de áudio (${result?.code || 'UNKNOWN'})`);
  }
  return result;
}

/**
 * Video NEVER uses audio resolution and never searches a clip
 * version: only the official counterpart delivered by YouTube
 * Music (resolveVideoSource) is extracted.
 */
export async function getVideoStream(input, options = {}) {
  const { quality = '1080p', useCache = true, trackMeta = null, alternateClient = false } = options;
  const operation = startOperation('STREAMING', 'Extraindo stream de vídeo');
  const track = toTrack(input, trackMeta);
  const resolved = await resolveVideoSource(track);
  const mediaUrl = resolved?.fallback ? null : resolved?.uri;
  if (!mediaUrl) {
    operation.fail('Sem URL de mídia para o vídeo');
    return { success: false, code: 'STREAM_VIDEO_NOT_FOUND', error: 'Esta música não tem videoclipe oficial entregue pelo YouTube Music.' };
  }
  const result = await getStream(mediaUrl, 'video', quality, useCache, { alternateClient });
  if (result?.success) {
    operation.success('Stream de vídeo pronto', {
      fonte: resolved?.kind || 'original',
      fallback: resolved?.fallback === true,
      fromCache: result.fromCache === true,
    });
  } else if (result?.code !== 'CANCELLED') {
    operation.fail(`Falha no stream de vídeo (${result?.code || 'UNKNOWN'})`);
  }
  return result;
}

export async function getStreamInfo(url) {
  if (!url) return { success: false, code: 'INVALID_URL', error: 'URL não fornecida.' };
  if (YtDlpBridge.isAvailable()) {
    const result = await YtDlpBridge.getStreamInfo(url);
    if (result?.success) return { ...result, source: 'youtube-innertube' };
  }
  try {
    const response = await fetch(`${SERVER_URL}/api/stream?url=${encodeURIComponent(url)}&type=info`);
    const text = await response.text();
    const data = text ? JSON.parse(text) : {};
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${data.error || data.message || 'sem detalhes'}`);
    return { success: true, ...data, source: 'remote-server' };
  } catch (error) {
    const diagnostic = createStreamDiagnostic(error, { stage: 'STREAM_URL', source: 'BACKEND', mediaType: 'audio', url });
    return { success: false, code: diagnostic.code, error: diagnostic.message, diagnostic };
  }
}

export function clearStreamCache() { streamCache.clear(); }
export function getCacheStats() { return { size: streamCache.size, keys: Array.from(streamCache.keys()) }; }

export default { isLocalStreamAvailable, getAudioStream, getVideoStream, getStreamInfo, clearStreamCache, getCacheStats };
