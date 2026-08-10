/**
 * JavaScript bridge for the local Android Chaquopy/yt-dlp module.
 * The module is available in an Expo development/release build with the native
 * Android project; it is intentionally unavailable in Expo Go.
 */

import { NativeModules, Platform } from 'react-native';

const { YtDlpModule } = NativeModules;
const isNativeAvailable = Platform.OS === 'android' && YtDlpModule != null;

export function isAvailable() {
  return isNativeAvailable;
}

function unavailable() {
  return {
    success: false,
    code: 'NATIVE_MODULE_UNAVAILABLE',
    error: 'Processamento local indisponível neste build. Use uma build Android com Chaquopy.',
  };
}

function normalizeError(error) {
  if (!error) return { code: 'YTDLP_ERROR', error: 'Erro desconhecido ao executar yt-dlp.' };
  const code = error.code || 'YTDLP_ERROR';
  const message = error.error || error.message || String(error);
  return { code, error: message };
}

async function call(method, ...args) {
  if (!isNativeAvailable) return unavailable();
  try {
    return await YtDlpModule[method](...args);
  } catch (error) {
    const normalized = normalizeError(error);
    console.error(`[YtDlpBridge/${method}]`, normalized.code, normalized.error);
    return { success: false, ...normalized };
  }
}

export async function getPythonStatus() {
  return call('isInitialized');
}

export async function search(query, maxResults = 15) {
  const result = await call('search', query, maxResults);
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

export async function getAudioStream(url, quality = 'high') {
  return call('getAudioStream', url, quality);
}

export async function getVideoStream(url, quality = '720p') {
  return call('getVideoStream', url, quality);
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
  getStreamInfo,
  cancelCurrentRequest,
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
