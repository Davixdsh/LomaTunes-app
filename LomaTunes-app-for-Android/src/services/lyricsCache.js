/**
 * Local lyrics cache (AsyncStorage). Split from lyricsService; TTLs,
 * alias migration and stale-entry revalidation are unchanged, and the
 * storage key is versioned when the provider hierarchy changes. The
 * cache is disposable and shared between profiles.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { cleanArtistName, cleanNormalizedArtistKey } from './artistService';
import { parseTtmlTime, isQqOrigin } from './lyricsEngine';

// v4: provider hierarchy corrected (Davi, 2026-12-29: LyricsPlus >
// LRC.RED > Better Lyrics > LiriQo > LRCLIB, granularity first);
// entries cached under the old LRCLIB-before-LiriQo order would keep
// serving the previous winner for the 30-day TTL. The cache is
// disposable; approved lyrics live elsewhere.
const STORAGE_KEY = '@loma_lyrics_cache_v4';
const CACHE_MAX_ENTRIES = 400;
const HIT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// 1. Negative cache reduced to 15 minutes (it was too long before)
const MISS_TTL_MS = 15 * 60 * 1000;

let memoryCache = null;
let loadPromise = null;

// ---------------------------------------------------------------------------
// Cache (AsyncStorage)
// ---------------------------------------------------------------------------

export async function loadCache() {
  if (memoryCache) return memoryCache;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const raw = await AsyncStorage.getItem(STORAGE_KEY);
      memoryCache = raw ? JSON.parse(raw) : {};
      if (!memoryCache || typeof memoryCache !== 'object') memoryCache = {};
    } catch (error) {
      console.warn('[LyricsService] Falha ao ler cache local:', error?.message);
      memoryCache = {};
    }
    // Alias migration: entries cached under a contaminated artist key
    // ("lrc:musica stray kids::...") are COPIED to the cleaned key so
    // the fixed lookup finds them; the original entry is kept (a real
    // artist literally named "Music X" keeps its own key) and nothing
    // is deleted. An existing cleaned entry always wins.
    let migrated = false;
    for (const [key, entry] of Object.entries(memoryCache)) {
      const match = key.match(/^lrc:(.+?)::(.*)$/);
      if (!match) continue;
      const cleanKey = `lrc:${cleanNormalizedArtistKey(match[1]) || 'unknown'}::${match[2]}`;
      if (cleanKey === key || memoryCache[cleanKey]) continue;
      const value = entry?.value && typeof entry.value === 'object'
        ? { ...entry.value,
            ...(entry.value.queriedArtist
              ? { queriedArtist: cleanArtistName(entry.value.queriedArtist) } : {}) }
        : entry?.value;
      memoryCache[cleanKey] = { ...entry, value };
      migrated = true;
    }
    if (migrated) persistCache().catch(() => {});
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
    if (entries.length > CACHE_MAX_ENTRIES) {
      entries.sort((a, b) => (a[1].savedAt || 0) - (b[1].savedAt || 0));
      memoryCache = Object.fromEntries(entries.slice(-CACHE_MAX_ENTRIES));
    }
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(memoryCache));
  } catch (error) {
    console.warn('[LyricsService] Falha ao gravar cache local:', error?.message);
  }
}

export function readCache(key) {
  const entry = memoryCache[key];
  if (!entry) return null;
  // Failures are never cached: a miss entry is stale by definition.
  if (entry.found === false) { delete memoryCache[key]; return null; }
  if (Date.now() - (entry.savedAt || 0) > HIT_TTL_MS) {
    delete memoryCache[key];
    return null;
  }
  // Pre-engine entries lack provider/syncLevel/attribution and hid both the
  // source credit and karaoke segments; treat them as a miss.
  const v = entry.value;
  // QQ-origin lyrics cached before Davi's refusal rule (2026-12-29)
  // are invalidated and refetched from the next provider.
  if (v && isQqOrigin(v)) {
    console.log(`[LYRICS] QQ-origin cache entry invalidated provider=${v.provider || ''}`);
    delete memoryCache[key];
    return null;
  }
  if (!v || !v.provider || !v.syncLevel || !v.attribution?.name) {
    delete memoryCache[key];
    return null;
  }
  // TTML entries cached before bare-second times (begin="4.795") were
  // parsed are missing every line before 1:00 (CASE 143 showed lyrics
  // only from the second chorus). The stored payload/metadata still
  // knows the real line count; a shortfall means the cached copy is
  // truncated, so refetch instead of serving it for 30 days. Only the
  // disposable lyrics cache entry goes — user data and manually
  // approved lyrics live elsewhere and are untouched.
  const cachedLines = Array.isArray(v.lines) ? v.lines : [];
  const declaredLines = Number(v.metadata?.lines) || 0;
  let payloadHasEarlierLine = false;
  if (cachedLines.length && typeof v.rawPayload === 'string') {
    const firstCachedMs = (Number(cachedLines[0].time) || 0) * 1000;
    for (const m of v.rawPayload.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/gi)) {
      const begin = m[1].match(/\bbegin\s*=\s*"([^"]*)"/)?.[1];
      const beginMs = parseTtmlTime(begin);
      const hasText = m[2].replace(/<[^>]+>/g, '').trim().length > 0;
      if (hasText && beginMs != null && beginMs < firstCachedMs - 500) {
        payloadHasEarlierLine = true;
        break;
      }
    }
  }
  if (cachedLines.length > 0 && (payloadHasEarlierLine ||
      (typeof v.rawPayload !== 'string' && declaredLines > cachedLines.length))) {
    delete memoryCache[key];
    return null;
  }
  // A line/plain lyric cached while its LRC.RED cover/ISRC was known may be
  // the survivor of a transient LRC.RED failure; revalidate instead of
  // serving it for 30 days when a word/syllable lyric may exist.
  if ((v.syncLevel === 'line' || v.syncLevel === 'plain') &&
      v.provider !== 'lrc.red' && v.provider !== 'lyricsplus' &&
      (v.isrc || v.coverUrl)) {
    delete memoryCache[key];
    return null;
  }
  return entry;
}

export async function clearLyricsCacheEntries() {
  memoryCache = {};
  await AsyncStorage.removeItem(STORAGE_KEY);
  await AsyncStorage.removeItem('@loma_lyrics_cache_v1');
  await AsyncStorage.removeItem('@loma_lyrics_cache_v2');
  await AsyncStorage.removeItem('@loma_lyrics_cache_v3');
  return { success: true };
}

export function writeCache(key, value, found) {
  memoryCache[key] = {
    found: found !== false,
    savedAt: Date.now(),
    value,
  };
  persistCache().catch(() => {});
}

export function invalidateLyricsCacheKey(cacheKey) {
  if (memoryCache) delete memoryCache[cacheKey];
  return true;
}
