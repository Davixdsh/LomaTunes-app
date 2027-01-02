/**
 * CoverCacheService - LomaTunes
 *
 * Hi-res album covers (LRC.RED) in their OWN cache, separate from the
 * lyrics cache: installing a new version clears fetched lyrics but must
 * NOT clear covers (Davi, 2026-12-17). Covers only go away through the
 * explicit "Limpar cache de capas" button in Profile.
 *
 * Entries are keyed by video id and by normalized artist::title, so the
 * Home cards can reuse the cached cover instead of the YouTube thumbnail.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { getVideoId, normalizeName, cleanTitleText, parseArtistFromTrack, cleanArtistName, cleanNormalizedArtistKey } from './artistService';

export const COVER_CACHE_KEY = '@loma_cover_cache_v1';
// Davi, 2026-12-18: cover is YouTube's only for now. The LRC.RED clean
// cover pipeline stays in place behind this switch; flipping it back
// re-enables lookup/remember/fetch everywhere at once.
export const YOUTUBE_COVER_ONLY = true;
// Lyrics cache read once to seed covers saved before this cache existed.
const LYRICS_CACHE_KEYS = ['@loma_lyrics_cache_v3', '@loma_lyrics_cache_v2'];
const MAX_ENTRIES = 1000;

let memoryCache = null;
let loadPromise = null;
const listeners = new Set();

function emit() {
  listeners.forEach((listener) => {
    try { listener(); } catch (_) {}
  });
}

export function onCoverCacheChange(callback) {
  if (typeof callback === 'function') listeners.add(callback);
  return () => listeners.delete(callback);
}

/** Keys under which a track's cover is stored/looked up. */
export function coverKeysForTrack(track, identity = null) {
  const keys = [];
  const videoId = getVideoId(track);
  if (videoId) keys.push(`vid:${videoId}`);
  const parsed = track ? parseArtistFromTrack(track) : null;
  const artist = cleanArtistName(identity?.artist) || cleanArtistName(track?.artist)
    || cleanArtistName(parsed?.artist);
  const title = identity?.title || track?.title || parsed?.title || '';
  const cleanTitle = cleanTitleText(title) || title;
  if (cleanTitle) {
    keys.push(`cover:${normalizeName(artist || 'unknown')}::${normalizeName(cleanTitle)}`);
  }
  return keys;
}

async function loadCache() {
  if (memoryCache) return memoryCache;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const raw = await AsyncStorage.getItem(COVER_CACHE_KEY);
      memoryCache = raw ? JSON.parse(raw) : {};
      if (!memoryCache || typeof memoryCache !== 'object') memoryCache = {};
    } catch (_) {
      memoryCache = {};
    }
    // Alias migration, covers are NEVER cleared here: entries keyed by
    // a contaminated artist ("cover:musica stray kids::...") are
    // copied to the cleaned key, originals kept, existing cleaned
    // entries win.
    let migrated = false;
    for (const [key, entry] of Object.entries(memoryCache)) {
      const match = key.match(/^cover:(.+?)::(.*)$/);
      if (!match) continue;
      const cleanKey = `cover:${cleanNormalizedArtistKey(match[1]) || 'unknown'}::${match[2]}`;
      if (cleanKey === key || memoryCache[cleanKey]) continue;
      memoryCache[cleanKey] = entry;
      migrated = true;
    }
    if (migrated) persistCache().catch(() => {});
    // Seed from covers already sitting in the lyrics cache so Home benefits
    // immediately, before any new lyrics search runs.
    if (!Object.keys(memoryCache).length) {
      try {
        let rawLyrics = null;
        for (const key of LYRICS_CACHE_KEYS) {
          rawLyrics = await AsyncStorage.getItem(key);
          if (rawLyrics) break;
        }
        const lyrics = rawLyrics ? JSON.parse(rawLyrics) : null;
        let seeded = 0;
        Object.values(lyrics || {}).forEach((entry) => {
          const value = entry?.value;
          const url = value?.coverUrl || value?.cover?.url;
          if (!url || !value?.queriedTitle) return;
          const key = `cover:${normalizeName(cleanArtistName(value.queriedArtist) || 'unknown')}::${normalizeName(value.queriedTitle)}`;
          memoryCache[key] = { url, savedAt: entry.savedAt || Date.now(), source: 'lrc.red' };
          seeded += 1;
        });
        if (seeded) persistCache().catch(() => {});
      } catch (_) {}
    }
    return memoryCache;
  })();
  try {
    return await loadPromise;
  } finally {
    loadPromise = null;
  }
}

async function persistCache() {
  try {
    if (!memoryCache) return;
    const entries = Object.entries(memoryCache);
    if (entries.length > MAX_ENTRIES) {
      entries.sort((a, b) => (a[1].savedAt || 0) - (b[1].savedAt || 0));
      memoryCache = Object.fromEntries(entries.slice(-MAX_ENTRIES));
    }
    await AsyncStorage.setItem(COVER_CACHE_KEY, JSON.stringify(memoryCache));
  } catch (_) {}
}

/** Load the cover cache into memory (Home/TopTabBar call this on mount). */
export async function warmCoverCache() {
  await loadCache();
  emit();
  return memoryCache;
}

/** Synchronous lookup for rendering; null until warmCoverCache resolved. */
export function getCachedCoverUrl(track, identity = null) {
  if (YOUTUBE_COVER_ONLY) return null;
  if (!memoryCache || !track) return null;
  for (const key of coverKeysForTrack(track, identity)) {
    const url = memoryCache[key]?.url;
    if (url) return url;
  }
  return null;
}

/** Remember a validated hi-res cover for a track. Never throws. */
export async function rememberCover(track, cover, identity = null) {
  if (YOUTUBE_COVER_ONLY) return false;
  const url = typeof cover === 'string' ? cover : cover?.url;
  if (!track || !url) return false;
  await loadCache();
  const keys = coverKeysForTrack(track, identity);
  if (!keys.length) return false;
  let changed = false;
  keys.forEach((key) => {
    if (memoryCache[key]?.url !== url) {
      memoryCache[key] = { url, savedAt: Date.now(), source: cover?.source || 'lrc.red' };
      changed = true;
    }
  });
  if (changed) {
    persistCache().catch(() => {});
    emit();
  }
  return changed;
}

/** Same cached LRC.RED cover at a smaller rendition for lists/circles. */
export function sizedCoverUrl(url, size = 500) {
  if (!url) return url;
  return String(url).replace(/([?&]size=)\d+/, `$1${size}`);
}

/** Explicit user action only: the version-update clear never touches this. */
export async function clearCoverCache() {
  await loadCache();
  const removed = Object.keys(memoryCache || {}).length;
  memoryCache = {};
  await AsyncStorage.removeItem(COVER_CACHE_KEY);
  emit();
  return { success: true, removed };
}

export default {
  COVER_CACHE_KEY,
  YOUTUBE_COVER_ONLY,
  coverKeysForTrack,
  warmCoverCache,
  getCachedCoverUrl,
  rememberCover,
  clearCoverCache,
  sizedCoverUrl,
  onCoverCacheChange,
};
