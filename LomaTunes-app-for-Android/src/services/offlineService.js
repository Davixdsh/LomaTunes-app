/**
 * OfflineService - LomaTunes
 *
 * User-chosen offline downloads (playlist page): the audio file and its
 * cover are saved on the device by the Python side (filesDir/offline on
 * Android, %LOCALAPPDATA%\LomaTunes\offline on Windows) and the lyrics
 * are fetched into the lyrics cache plus a snapshot in this registry, so
 * a downloaded song plays with cover and lyrics with no internet.
 *
 * This registry is USER DATA, not cache: it is not in the update
 * cache-clear allowlist and cache maintenance never touches the offline
 * directory.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as YtDlpBridge from '../native/YtDlpBridge';
import { fetchLyricsForTrack } from './lyricsService';
import { getVideoId, cleanArtistName, cleanTrackArtistFields } from './artistService';
import { resolveAudioSource } from './audioSourceService';
import { profileScopedKey, onProfileChange } from './profileService';

const STORAGE_KEY = '@lomatunes_offline_v1';
let registryCache = null;
let registryProfileKey = null;
onProfileChange(() => { registryCache = null; registryProfileKey = null; });
let writeChain = Promise.resolve();

export function resetOfflineMemory() { registryCache = null; registryProfileKey = null; }

export function offlineTrackKey(track) {
  if (!track) return null;
  const videoId = getVideoId(track) || track.videoId || track.id;
  if (videoId && /^[A-Za-z0-9_-]{6,}$/.test(String(videoId))) return `vid:${videoId}`;
  if (track.uri) return `uri:${track.uri}`;
  return null;
}

async function loadRegistry() {
  const key = profileScopedKey(STORAGE_KEY);
  if (registryCache && registryProfileKey === key) return registryCache;
  registryProfileKey = key;
  try {
    const raw = await AsyncStorage.getItem(key);
    registryCache = raw ? JSON.parse(raw) : {};
    if (!registryCache || typeof registryCache !== 'object') registryCache = {};
  } catch (_) {
    registryCache = {};
  }
  // Offline entries saved by older builds can carry a contaminated
  // artist; clean on read (files/lyrics snapshots are untouched).
  for (const entry of Object.values(registryCache)) {
    if (entry?.track && typeof entry.track === 'object') {
      entry.track = cleanTrackArtistFields(entry.track);
    }
  }
  return registryCache;
}

function persistRegistry() {
  const snapshot = JSON.stringify(registryCache || {});
  const key = profileScopedKey(STORAGE_KEY);
  writeChain = writeChain.then(() => AsyncStorage.setItem(key, snapshot)).catch(() => {});
  return writeChain;
}

export async function getOfflineEntry(track) {
  const key = offlineTrackKey(track);
  if (!key) return null;
  const registry = await loadRegistry();
  return registry[key] || null;
}

export async function getOfflineEntries() {
  const registry = await loadRegistry();
  return { ...registry };
}

export function fileUriForPath(path) {
  if (!path) return null;
  if (/^file:\/\//i.test(path)) return path;
  // Windows paths need file:///C:/...; Android absolute paths file:///data/...
  const normalized = String(path).replace(/\\/g, '/');
  return normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
}

/**
 * Download one track for offline: audio file + cover (Python) and lyrics
 * (fetched now, while online, into the lyrics cache + registry snapshot).
 * Lyrics/cover failures never fail the audio download.
 */
export async function downloadTrackOffline(track) {
  const key = offlineTrackKey(track);
  if (!key) return { success: false, error: 'Faixa sem identificação para download.' };
  const existing = await getOfflineEntry(track);
  if (existing?.filePath) return { success: true, entry: existing, alreadyDownloaded: true };

  const resolved = await resolveAudioSource(track).catch(() => null);
  const url = resolved?.uri || track.uri;
  if (!url || !/^https?:\/\//i.test(url)) {
    return { success: false, error: 'Faixa sem endereço para download.' };
  }

  // Lyrics in parallel with the audio download, while there is internet.
  const lyricsPromise = fetchLyricsForTrack(track)
    .then(result => (result?.ok ? result.data : null))
    .catch(() => null);

  const result = await YtDlpBridge.downloadOfflineTrack(url, track.artworkUrl || track.thumbnail || '');
  if (!result?.success || !result.filePath) {
    return { success: false, error: result?.error || 'Falha ao baixar a música.', code: result?.code };
  }

  const lyrics = await lyricsPromise;
  const entry = {
    key,
    filePath: result.filePath,
    artworkPath: result.artworkPath || null,
    ext: result.ext || 'm4a',
    fileSize: result.fileSize || 0,
    downloadedAt: Date.now(),
    track: {
      id: track.id || track.videoId || null,
      videoId: track.videoId || track.id || null,
      uri: track.uri || url,
      title: track.title || '',
      artist: cleanArtistName(track.artist) || cleanArtistName(track.author),
      album: track.album || null,
      duration: track.duration || 0,
      artworkUrl: track.artworkUrl || track.thumbnail || null,
    },
    // Snapshot so lyrics survive even a lyrics-cache clear on update.
    lyrics: lyrics || null,
  };
  const registry = await loadRegistry();
  registry[key] = entry;
  await persistRegistry();
  return { success: true, entry };
}

/**
 * Download the chosen playlist tracks one by one (never parallel: one
 * extraction at a time keeps playback responsive), reporting progress.
 */
export async function downloadTracksOffline(tracks, onProgress) {
  const list = (tracks || []).filter(Boolean);
  const results = { downloaded: 0, skipped: 0, failed: [] };
  for (let index = 0; index < list.length; index += 1) {
    const track = list[index];
    onProgress?.({ index, total: list.length, track, status: 'downloading' });
    const result = await downloadTrackOffline(track).catch(error => ({ success: false, error: error?.message }));
    if (result.success && result.alreadyDownloaded) results.skipped += 1;
    else if (result.success) results.downloaded += 1;
    else results.failed.push({ track, error: result.error });
    onProgress?.({
      index: index + 1,
      total: list.length,
      track,
      status: result.success ? (result.alreadyDownloaded ? 'skipped' : 'downloaded') : 'failed',
      error: result.error || null,
    });
  }
  return results;
}

/** Track enriched with its offline file/cover when downloaded. */
export async function withOfflineData(track) {
  const entry = await getOfflineEntry(track).catch(() => null);
  if (!entry?.filePath) return cleanTrackArtistFields(track);
  return cleanTrackArtistFields({
    ...track,
    offlineFilePath: entry.filePath,
    offlineArtworkPath: entry.artworkPath || null,
    artworkUrl: entry.artworkPath ? fileUriForPath(entry.artworkPath) : track.artworkUrl,
    artworkFallbackUrl: track.artworkUrl || null,
  });
}

export default {
  offlineTrackKey,
  getOfflineEntry,
  getOfflineEntries,
  downloadTrackOffline,
  downloadTracksOffline,
  withOfflineData,
  fileUriForPath,
};
