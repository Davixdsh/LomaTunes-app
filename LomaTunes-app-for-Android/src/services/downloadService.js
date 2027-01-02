/**
 * DownloadService - LomaTunes Mobile
  * 
 * Download service with support for:
 * 1. Local InnerTube via the native Android module (preferred)
 * 2. Background downloads
 * 3. Real-time progress
 * 
 * Features:
 * - Audio/video download
 * - Progress control
 * - Download cancellation
 * - Local file management
 */
import * as YtDlpBridge from '../native/YtDlpBridge';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { profileScopedKey } from './profileService';
import { resolveAudioSource } from './audioSourceService';

const isNativeAvailable = YtDlpBridge.isAvailable();
const DOWNLOADS_STORAGE_KEY = '@lomatunes_downloads';

export function isLocalDownloadAvailable() { return isNativeAvailable; }

export async function downloadAudio(url, options = {}) {
  const { formatId = '', filename = '', trackMeta = null } = options;
  if (!isNativeAvailable) return { success: false, code: 'DOWNLOAD_UNAVAILABLE', error: 'Download local ainda não está habilitado.' };
  if (!url) return { success: false, error: 'URL não fornecida' };

  try {
    const cleanAudioUrl = (await resolveAudioSource({ ...trackMeta, uri: url }))?.uri;
    if (!cleanAudioUrl) return { success: false, error: 'URL de áudio inválida.' };
    const result = await YtDlpBridge.downloadAudio(cleanAudioUrl, formatId);
    
    if (result && result.downloadId) {
      await saveDownloadInfo({
        downloadId: result.downloadId, url: cleanAudioUrl, type: 'audio', formatId, filename: filename || result.downloadId, outputPath: result.outputPath, status: 'starting', progress: 0, createdAt: Date.now(),
      });
      return { success: true, downloadId: result.downloadId, outputPath: result.outputPath };
    }
    return { success: false, error: 'Falha ao iniciar download' };
  } catch (error) { return { success: false, error: error.message }; }
}

export async function downloadVideo(url, options = {}) {
  const { formatId = '', filename = '' } = options;
  if (!isNativeAvailable) return { success: false, code: 'DOWNLOAD_UNAVAILABLE', error: 'Download local ainda não está habilitado.' };
  if (!url) return { success: false, error: 'URL não fornecida' };

  try {
    const result = await YtDlpBridge.downloadVideo(url, formatId);
    
    if (result && result.downloadId) {
      await saveDownloadInfo({
        downloadId: result.downloadId, url, type: 'video', formatId, filename: filename || result.downloadId, outputPath: result.outputPath, status: 'starting', progress: 0, createdAt: Date.now(),
      });
      return { success: true, downloadId: result.downloadId, outputPath: result.outputPath };
    }
    return { success: false, error: 'Falha ao iniciar download' };
  } catch (error) { return { success: false, error: error.message }; }
}

export async function cancelDownload(downloadId) {
  if (!isNativeAvailable) return { success: false, error: 'Módulo local não disponível' };
  try {
    const result = await YtDlpBridge.cancelDownload(downloadId);
    await updateDownloadInfo(downloadId, { status: 'cancelled' });
    return { success: true, cancelled: result.cancelled };
  } catch (error) { return { success: false, error: error.message }; }
}

export async function getDownloadProgress(downloadId) {
  if (!isNativeAvailable) return { success: false, error: 'Módulo local não disponível' };
  try { return await YtDlpBridge.getProgress(downloadId); } catch (error) { return { success: false, error: error.message }; }
}

export async function getActiveDownloads() {
  if (!isNativeAvailable) return { success: false, error: 'Módulo local não disponível', downloads: [] };
  try { return await YtDlpBridge.getActiveDownloads(); } catch (error) { return { success: false, error: error.message, downloads: [] }; }
}

export async function getDownloadPath() {
  if (!isNativeAvailable) return null;
  try { return await YtDlpBridge.getDownloadPath(); } catch (error) { return null; }
}

async function saveDownloadInfo(downloadInfo) {
  try {
    const downloads = await getStoredDownloads();
    downloads[downloadInfo.downloadId] = downloadInfo;
    await AsyncStorage.setItem(profileScopedKey(DOWNLOADS_STORAGE_KEY), JSON.stringify(downloads));
  } catch (error) {}
}

async function updateDownloadInfo(downloadId, updates) {
  try {
    const downloads = await getStoredDownloads();
    if (downloads[downloadId]) {
      downloads[downloadId] = { ...downloads[downloadId], ...updates };
      await AsyncStorage.setItem(profileScopedKey(DOWNLOADS_STORAGE_KEY), JSON.stringify(downloads));
    }
  } catch (error) {}
}

async function getStoredDownloads() {
  try { const data = await AsyncStorage.getItem(profileScopedKey(DOWNLOADS_STORAGE_KEY)); return data ? JSON.parse(data) : {}; } catch (error) { return {}; }
}

export async function getDownloadHistory() {
  try {
    const downloads = await getStoredDownloads();
    return { success: true, downloads: Object.values(downloads), count: Object.keys(downloads).length };
  } catch (error) { return { success: false, error: error.message, downloads: [] }; }
}

export async function clearDownloadHistory() {
  try { await AsyncStorage.removeItem(profileScopedKey(DOWNLOADS_STORAGE_KEY)); return { success: true }; } catch (error) { return { success: false, error: error.message }; }
}

export function onDownloadEvent(eventType, callback) {
  if (!isNativeAvailable) return () => {};
  return YtDlpBridge.onDownloadEvent(eventType, callback);
}
export function onDownloadProgress(callback) {
  return onDownloadEvent('downloadProgress', async (progress) => {
    await updateDownloadInfo(progress.downloadId, { progress: progress.progress, status: progress.status, filename: progress.filename });
    callback(progress);
  });
}
export function onDownloadComplete(callback) {
  return onDownloadEvent('downloadComplete', async (complete) => {
    await updateDownloadInfo(complete.downloadId, { status: 'completed', progress: 100, filePath: complete.filePath, completedAt: Date.now() });
    callback(complete);
  });
}
export function onDownloadError(callback) {
  return onDownloadEvent('downloadError', async (error) => {
    await updateDownloadInfo(error.downloadId, { status: 'error', error: error.error });
    callback(error);
  });
}

export default { isLocalDownloadAvailable, downloadAudio, downloadVideo, cancelDownload, getDownloadProgress, getActiveDownloads, getDownloadPath, getDownloadHistory, clearDownloadHistory, onDownloadEvent, onDownloadProgress, onDownloadComplete, onDownloadError };
