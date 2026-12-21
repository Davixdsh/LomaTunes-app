/**
 * CacheMaintenanceService - LomaTunes Mobile
 *
 * Smart management of temporary media file storage
 * (the app's audio_cache / video_cache):
 *
 *  - Registry of each downloaded file with { videoId, type, filePath, fileSize,
 *    dateDownload, ultimoUso, usado, emReproducao }.
 *  - Used files that go 3 DAYS without new use are removed.
 *  - Preloaded versions NEVER used (e.g. video downloaded but the
 *    user only listened to the audio) become candidates when the track leaves
 *    the current preload window and are removed after a safety period.
 *  - NEVER removes: a file playing, being downloaded/prepared, or belonging
 *    to the current window (current track + next 3 + previous 2).
 *  - Cleanup runs in the background and never interrupts playback:
 *    deletion is done by the native module in a queue that does NOT cancel
 *    the ongoing download.
 *
 * Cleanup touches ONLY the temporary media cache (audio_cache /
 * video_cache folders). No permanent user data (playlists, history,
 * favorites) is touched.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { getVideoId } from './artistService';
import * as YtDlpBridge from '../native/YtDlpBridge';
// Lazy import to protect resolved Topic audio files
let _audioSourceCache = null;
function getCachedAudioSourceSafe(track) {
  try {
    if (!_audioSourceCache) {
      // eslint-disable-next-line global-require
      _audioSourceCache = require('./audioSourceService');
    }
    if (_audioSourceCache?.getCachedAudioSource) return _audioSourceCache.getCachedAudioSource(track);
  } catch (_) {}
  return null;
}

const REGISTRY_KEY = '@loma_cache_registry_v1';
// Maximum time without use for a file that HAS been used (3 days).
const EXPIRY_MS = 3 * 24 * 60 * 60 * 1000;
// Safety delay before removing a preloaded, never-used version after
// the track left the window (avoids delete/re-download on fast navigation).
const UNUSED_GRACE_MS = 60 * 60 * 1000;
// With no known window (e.g. app opening), unused versions are only
// removed after a much longer period — they never hinder the next choice.
const UNUSED_NO_WINDOW_MS = 24 * 60 * 60 * 1000;
const WINDOW_BACK = 2;
const WINDOW_AHEAD = 3;

let memoryRegistry = null;
let loadPromise = null;

// ---------------------------------------------------------------------------
// Persistence (AsyncStorage, a single bucket)
// ---------------------------------------------------------------------------

async function loadRegistry() {
  if (memoryRegistry) return memoryRegistry;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const raw = await AsyncStorage.getItem(REGISTRY_KEY);
      memoryRegistry = raw ? JSON.parse(raw) : {};
    } catch (error) {
      console.warn('[CACHE] Falha ao ler registro de arquivos:', error?.message);
      memoryRegistry = {};
    }
    return memoryRegistry;
  })();
  try {
    return await loadPromise;
  } finally {
    loadPromise = null;
  }
}

async function persistRegistry() {
  try {
    if (memoryRegistry) {
      await AsyncStorage.setItem(REGISTRY_KEY, JSON.stringify(memoryRegistry));
    }
  } catch (error) {
    console.warn('[CACHE] Falha ao gravar registro de arquivos:', error?.message);
  }
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/** Short deterministic hash for URLs without a videoId (mirrors the Python fallback). */
function shortHash(value) {
  let hash = 0x811c9dc5;
  const text = String(value || '');
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function mediaIdFor(urlOrTrack) {
  if (!urlOrTrack) return null;
  const id = getVideoId(urlOrTrack);
  if (id) return id;
  const rawUrl = typeof urlOrTrack === 'string'
    ? urlOrTrack
    : (urlOrTrack.uri || urlOrTrack.id || '');
  if (!rawUrl) return null;
  return `url_${shortHash(rawUrl)}`;
}

function keyFor(urlOrTrack, type) {
  const id = mediaIdFor(urlOrTrack);
  if (!id) return null;
  return `${type}:${id}`;
}

function findEntryByPath(filePath) {
  if (!filePath || !memoryRegistry) return null;
  const values = Object.values(memoryRegistry);
  for (let index = 0; index < values.length; index += 1) {
    if (values[index]?.filePath === filePath) return values[index];
  }
  return null;
}

// ---------------------------------------------------------------------------
// Registry / use API
// ---------------------------------------------------------------------------

/**
 * Register (or update) a newly prepared cache file. Never throws.
 */
export async function registerDownloadedFile({ url, type, filePath, fileSize } = {}) {
  const mediaType = type === 'video' ? 'video' : 'audio';
  const key = keyFor(url, mediaType);
  if (!key || !filePath) return null;
  await loadRegistry();
  const previous = memoryRegistry[key];
  const now = Date.now();
  memoryRegistry[key] = {
    key,
    videoId: mediaIdFor(url),
    type: mediaType,
    filePath,
    fileSize: Number(fileSize) || 0,
    // Only the first time is a "download"; re-registrations keep prior use.
    dateDownload: previous?.dateDownload || now,
    ultimoUso: previous?.usado ? (previous.ultimoUso || now) : now,
    usado: previous?.usado === true,
    emReproducao: previous?.emReproducao === true,
  };
  persistRegistry().catch(() => {});
  return memoryRegistry[key];
}

/** Mark the file as actually USED in playback. */
export async function markMediaUsed({ filePath, url, type } = {}) {
  await loadRegistry();
  let entry = null;
  if (filePath) entry = findEntryByPath(filePath);
  if (!entry && url) {
    const key = keyFor(url, type);
    if (key) entry = memoryRegistry[key] || null;
  }
  if (!entry) return false;
  const now = Date.now();
  entry.usado = true;
  entry.ultimoUso = now;
  entry.emReproducao = true;
  persistRegistry().catch(() => {});
  return true;
}

/** Mark a file as playing (protected from cleanup). */
export async function markInUse({ filePath, url, type } = {}) {
  await loadRegistry();
  let entry = null;
  if (filePath) entry = findEntryByPath(filePath);
  if (!entry && url) {
    const key = keyFor(url, type);
    if (key) entry = memoryRegistry[key] || null;
  }
  if (!entry) return false;
  entry.emReproducao = true;
  persistRegistry().catch(() => {});
  return true;
}

/** Release protection for a file that is no longer playing. */
export async function releaseInUse({ filePath, url, type } = {}) {
  await loadRegistry();
  let entry = null;
  if (filePath) entry = findEntryByPath(filePath);
  if (!entry && url) {
    const key = keyFor(url, type);
    if (key) entry = memoryRegistry[key] || null;
  }
  if (!entry) return false;
  entry.emReproducao = false;
  persistRegistry().catch(() => {});
  return true;
}

/** Remove a file from the registry (after deletion is confirmed). */
async function dropRegistryEntry(entry) {
  if (!entry || !memoryRegistry) return;
  delete memoryRegistry[entry.key];
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

function keyForTrack(track) {
  if (!track) return null;
  const uri = track.uri || track.id || (typeof track === 'string' ? track : '');
  if (!uri) return null;
  const id = mediaIdFor(uri);
  if (!id) return null;
  return { audio: `audio:${id}`, video: `video:${id}` };
}

/**
 * Run a background cache check/cleanup.
 *
 * options:
 *  - windowTracks: current queue (to protect current track + next 3 + previous 2)
 *  - windowIndex: index of the playing track in the queue
 *  - readyKeys / downloadingKeys: media keys ready/being downloaded
 *    (e.g. prefetchService states — never remove something being prepared)
 *  - inUsePaths: paths in use by the player right now
 *
 * Returns { removed, freedBytes }. Never throws.
 */
export async function runCacheCleanup(options = {}) {
  const {
    windowTracks = [],
    windowIndex = 0,
    readyKeys = [],
    downloadingKeys = [],
    inUsePaths = [],
    hasWindow = true,
  } = options || {};
  try {
    await loadRegistry();
    if (!memoryRegistry || !Object.keys(memoryRegistry).length) {
      return { removed: 0, freedBytes: 0 };
    }

    console.log('[CACHE] Verificando arquivos antigos...');

    // 1) Protections: current window, prefetch states and files in use.
    const protectedKeys = new Set();
    (readyKeys || []).forEach((key) => key && protectedKeys.add(key));
    (downloadingKeys || []).forEach((key) => key && protectedKeys.add(key));

    if (hasWindow && Array.isArray(windowTracks)) {
      const index = Math.max(0, Number(windowIndex) || 0);
      for (
        let offset = Math.max(0, index - WINDOW_BACK);
        offset <= index + WINDOW_AHEAD && offset < windowTracks.length;
        offset += 1
      ) {
        const track = windowTracks[offset];
        const keys = keyForTrack(track);
        if (keys) {
          protectedKeys.add(keys.audio);
          protectedKeys.add(keys.video);
        }
        // Also protect the resolved Topic AUDIO file for the track
        // (when audio mode uses an official version different from the music video).
        try {
          const resolved = track ? getCachedAudioSourceSafe(track) : null;
          if (resolved && resolved.videoId && !resolved.fallback) {
            const topicKey = `audio:${resolved.videoId}`;
            protectedKeys.add(topicKey);
          }
          // Fallback: if the registry already contains a file for this track but
          // with a Topic id, protect any entry whose filePath contains the
          // already-registered Topic id (avoids deleting before the window advances).
        } catch (_) {}
      }
    }

    const inUse = new Set((inUsePaths || []).filter(Boolean));

    // 2) Decide what to remove.
    const now = Date.now();
    const unusedGrace = hasWindow ? UNUSED_GRACE_MS : UNUSED_NO_WINDOW_MS;
    const toRemove = [];
    Object.values(memoryRegistry).forEach((entry) => {
      if (!entry || !entry.key || !entry.filePath) return;
      // Never remove media that is playing or will still be needed.
      if (entry.emReproducao === true) return;
      if (inUse.has(entry.filePath)) return;
      if (protectedKeys.has(entry.key)) return;

      const unusedSince = entry.usado === true
        ? (entry.ultimoUso || entry.dateDownload || now)
        : (entry.dateDownload || now);

      if (entry.usado === true) {
        // Used: expires after 3 days without use.
        if (now - unusedSince > EXPIRY_MS) {
          toRemove.push(entry);
          console.log(`[CACHE] Arquivo expirado (${entry.type}): ${entry.filePath}`);
        }
      } else {
        // Preloaded and never used: candidate after leaving the window.
        if (now - unusedSince > unusedGrace) {
          toRemove.push(entry);
          console.log(`[CACHE] Versão não utilizada (${entry.type}): ${entry.filePath}`);
        }
      }
    });

    if (!toRemove.length) {
      console.log('[CACHE] Limpeza concluída (nada a remover).');
      return { removed: 0, freedBytes: 0 };
    }

    // 3) Delete the files via the native module (queue that does not cancel downloads).
    if (!YtDlpBridge.isAvailable()) {
      console.log('[CACHE] Módulo local indisponível; nada foi removido.');
      return { removed: 0, freedBytes: 0 };
    }
    const paths = toRemove.map((entry) => entry.filePath);
    let removed = [];
    try {
      const result = await YtDlpBridge.cleanupCacheFiles(paths);
      removed = Array.isArray(result?.removed) ? result.removed : [];
    } catch (error) {
      console.warn('[CACHE] Falha ao remover arquivos:', error?.message);
      return { removed: 0, freedBytes: 0 };
    }

    // 4) Update the registry only for files confirmed removed.
    let freedBytes = 0;
    const removedSet = new Set(removed);
    toRemove.forEach((entry) => {
      if (removedSet.has(entry.filePath)) {
        freedBytes += Number(entry.fileSize) || 0;
        delete memoryRegistry[entry.key];
      }
    });
    await persistRegistry();
    console.log(
      `[CACHE] Limpeza concluída: ${removed.length} arquivo(s) removidos, ` +
      `${Math.round(freedBytes / (1024 * 1024))} MB liberados.`
    );
    return { removed: removed.length, freedBytes };
  } catch (error) {
    console.warn('[CACHE] Erro na verificação de cache:', error?.message);
    return { removed: 0, freedBytes: 0 };
  }
}

/** Quick check when opening the app (3-day expiration only). */
export async function startupCacheCheck() {
  return runCacheCleanup({
    hasWindow: false,
    windowTracks: [],
    readyKeys: [],
    downloadingKeys: [],
    inUsePaths: [],
  });
}

/** Remove a file's registry entry (called when the download fails/is deleted). */
export async function forgetDownloadedFile({ filePath } = {}) {
  if (!filePath) return false;
  await loadRegistry();
  const entry = findEntryByPath(filePath);
  if (!entry) return false;
  await dropRegistryEntry(entry);
  await persistRegistry();
  return true;
}

/** Clear ONLY one media cache type ('audio' | 'video'). Registered files of
 * that type are deleted via the native bridge; the other type, playlists,
 * favorites, history and user downloads are untouched. */
export async function clearMediaCache(type) {
  const mediaType = type === 'video' ? 'video' : 'audio';
  if (mediaType === 'video') {
    // Clearing videoclipes also drops the in-memory clip resolution
    // and the search cache, so a clip resolved/searched under a
    // contaminated artist cannot survive the clear. Lazy requires:
    // audioSourceService imports searchService, and a static cycle
    // through here would break module loading.
    try { require('./audioSourceService').clearAudioSourceCache(); } catch (_) {}
    try { require('./searchService').clearSearchCache(); } catch (_) {}
    try { require('./prefetchService').clearAllPrefetchStates(); } catch (_) {}
  }
  await loadRegistry();
  const entries = Object.values(memoryRegistry || {}).filter(e => e?.type === mediaType && e.filePath && e.emReproducao !== true);
  if (!entries.length) return { success: true, removed: 0, freedBytes: 0 };
  if (!YtDlpBridge.isAvailable()) return { success: false, error: 'Limpeza indisponível neste build.' };
  const result = await YtDlpBridge.cleanupCacheFiles(entries.map(e => e.filePath));
  const removed = new Set(Array.isArray(result?.removed) ? result.removed : []);
  let freedBytes = 0;
  entries.forEach(e => { if (removed.has(e.filePath)) { freedBytes += Number(e.fileSize) || 0; delete memoryRegistry[e.key]; } });
  await persistRegistry();
  return { success: true, removed: removed.size, freedBytes };
}

export async function mediaCacheStats() {
  await loadRegistry();
  const stats = { audio: { files: 0, bytes: 0 }, video: { files: 0, bytes: 0 } };
  Object.values(memoryRegistry || {}).forEach(e => {
    if (stats[e?.type]) { stats[e.type].files += 1; stats[e.type].bytes += Number(e.fileSize) || 0; }
  });
  return stats;
}

export default {
  clearMediaCache,
  mediaCacheStats,
  registerDownloadedFile,
  markMediaUsed,
  markInUse,
  releaseInUse,
  runCacheCleanup,
  startupCacheCheck,
  forgetDownloadedFile,
};
