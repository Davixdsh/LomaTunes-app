/**
 * JavaScript bridge for the local Android Chaquopy/yt-dlp module.
 * The module is available in an Expo development/release build with the native
 * Android project; it is intentionally unavailable in Expo Go.
 */

import { NativeModules, Platform } from 'react-native';
import { safeErrorText } from '../utils/errors';

const { YtDlpModule } = NativeModules;
const isNativeAvailable = Platform.OS === 'android' && YtDlpModule != null;

export function isAvailable() {
  return isNativeAvailable;
}

function unavailable() {
  return {
    success: false,
    code: 'NATIVE_MODULE_ERROR',
    stage: 'NATIVE_MODULE',
    source: 'NATIVE_MODULE',
    exceptionClass: 'NativeModuleUnavailableError',
    exceptionMessage: 'Processamento local indisponível neste build.',
    originalError: 'Processamento local indisponível neste build.',
    error: 'Processamento local indisponível neste build. Use uma build Android com Chaquopy.',
  };
}

function normalizeError(error) {
  if (!error) {
    return {
      code: 'NATIVE_MODULE_ERROR',
      stage: 'NATIVE_MODULE',
      source: 'NATIVE_MODULE',
      exceptionClass: 'NativeModuleError',
      exceptionMessage: 'Erro desconhecido ao executar yt-dlp.',
      originalError: 'Erro desconhecido ao executar yt-dlp.',
      error: 'Erro desconhecido ao executar yt-dlp.',
    };
  }
  const code = error.code || 'NATIVE_MODULE_ERROR';
  const message = safeErrorText(error.error || error.message || String(error));
  return {
    ...error,
    code,
    stage: error.stage || (code.startsWith('YTDLP_') ? 'YTDLP_EXTRACTION' : 'NATIVE_MODULE'),
    source: error.source || (code.startsWith('YTDLP_') ? 'YTDLP' : 'NATIVE_MODULE'),
    exceptionClass: error.exceptionClass || error.name || 'NativeModuleError',
    exceptionMessage: safeErrorText(error.exceptionMessage || message),
    originalError: safeErrorText(error.originalError || message),
    error: message,
    message: message,
  };
}

async function call(method, ...args) {
  if (!isNativeAvailable) return unavailable();
  try {
    return await YtDlpModule[method](...args);
  } catch (error) {
    const normalized = normalizeError(error);
    console.error(`[YtDlpBridge/${method}]`, normalized.code, normalized.exceptionClass);
    return { success: false, ...normalized };
  }
}

export async function getPythonStatus() {
  const result = await call('isInitialized');
  const dependencies = result.dependencies || {};
  return {
    ...result,
    available: result.success === true,
    initialized: result.success === true,
    pythonVersion: result.python_version || result.version || '',
    ytDlpVersion: result.yt_dlp_version || dependencies.yt_dlp?.version || '',
    ytDlpInstalled: !!dependencies.yt_dlp?.installed,
  };
}

export async function search(query, maxResults = 15, type = 'music') {
  const result = await call('searchTyped', query, maxResults, type === 'video' ? 'video' : 'music');
  const rawTracks = result.tracks || result.results || [];
  const tracks = rawTracks.map((track) => ({
    ...track,
    id: track.id || track.video_id,
    uri: track.uri || track.url || track.webpage_url,
    artworkUrl: track.artworkUrl || track.thumbnail || null,
    duration: track.duration || 0,
    sourceName: track.sourceName || 'youtube',
  }));
  return {
    ...result,
    tracks,
    count: result.count || tracks.length,
    query: result.query || query,
    source: 'local-ytdlp',
  };
}

export async function getAudioStream(url, quality = 'high') {
  return call('getAudioStream', url, quality);
}

export async function getVideoStream(url, quality = '720p') {
  return call('getVideoStream', url, quality);
}

export async function romanizeLyrics(lines, language = 'auto') {
  return call('romanizeLyrics', JSON.stringify({ lines, language }));
}

export async function cancelCurrentRequest() {
  return call('cancelCurrentRequest');
}

/**
 * Remove arquivos do cache de mídia (audio_cache/video_cache). Nunca cancela
 * a requisição em andamento: a tarefa entra na fila do executor nativo.
 * @param {string[]} files - Caminhos absolutos dos arquivos a remover.
 */
export async function cleanupCacheFiles(files = []) {
  const paths = Array.isArray(files) ? files.filter((path) => typeof path === 'string') : [];
  if (!isNativeAvailable || typeof YtDlpModule.cleanupCache !== 'function') {
    return { success: false, code: 'NATIVE_MODULE_ERROR', error: 'Limpeza de cache indisponível neste build.' };
  }
  try {
    const result = await YtDlpModule.cleanupCache(JSON.stringify({ files: paths }));
    return result || { success: false, code: 'NATIVE_MODULE_ERROR', error: 'Sem resposta da limpeza de cache.' };
  } catch (error) {
    return { success: false, code: 'NATIVE_MODULE_ERROR', error: 'Falha ao limpar cache de mídia.', originalError: String(error?.message || error) };
  }
}

export function logStreamEvent({ stage = 'STREAM', status = 0, domain = '', format = '', protocol = '', fromCache = false, retryAttempt = 1, range = 'unknown' } = {}) {
  if (!isNativeAvailable || typeof YtDlpModule.logStreamEvent !== 'function') return;
  try {
    YtDlpModule.logStreamEvent(stage, Number(status) || 0, String(domain), String(format), String(protocol), !!fromCache, Number(retryAttempt) || 1, String(range));
  } catch (_) {
    // O diagnóstico nunca pode interromper a reprodução.
  }
}
