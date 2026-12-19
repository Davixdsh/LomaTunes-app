/**
 * JavaScript bridge for the local Android Chaquopy/InnerTube module.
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
      exceptionMessage: 'Erro desconhecido ao executar o provedor InnerTube.',
      originalError: 'Erro desconhecido ao executar o provedor InnerTube.',
      error: 'Erro desconhecido ao executar o provedor InnerTube.',
    };
  }
  const code = error.code || 'NATIVE_MODULE_ERROR';
  const message = safeErrorText(error.error || error.message || String(error));
  return {
    ...error,
    code,
    stage: error.stage || (code.startsWith('YTDLP_') ? 'INNERTUBE_EXTRACTION' : 'NATIVE_MODULE'),
    source: error.source || (code.startsWith('YTDLP_') ? 'INNERTUBE' : 'NATIVE_MODULE'),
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
    providerVersion: dependencies.innertube?.version || result.version || '',
    providerInstalled: !!dependencies.innertube?.installed,
  };
}

export async function search(query, maxResults = 15, type = 'music') {
  // `searchTyped` (newer native) carries the search type to Python: 'music' →
  // YouTube Music; 'video' → regular YouTube. On old builds, it falls back to
  // the 2-argument `search` so search does not break.
  const typed = isNativeAvailable && typeof YtDlpModule.searchTyped === 'function';
  const result = typed
    ? await call('searchTyped', query, maxResults, type === 'video' ? 'video' : 'music')
    : await call('search', query, maxResults);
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

export async function readPublicPlaylist(provider, id) {
  if (!isNativeAvailable || typeof YtDlpModule.importPlaylist !== 'function') {
    throw new Error('Atualize o aplicativo Android para importar playlists neste aparelho.');
  }
  const result = await call('importPlaylist', provider, id);
  if (!result.success) {
    if (['YTDLP_AUTH_REQUIRED', 'YTDLP_VIDEO_UNAVAILABLE'].includes(result.code)) {
      throw new Error('Confira o ID e a visibilidade da playlist. Ela precisa abrir sem entrar na conta de origem.');
    }
    throw new Error(result.error || 'Não foi possível ler a playlist.');
  }
  return result;
}

export async function extractInfo(url) {
  const result = await call('extractInfo', url);
  return result.success ? { success: true, info: result.info || {} } : result;
}

// Backwards-compatible alias used by older service callers.
export const getVideoInfo = extractInfo;

export async function getAudioFormats(url) {
  const result = await call('getAudioFormats', url);
  return result.success ? result : { ...result, formats: [] };
}

export async function getVideoFormats(url) {
  const result = await call('getVideoFormats', url);
  return result.success ? result : { ...result, formats: [] };
}

export async function getStreamUrl(url, formatId = '', type = 'audio') {
  return call('getStreamUrl', url, formatId, type);
}

export async function getAudioStream(url, quality = 'high', options = {}) {
  // alternateClient rotates the extraction client on retry, exactly
  // like Windows; older native builds without the method fall back.
  if (options?.alternateClient === true
      && typeof YtDlpModule?.getAudioStreamWithOptions === 'function') {
    return call('getAudioStreamWithOptions', url, quality, true);
  }
  return call('getAudioStream', url, quality);
}

export async function getVideoStream(url, quality = '720p') {
  return call('getVideoStream', url, quality);
}

export async function romanizeLyrics(lines, language = 'auto') {
  return call('romanizeLyrics', JSON.stringify({ lines, language }));
}

export async function getVideoFile(url, quality = '720p') {
  return call('getVideoFile', url, quality);
}

/** Download one song + cover into the offline library (filesDir/offline). */
export async function downloadOfflineTrack(url, artworkUrl = '') {
  if (!isNativeAvailable || typeof YtDlpModule.downloadOffline !== 'function') {
    return { success: false, code: 'DOWNLOAD_UNAVAILABLE', error: 'Atualize o aplicativo para baixar músicas offline.' };
  }
  return call('downloadOffline', url, artworkUrl || '');
}

export async function getAudioFile(url, quality = 'high') {
  return call('getAudioFile', url, quality);
}

export async function getStreamInfo(url) {
  const result = await call('getStreamInfo', url);
  return result.success ? {
    ...result,
    audioFormats: result.audio_formats || [],
    videoFormats: result.video_formats || [],
  } : result;
}

export async function cancelCurrentRequest() {
  return call('cancelCurrentRequest');
}

/**
 * Remove media cache files (audio_cache/video_cache). Never cancels
 * the in-flight request: the task joins the native executor queue.
 * @param {string[]} files - Absolute paths of the files to remove.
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
    // Diagnostics must never interrupt playback.
  }
}

// Downloads remain exposed for compatibility, but are not advertised as local
// streaming. The old DownloadModule was never registered in this project.
export async function downloadAudio() {
  return { success: false, code: 'DOWNLOAD_UNAVAILABLE', error: 'Download local ainda não está habilitado; streaming local está disponível.' };
}

export async function download(url, formatId = '', type = 'audio') {
  return type === 'video' ? downloadVideo(url, { formatId }) : downloadAudio(url, { formatId });
}

export async function downloadVideo() {
  return { success: false, code: 'DOWNLOAD_UNAVAILABLE', error: 'Download local ainda não está habilitado; streaming local está disponível.' };
}

export async function cancelDownload() {
  return cancelCurrentRequest();
}

export async function getProgress() {
  return { success: false, code: 'DOWNLOAD_UNAVAILABLE', error: 'Progresso de download não disponível.' };
}

export async function getActiveDownloads() {
  return { success: true, downloads: [] };
}

export async function getDownloadPath() {
  return null;
}

export function onDownloadEvent() {
  return () => {};
}

export const onProgress = onDownloadEvent;
export const onComplete = onDownloadEvent;
export const onError = onDownloadEvent;

export async function youtubeAuthSetProfile(profileId) {
  if (typeof YtDlpModule?.youtubeAuthSetProfile !== 'function') return {success: true};
  return call('youtubeAuthSetProfile', String(profileId || 'principal'));
}
export async function youtubeAuthStatus() {
  if (typeof YtDlpModule?.youtubeAuthStatus !== 'function') return {success: true, signedIn: false};
  return call('youtubeAuthStatus');
}
export async function youtubeAuthStart() {
  if (typeof YtDlpModule?.youtubeAuthStart !== 'function') return unavailable();
  return call('youtubeAuthStart');
}
export async function youtubeAuthPoll() {
  if (typeof YtDlpModule?.youtubeAuthPoll !== 'function') return unavailable();
  return call('youtubeAuthPoll');
}
export async function youtubeAuthLogout() {
  if (typeof YtDlpModule?.youtubeAuthLogout !== 'function') return {success: true, signedIn: false};
  return call('youtubeAuthLogout');
}
export async function youtubeHistoryProgress(payload) {
  if (typeof YtDlpModule?.youtubeHistoryProgress !== 'function') return {success: true, skipped: 'unavailable'};
  return call('youtubeHistoryProgress', JSON.stringify(payload || {}));
}
export async function youtubeHome(limit = 30) {
  if (typeof YtDlpModule?.youtubeHome !== 'function') return {success: false, tracks: []};
  return call('youtubeHome', limit);
}
export async function youtubeHistory(limit = 50) {
  if (typeof YtDlpModule?.youtubeHistory !== 'function') return {success: false, tracks: []};
  return call('youtubeHistory', limit);
}
export async function youtubePlaylists(limit = 100) {
  if (typeof YtDlpModule?.youtubePlaylists !== 'function') return {success: false, playlists: []};
  return call('youtubePlaylists', limit);
}
export async function youtubePlaylist(id) {
  if (typeof YtDlpModule?.youtubePlaylist !== 'function') return {success: false, tracks: []};
  return call('youtubePlaylist', String(id || ''));
}

export default {
  isAvailable,
  getPythonStatus,
  search,
  extractInfo,
  getVideoInfo,
  getAudioFormats,
  getVideoFormats,
  getStreamUrl,
  getAudioStream,
  getVideoStream,
  getVideoFile,
  getAudioFile,
  downloadOfflineTrack,
  getStreamInfo,
  cancelCurrentRequest,
  cleanupCacheFiles,
  logStreamEvent,
  downloadAudio,
  downloadVideo,
  download,
  cancelDownload,
  getProgress,
  getActiveDownloads,
  getDownloadPath,
  onDownloadEvent,
  onProgress,
  onComplete,
  onError,
};
