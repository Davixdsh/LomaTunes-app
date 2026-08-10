/**
 * StreamService - LomaTunes Mobile
 *
 * Local yt-dlp is the primary path in Android builds with Chaquopy. The remote
 * endpoint remains only as compatibility fallback for Expo Go/non-native builds.
 */

import * as YtDlpBridge from '../native/YtDlpBridge';

const SERVER_URL = process.env.EXPO_PUBLIC_API_URL || 'https://lavalink-do-bot-discord-crbo.onrender.com';
const streamCache = new Map();
const CACHE_TTL = 5 * 60 * 1000;

function normalizeHeaders(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key, String(value)])
  );
}

export function isLocalStreamAvailable() {
  return YtDlpBridge.isAvailable();
}

function cached(cacheKey, useCache) {
  if (!useCache) return null;
  const item = streamCache.get(cacheKey);
  if (item && Date.now() - item.timestamp < CACHE_TTL) return item.data;
  if (item) streamCache.delete(cacheKey);
  return null;
}

function cache(cacheKey, data, useCache) {
  if (useCache && data?.success) streamCache.set(cacheKey, { data, timestamp: Date.now() });
  return data;
}

async function remoteStream(url, type, quality) {
  const response = await fetch(
    `${SERVER_URL}/api/stream?url=${encodeURIComponent(url)}&type=${type}&quality=${quality}`
  );
  if (!response.ok) throw new Error(`Erro ao obter stream remoto: ${response.status}`);
  const data = await response.json();
  if (!data.url) throw new Error('Servidor não retornou URL de stream');
  return { success: true, url: data.url, title: data.title || '', source: 'remote-server' };
}

export async function getAudioStream(url, options = {}) {
  const { quality = 'high', useCache = true } = options;
  if (!url) return { success: false, code: 'INVALID_URL', error: 'URL não fornecida' };
  const key = `audio:${url}:${quality}`;
  const hit = cached(key, useCache);
  if (hit) return hit;

  if (YtDlpBridge.isAvailable()) {
    const result = await YtDlpBridge.getAudioStream(url, quality);
    if (!result.success) return result;
    return cache(key, { ...result, source: 'local-ytdlp', headers: normalizeHeaders(result.http_headers) }, useCache);
  }

  try {
    return cache(key, await remoteStream(url, 'audio', quality), useCache);
  } catch (error) {
    return { success: false, code: 'REMOTE_STREAM_ERROR', error: error.message };
  }
}

export async function getVideoStream(url, options = {}) {
  const { quality = '720p', useCache = true } = options;
  if (!url) return { success: false, code: 'INVALID_URL', error: 'URL não fornecida' };
  const key = `video:${url}:${quality}`;
  const hit = cached(key, useCache);
  if (hit) return hit;

  if (YtDlpBridge.isAvailable()) {
    const result = await YtDlpBridge.getVideoStream(url, quality);
    if (!result.success) return result;
    return cache(key, { ...result, source: 'local-ytdlp', headers: normalizeHeaders(result.http_headers) }, useCache);
  }

  try {
    return cache(key, await remoteStream(url, 'video', quality), useCache);
  } catch (error) {
    return { success: false, code: 'REMOTE_STREAM_ERROR', error: error.message };
  }
}

export async function getStreamInfo(url) {
  if (!url) return { success: false, code: 'INVALID_URL', error: 'URL não fornecida' };
  if (YtDlpBridge.isAvailable()) {
    const result = await YtDlpBridge.getStreamInfo(url);
    return result.success ? { ...result, source: 'local-ytdlp' } : result;
  }

  try {
    const response = await fetch(`${SERVER_URL}/api/stream?url=${encodeURIComponent(url)}&type=info`);
    if (!response.ok) throw new Error(`Erro ao obter informações: ${response.status}`);
    const data = await response.json();
    return { success: true, ...data, source: 'remote-server' };
  } catch (error) {
    return { success: false, code: 'REMOTE_INFO_ERROR', error: error.message };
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
