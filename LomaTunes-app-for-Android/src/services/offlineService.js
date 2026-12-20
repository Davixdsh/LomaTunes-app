/**
 * OfflineService - LomaTunes
 *
 * User-chosen offline downloads (playlist page and the song menu):
 * the audio file and its cover are saved on the device by the Python
 * side (filesDir/offline on Android, %LOCALAPPDATA%\LomaTunes\offline
 * on Windows) and the lyrics are fetched into the lyrics cache plus a
 * snapshot in this registry, so a downloaded song plays with cover
 * and lyrics with no internet. Lyrics/cover already in cache are
 * reused; missing ones are requested while there is internet, and a
 * lyrics/cover failure never cancels the audio download.
 *
 * The registry is per local profile; the physical file is named by
 * video id, so the same song downloaded by two profiles is ONE file
 * on disk with two registry references. Removing a download (or
 * clearing a profile/app) deletes the file only when no profile
 * registry references it anymore.
 *
 * This registry is USER DATA, not cache: it is not in the update
 * cache-clear allowlist and cache maintenance never touches the
 * offline directory.
 *
 * Downloads that belong to no local playlist surface in the Library
 * as the auto-generated "Downloads" playlist; once the song enters a
 * playlist it leaves Downloads (it is still downloaded).
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as YtDlpBridge from '../native/YtDlpBridge';
import { fetchLyricsForTrack } from './lyricsService';
import { getVideoId, cleanArtistName, cleanTrackArtistFields } from './artistService';
import { resolveAudioSource } from './audioSourceService';
import {
  profileScopedKey, profileScopedKeyFor, getActiveProfileId,
  loadProfiles, onProfileChange,
} from './profileService';
import { listLocalPlaylists, getLocalPlaylistTracks } from './playlistStore';

const STORAGE_KEY = '@lomatunes_offline_v1';
export const DOWNLOADS_PLAYLIST_ID = '__lomatunes_downloads__';
let registryCache = null;
let registryProfileKey = null;
onProfileChange(() => { registryCache = null; registryProfileKey = null; });
let writeChain = Promise.resolve();
const listeners = new Set();

export function resetOfflineMemory() { registryCache = null; registryProfileKey = null; }

export function onOfflineChange(listener) {
  if (typeof listener === 'function') listeners.add(listener);
  return () => listeners.delete(listener);
}

function emitOfflineChange() {
  listeners.forEach(listener => { try { listener(); } catch (_) {} });
}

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

/** Cover to save offline: the track's own YouTube artwork, or the
 * standard YouTube thumbnail for its video id when the track carries
 * none (a request is made either way; an existing cover file on disk
 * is reused by the Python side). */
export function offlineCoverUrl(track) {
  const direct = track?.artworkUrl || track?.thumbnail || null;
  if (direct && /^https?:\/\//i.test(direct)) return direct;
  const videoId = getVideoId(track) || track?.videoId || track?.id;
  if (videoId && /^[A-Za-z0-9_-]{6,}$/.test(String(videoId))) {
    return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  }
  return direct || '';
}

/** Fill missing lyrics/cover of an existing entry (cache first, then
 * a real request). Failures keep the entry as it was. */
async function fillEntryGaps(track, entry) {
  let changed = false;
  if (!entry.lyrics) {
    const lyrics = await fetchLyricsForTrack(track)
      .then(result => (result?.ok ? result.data : null))
      .catch(() => null);
    if (lyrics) { entry.lyrics = lyrics; changed = true; }
  }
  if (!entry.artworkPath && entry.filePath) {
    const cover = offlineCoverUrl(track);
    if (cover) {
      const result = await YtDlpBridge.downloadOfflineArtwork(entry.filePath, cover)
        .catch(() => null);
      if (result?.artworkPath) { entry.artworkPath = result.artworkPath; changed = true; }
    }
  }
  if (changed) {
    const registry = await loadRegistry();
    registry[entry.key] = entry;
    await persistRegistry();
    emitOfflineChange();
  }
  return entry;
}

/**
 * Download one track for offline: audio file + cover (Python) and
 * lyrics (cache or fetched now, while online, into the lyrics cache
 * + registry snapshot). Lyrics/cover failures never fail the audio.
 *
 * options.onProgress({percent, downloaded, total, status}) reports
 * THIS song's percent. options.controller is a plain object the UI
 * keeps: setting controller.cancelled = true (or calling
 * controller.cancelCurrent()) cancels mid-download and Python
 * deletes the partial file.
 */
export async function downloadTrackOffline(track, options = {}) {
  const key = offlineTrackKey(track);
  if (!key) return { success: false, error: 'Faixa sem identificação para download.' };
  const existing = await getOfflineEntry(track);
  if (existing?.filePath) {
    const filled = await fillEntryGaps(track, existing).catch(() => existing);
    options.onProgress?.({ percent: 100, status: 'skipped' });
    return { success: true, entry: filled, alreadyDownloaded: true };
  }
  if (options.controller?.cancelled) {
    return { success: false, cancelled: true, error: 'Download cancelado.' };
  }

  const resolved = await resolveAudioSource(track).catch(() => null);
  const url = resolved?.uri || track.uri;
  if (!url || !/^https?:\/\//i.test(url)) {
    return { success: false, error: 'Faixa sem endereço para download.' };
  }

  // Lyrics in parallel with the audio download, while there is
  // internet: cache hit resolves instantly, a miss is requested.
  const lyricsPromise = fetchLyricsForTrack(track)
    .then(result => (result?.ok ? result.data : null))
    .catch(() => null);

  const downloadId = `offline-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let cancelRequested = false;
  const requestCancel = () => {
    if (cancelRequested) return;
    cancelRequested = true;
    YtDlpBridge.cancelOfflineDownload(downloadId).catch(() => {});
  };
  if (options.controller) options.controller.cancelCurrent = requestCancel;
  if (options.controller?.cancelled) requestCancel();

  const downloadPromise = YtDlpBridge.downloadOfflineTrack(
    url, offlineCoverUrl(track), downloadId);
  let settled = false;
  downloadPromise.then(() => { settled = true; }, () => { settled = true; });
  // Poll this song's percent without blocking anything: status runs
  // on the other catalog worker/thread beside the download.
  while (!settled) {
    if (options.controller?.cancelled) requestCancel();
    const status = await YtDlpBridge.offlineDownloadStatus(downloadId)
      .catch(() => null);
    if (status && !settled) {
      options.onProgress?.({
        percent: Math.max(0, Math.min(100, Math.round(Number(status.percent) || 0))),
        downloaded: Number(status.downloaded) || 0,
        total: Number(status.total) || 0,
        status: status.status || 'downloading',
      });
    }
    if (!settled) await new Promise(resolve => setTimeout(resolve, 250));
  }
  const result = await downloadPromise.catch(error => ({
    success: false, error: error?.message || 'Falha ao baixar a música.',
  }));
  if (options.controller?.cancelCurrent === requestCancel) {
    options.controller.cancelCurrent = null;
  }
  if (!result?.success || !result.filePath) {
    if (result?.cancelled || cancelRequested) {
      return { success: false, cancelled: true, error: 'Download cancelado.' };
    }
    return { success: false, error: result?.error || 'Falha ao baixar a música.', code: result?.code };
  }
  options.onProgress?.({ percent: 100, status: 'downloaded' });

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
  emitOfflineChange();
  // Cover still missing (the parallel request failed): one more try
  // now that the audio is safe; failure keeps the download.
  if (!entry.artworkPath) await fillEntryGaps(track, entry).catch(() => {});
  return { success: true, entry };
}

/**
 * Download the chosen playlist tracks one by one (never parallel: one
 * extraction at a time keeps playback responsive), reporting the
 * current song's percent. Cancelling stops the batch: the song in
 * progress loses its partial file and the rest never start.
 */
export async function downloadTracksOffline(tracks, onProgress, controller) {
  const list = (tracks || []).filter(Boolean);
  const results = { downloaded: 0, skipped: 0, failed: [], cancelled: false };
  for (let index = 0; index < list.length; index += 1) {
    if (controller?.cancelled) { results.cancelled = true; break; }
    const track = list[index];
    onProgress?.({ index, total: list.length, track, status: 'downloading', percent: 0 });
    const result = await downloadTrackOffline(track, {
      controller,
      onProgress: ({ percent }) => onProgress?.({
        index, total: list.length, track, status: 'downloading', percent,
      }),
    }).catch(error => ({ success: false, error: error?.message }));
    if (result.cancelled) {
      results.cancelled = true;
      onProgress?.({ index, total: list.length, track, status: 'cancelled', percent: 0 });
      break;
    }
    if (result.success && result.alreadyDownloaded) results.skipped += 1;
    else if (result.success) results.downloaded += 1;
    else results.failed.push({ track, error: result.error });
    onProgress?.({
      index: index + 1,
      total: list.length,
      track,
      status: result.success ? (result.alreadyDownloaded ? 'skipped' : 'downloaded') : 'failed',
      percent: result.success ? 100 : 0,
      error: result.error || null,
    });
  }
  return results;
}

/** Paths referenced by OTHER profiles' registries (refcount). */
async function pathsReferencedByOtherProfiles() {
  const referenced = new Set();
  const snapshot = await loadProfiles().catch(() => null);
  const activeId = getActiveProfileId();
  for (const profile of snapshot?.profiles || []) {
    if (profile.id === activeId) continue;
    try {
      const raw = await AsyncStorage.getItem(
        profileScopedKeyFor(profile.id, STORAGE_KEY));
      const registry = raw ? JSON.parse(raw) : {};
      for (const entry of Object.values(registry || {})) {
        if (entry?.filePath) referenced.add(String(entry.filePath));
        if (entry?.artworkPath) referenced.add(String(entry.artworkPath));
      }
    } catch (_) {}
  }
  return referenced;
}

/**
 * Remove one download from the active profile. The physical file
 * (and cover) is deleted only when no other profile references it;
 * the same song in another profile keeps playing offline there.
 */
export async function removeOfflineTrack(track) {
  const key = offlineTrackKey(track);
  if (!key) return { success: false, error: 'Faixa sem identificação.' };
  const registry = await loadRegistry();
  const entry = registry[key];
  if (!entry) return { success: true, removed: false };
  delete registry[key];
  await persistRegistry();
  emitOfflineChange();
  const referenced = await pathsReferencedByOtherProfiles();
  const paths = [entry.filePath, entry.artworkPath]
    .filter(path => path && !referenced.has(String(path)));
  let filesRemoved = [];
  if (paths.length) {
    const result = await YtDlpBridge.deleteOfflineFiles(paths).catch(() => null);
    filesRemoved = result?.removed || [];
    if (!result || result.success === false) {
      return {
        success: false, removed: true, filesRemoved,
        error: 'Download removido da lista, mas o arquivo não pôde ser apagado.',
      };
    }
  }
  return { success: true, removed: true, filesRemoved, keptForOtherProfile: paths.length === 0 };
}

/**
 * Orphan sweep for clear-data: delete offline files no profile
 * registry references. `keepProfileIds` are the profiles whose
 * registries survive the clear (empty when clearing the whole app).
 * Only files the Python side lists inside the offline library are
 * candidates, and it re-checks the directory before deleting.
 */
export async function deleteUnreferencedOfflineFiles(keepProfileIds = []) {
  const referenced = new Set();
  for (const profileId of keepProfileIds) {
    try {
      const raw = await AsyncStorage.getItem(
        profileScopedKeyFor(profileId, STORAGE_KEY));
      const registry = raw ? JSON.parse(raw) : {};
      for (const entry of Object.values(registry || {})) {
        if (entry?.filePath) referenced.add(String(entry.filePath));
        if (entry?.artworkPath) referenced.add(String(entry.artworkPath));
      }
    } catch (_) {}
  }
  const listed = await YtDlpBridge.listOfflineFiles().catch(() => null);
  const orphans = (listed?.files || [])
    .filter(path => typeof path === 'string' && !referenced.has(path));
  if (!orphans.length) return { success: true, removed: [] };
  const result = await YtDlpBridge.deleteOfflineFiles(orphans).catch(() => null);
  return {
    success: !!result && result.success !== false,
    removed: result?.removed || [],
    errors: result?.errors || orphans,
  };
}

/**
 * Tracks of the auto-generated Downloads playlist: downloaded songs
 * that belong to no local playlist of this profile. Entering a
 * playlist removes the song from here (the download itself stays).
 */
export async function getDownloadsPlaylistTracks(userId) {
  const registry = await loadRegistry();
  const entries = Object.values(registry).filter(entry => entry?.filePath && entry?.track);
  if (!entries.length) return [];
  const inPlaylist = new Set();
  try {
    const { playlists } = await listLocalPlaylists(userId);
    for (const playlist of playlists || []) {
      const { tracks } = await getLocalPlaylistTracks(userId, playlist.id)
        .catch(() => ({ tracks: [] }));
      for (const track of tracks || []) {
        const key = offlineTrackKey(track);
        if (key) inPlaylist.add(key);
      }
    }
  } catch (_) {}
  return entries
    .filter(entry => !inPlaylist.has(entry.key))
    .sort((a, b) => (b.downloadedAt || 0) - (a.downloadedAt || 0))
    .map(entry => cleanTrackArtistFields({
      ...entry.track,
      offlineFilePath: entry.filePath,
      offlineArtworkPath: entry.artworkPath || null,
      artworkUrl: entry.artworkPath
        ? fileUriForPath(entry.artworkPath) : entry.track.artworkUrl,
      artworkFallbackUrl: entry.track.artworkUrl || null,
    }));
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
  removeOfflineTrack,
  deleteUnreferencedOfflineFiles,
  getDownloadsPlaylistTracks,
  withOfflineData,
  fileUriForPath,
  offlineCoverUrl,
  onOfflineChange,
};
