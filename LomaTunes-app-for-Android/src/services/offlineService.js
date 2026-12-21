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
import { officialAudioCounterpart } from '../utils/counterpartSync';
import {
  profileScopedKey, profileScopedKeyFor, getActiveProfileId,
  loadProfiles, onProfileChange,
} from './profileService';
import { listLocalPlaylists, getLocalPlaylistTracks } from './playlistStore';
import { logEvent } from './diagnosticsService';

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
  // The caller sees a failed write (a download whose registry never
  // reached disk must not report success); the chain itself recovers
  // so the next write is not poisoned by this one.
  const write = writeChain.catch(() => {})
    .then(() => AsyncStorage.setItem(key, snapshot));
  writeChain = write.catch(() => {});
  return write;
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
 * a real request). Returns the entry plus why a gap stayed open, so
 * the UI never calls an incomplete download a complete success. */
async function fillEntryGaps(track, entry) {
  let changed = false;
  let lyricsError = null;
  let artworkError = null;
  if (!entry.lyrics) {
    const lyrics = await fetchLyricsForTrack(track)
      .then(result => (result?.ok ? result.data : null))
      .catch(() => null);
    if (lyrics) { entry.lyrics = lyrics; changed = true; }
    else lyricsError = 'Não foi possível salvar a letra agora.';
  }
  if (!entry.artworkPath && entry.filePath) {
    const cover = offlineCoverUrl(track);
    if (cover) {
      const result = await YtDlpBridge.downloadOfflineArtwork(entry.filePath, cover)
        .catch(() => null);
      if (result?.artworkPath) { entry.artworkPath = result.artworkPath; changed = true; }
      else artworkError = result?.error || result?.artworkError?.error
        || 'Não foi possível salvar a capa agora.';
    } else {
      artworkError = 'A música não tem capa para baixar.';
    }
  }
  if (changed) {
    const registry = await loadRegistry();
    registry[entry.key] = entry;
    await persistRegistry();
    emitOfflineChange();
  }
  return { entry, lyricsError, artworkError };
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
  if (options.controller?.cancelled) {
    return { success: false, cancelled: true, error: 'Download cancelado.' };
  }

  // Davi's rule (2026-12-20): never search/identify another audio
  // version. A Músicas/Home/queue track already IS the studio ATV,
  // so the download extracts this very videoId. A videoclip (OMV)
  // goes back to audio only through its official counterpart; with
  // no counterpart it downloads its own audio stream -- still no
  // title/artist search, no identification delay, no wrong version.
  const primaryType = String(track.musicVideoType || track.videoType || '');
  const audioCounterpart = primaryType.endsWith('_OMV')
    ? officialAudioCounterpart(track) : null;
  const downloadVideoId = audioCounterpart?.videoId
    || getVideoId(track) || track.videoId || track.id || null;
  const url = downloadVideoId && /^[A-Za-z0-9_-]{11}$/.test(String(downloadVideoId))
    ? `https://www.youtube.com/watch?v=${downloadVideoId}`
    : track.uri;
  const downloadSource = audioCounterpart ? 'counterpart'
    : primaryType.endsWith('_OMV') ? 'selected-omv' : 'selected-atv';
  if (!url || !/^https?:\/\//i.test(url)) {
    return { success: false, error: 'Faixa sem endereço para download.' };
  }

  // An existing registry entry is NOT proof: the file may be missing
  // or truncated (the old shortcut marked it downloaded anyway).
  // Always go through Python, which reuses a validated file on disk
  // instantly and really re-downloads a missing/invalid one.
  logEvent('CACHE', 'Download offline iniciado', {
    detail: { key, alreadyRegistered: !!existing?.filePath, downloadSource },
  });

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
  // beside the dedicated download lane/thread. Percent is monotonic
  // even when a retry restarts the byte count.
  let maxPercent = 0;
  while (!settled) {
    if (options.controller?.cancelled) requestCancel();
    const status = await YtDlpBridge.offlineDownloadStatus(downloadId)
      .catch(() => null);
    if (status && !settled) {
      maxPercent = Math.max(maxPercent,
        Math.max(0, Math.min(100, Math.round(Number(status.percent) || 0))));
      options.onProgress?.({
        percent: maxPercent,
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
  if (!result?.success || !result.filePath || !(Number(result.fileSize) > 0)) {
    if (result?.cancelled || cancelRequested) {
      logEvent('CACHE', 'Download offline cancelado', {
        level: 'warn', detail: { key },
      });
      return { success: false, cancelled: true, error: 'Download cancelado.' };
    }
    // Python proved there is no validated audio file: a stale
    // registry entry must not keep claiming this song is downloaded.
    if (existing?.filePath) {
      const registry = await loadRegistry();
      if (registry[key]?.filePath === existing.filePath) {
        delete registry[key];
        await persistRegistry().catch(() => {});
        emitOfflineChange();
      }
    }
    const error = result?.success
      ? 'O áudio não foi salvo no aparelho. Tente baixar de novo.'
      : (result?.error || 'Falha ao baixar a música.');
    logEvent('CACHE', 'Download offline falhou', {
      level: 'error',
      detail: {
        key, code: result?.code || null, stage: result?.stage || null,
        artworkSaved: !!result?.artworkPath,
      },
    });
    return {
      success: false, error, code: result?.code || 'OFFLINE_AUDIO_MISSING',
      stage: result?.stage || null,
    };
  }
  options.onProgress?.({ percent: 100, status: 'downloaded' });

  // Lyrics ran in parallel the whole download; cap the extra wait
  // so a slow lyrics provider cannot hold a finished audio hostage
  // (the gap warning + safe retry cover the rest).
  const lyricsWaitStarted = Date.now();
  const lyrics = await Promise.race([
    lyricsPromise,
    new Promise(resolve => { const t = setTimeout(() => resolve(null), 10000); t?.unref?.(); }),
  ]);
  const lyricsWaitMs = Date.now() - lyricsWaitStarted;
  const entry = {
    key,
    filePath: result.filePath,
    artworkPath: result.artworkPath || null,
    ext: result.ext || 'm4a',
    fileSize: result.fileSize || 0,
    downloadedAt: existing?.downloadedAt || Date.now(),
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
    lyrics: lyrics || existing?.lyrics || null,
  };
  const registry = await loadRegistry();
  const previous = registry[key];
  registry[key] = entry;
  try {
    await persistRegistry();
  } catch (_) {
    if (previous) registry[key] = previous; else delete registry[key];
    logEvent('CACHE', 'Download offline sem registro salvo', {
      level: 'error', detail: { key, code: 'OFFLINE_REGISTRY_WRITE_ERROR' },
    });
    return {
      success: false, code: 'OFFLINE_REGISTRY_WRITE_ERROR',
      error: 'O áudio baixou, mas não foi possível salvar o registro no aparelho. Tente de novo.',
    };
  }
  emitOfflineChange();
  // Cover/lyrics still missing: one more try now that the audio is
  // safe. A remaining gap is a visible warning with a safe retry
  // (tapping Baixar again fills only the gap), never a silent
  // "complete" success.
  let artworkError = result.artworkError?.error || null;
  let lyricsError = entry.lyrics ? null : 'Não foi possível salvar a letra agora.';
  if (!entry.artworkPath || !entry.lyrics) {
    const filled = await fillEntryGaps(track, entry).catch(() => null);
    if (filled) {
      artworkError = entry.artworkPath ? null : filled.artworkError;
      lyricsError = entry.lyrics ? null : filled.lyricsError;
    }
  }
  const warnings = [artworkError, lyricsError].filter(Boolean);
  logEvent('CACHE', warnings.length
    ? 'Download offline salvo com aviso' : 'Download offline concluído', {
    level: warnings.length ? 'warn' : 'success',
    detail: {
      key, fileSize: entry.fileSize, fromCache: result.fromCache === true,
      artworkSaved: !!entry.artworkPath, lyricsSaved: !!entry.lyrics,
      downloadAttempts: result.downloadAttempts || null,
      extractionMs: result.timings?.extractionMs ?? null,
      cdnDownloadMs: result.timings?.cdnDownloadMs ?? null,
      artworkMs: result.timings?.artworkMs ?? null,
      pythonTotalMs: result.timings?.totalMs ?? null,
      lyricsWaitMs,
    },
  });
  return {
    success: true, entry,
    alreadyDownloaded: !!(existing?.filePath && result.fromCache),
    complete: warnings.length === 0,
    warnings,
    warning: warnings.length
      ? `Áudio baixado, mas ${warnings.join(' ')} Toque em Baixar de novo para tentar completar.`
      : null,
  };
}

/**
 * Download the chosen playlist tracks one by one (never parallel: one
 * extraction at a time keeps playback responsive), reporting the
 * current song's percent. Cancelling stops the batch: the song in
 * progress loses its partial file and the rest never start.
 */
export async function downloadTracksOffline(tracks, onProgress, controller) {
  const list = (tracks || []).filter(Boolean);
  const results = { downloaded: 0, skipped: 0, failed: [], warnings: [], cancelled: false };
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
    if (result.success && result.warning) {
      results.warnings.push({ track, warning: result.warning });
    }
    // Not an else of the warning check: a plain success without a
    // warning was also counted as failed (Davi's 31-track playlist
    // reported "29 baixadas · 31 falharam").
    if (!result.success) {
      results.failed.push({ track, error: result.error });
    }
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
  try {
    await persistRegistry();
  } catch (_) {
    registry[key] = entry;
    return {
      success: false, removed: false,
      error: 'Não foi possível atualizar o registro de downloads.',
    };
  }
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
      artworkUrl: entry.track.artworkUrl
        || (entry.artworkPath ? fileUriForPath(entry.artworkPath) : null),
      artworkFallbackUrl: entry.artworkPath
        ? fileUriForPath(entry.artworkPath) : null,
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
    artworkUrl: track.artworkUrl
      || (entry.artworkPath ? fileUriForPath(entry.artworkPath) : null),
    artworkFallbackUrl: entry.artworkPath
      ? fileUriForPath(entry.artworkPath) : null,
  });
}

/** Downloaded songs of the active profile: count and total bytes. */
export async function getOfflineUsage() {
  const registry = await loadRegistry();
  const entries = Object.values(registry).filter(entry => entry?.filePath);
  return {
    count: entries.length,
    bytes: entries.reduce((sum, entry) => sum + (Number(entry.fileSize) || 0), 0),
  };
}

/**
 * Delete every downloaded song of the active profile. Physical files
 * still referenced by another profile stay on disk for that profile.
 */
export async function deleteAllOfflineDownloads() {
  const registry = await loadRegistry();
  const entries = Object.values(registry).filter(entry => entry?.filePath);
  if (!entries.length) return { success: true, removed: 0 };
  for (const key of Object.keys(registry)) delete registry[key];
  await persistRegistry();
  emitOfflineChange();
  const referenced = await pathsReferencedByOtherProfiles();
  const paths = entries.flatMap(entry => [entry.filePath, entry.artworkPath])
    .filter(path => path && !referenced.has(String(path)));
  let filesRemoved = [];
  if (paths.length) {
    const result = await YtDlpBridge.deleteOfflineFiles(paths).catch(() => null);
    filesRemoved = result?.removed || [];
    if (!result || result.success === false) {
      return {
        success: false, removed: entries.length, filesRemoved,
        error: 'Downloads removidos da lista, mas alguns arquivos não puderam ser apagados.',
      };
    }
  }
  return { success: true, removed: entries.length, filesRemoved };
}

export default {
  offlineTrackKey,
  getOfflineEntry,
  getOfflineEntries,
  downloadTrackOffline,
  downloadTracksOffline,
  removeOfflineTrack,
  deleteUnreferencedOfflineFiles,
  getOfflineUsage,
  deleteAllOfflineDownloads,
  getDownloadsPlaylistTracks,
  withOfflineData,
  fileUriForPath,
  offlineCoverUrl,
  onOfflineChange,
};
