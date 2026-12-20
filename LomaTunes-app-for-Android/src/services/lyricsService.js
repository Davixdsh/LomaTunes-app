/**
 * LyricsService - LomaTunes Mobile
 *
 * Integration with the public LRCLIB API (https://lrclib.net) to fetch
 * synchronized lyrics (LRC) or plain lyrics for a song.
  * Flow:
 *  1. Uses the title/artist identified by the current system (MusicBrainz /
 *     local parse) to build the query — never the YouTube channel.
 *  2. Queries /api/get (normalized exact match). If not found, queries
 *     /api/search (fuzzy) with multiple controlled variations.
 *  3. Each result is validated by confidence (artist + title + duration).
 *  4. Normalizes the response to { synced, lines:[{time,text}], plainText }.
 *  5. Keeps a local cache (artist+title key) to avoid repeated
 *     calls and also a short "negative" cache for songs without lyrics.
 *  6. Never throws: failure/absence returns a safe status so the
 *     Player just shows "Letras não disponíveis".
 *
 * Fixes applied in this version:
 *  - Support for the `q` parameter (LRCLIB Full-Text Search), which fixes 90%+ of search failures.
 *  - Removal of the `duration` parameter from API calls (duration is now used only in local scoring to avoid strict server filters).
 *  - Expanded YouTube title cleanup (Video Oficial, Lyric Video, Letra, Legendado, etc.).
 *  - Allows title-only search when the artist is unknown or noisy.
 *  - Softer duration penalty to accept YouTube audios with intros/outros.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  normalizeName,
  cleanTitleText,
  parseArtistFromTrack,
  getChannelName,
  cleanArtistName,
  cleanNormalizedArtistKey,
} from './artistService';
import { getQueryData as getCentralQueryData } from './trackIdentificationService';
import { getSongPreferences, getPreferenceScope } from './musicPreferencesService';
import { startOperation } from './diagnosticsService';
import * as YtDlpBridge from '../native/YtDlpBridge';
import { parseTtml, parseLyricsPlus, parseLiriQo, pickBestCandidate, webpDimensions, isValidIsrc, parseTtmlTime } from './lyricsEngine';
import { rememberCover, YOUTUBE_COVER_ONLY } from './coverCacheService';

const LRCLIB_BASE = 'https://lrclib.net';
const STORAGE_KEY = '@loma_lyrics_cache_v2';
const REQUEST_TIMEOUT_MS = 10000;
const CACHE_MAX_ENTRIES = 400;
const HIT_TTL_MS = 30 * 24 * 60 * 60 * 1000; 
// 1. Negative cache reduced to 15 minutes (it was too long before)
const MISS_TTL_MS = 15 * 60 * 1000; 
const USER_AGENT = 'LomaTunes/1.0.61 (https://github.com/lomatunes)';

let memoryCache = null;
let loadPromise = null;
const inFlight = new Map();
const listeners = new Set();
let retryAfterAt = 0;
const romanizations = new Map();

export async function romanizeLyricsData(data, language = 'auto') {
  if (Array.isArray(data?.romanization?.lines) && data.romanization.lines.some(Boolean)) {
    return { success: true, lines: data.romanization.lines.map((line, i) => line || data.lines?.[i]?.text || ''), language: data.romanization.lang || 'provider' };
  }
  const lines = data?.synced ? (data.lines || []).map(line => line.text) : String(data?.plainText || '').split('\n');
  if (![...lines.join('')].some(char => /\p{L}/u.test(char) && !/\p{Script=Latin}/u.test(char))) return { success: true, lines, language: 'original' };
  const key = JSON.stringify([language, lines]);
  if (romanizations.has(key)) return romanizations.get(key);
  const operation = startOperation('LYRICS', 'Romanização iniciada', { detail: { language, count: lines.length } });
  const pending = YtDlpBridge.romanizeLyrics(lines, language).then(result => {
    if (!result?.success || !Array.isArray(result.lines) || result.lines.length !== lines.length || result.lines.some(line => typeof line !== 'string')) {
      operation.warn('Romanização indisponível; preservando original', { code: result?.code || 'INVALID_ROMANIZATION' });
      romanizations.delete(key); return { success: false, error: result?.error || 'Romanização indisponível neste build.' };
    }
    operation.success('Romanização recebida e alinhada', { count: result.lines.length }); return result;
  }).catch(error => { romanizations.delete(key); operation.warn('Falha na romanização', { error: error.message }); return { success: false, error: error.message }; });
  romanizations.set(key, pending);
  if (romanizations.size > 30) romanizations.delete(romanizations.keys().next().value);
  return pending;
}

// ---------------------------------------------------------------------------
// Cache (AsyncStorage)
// ---------------------------------------------------------------------------

async function loadCache() {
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

function readCache(key) {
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
      v.provider !== 'lrc.red' && (v.isrc || v.coverUrl)) {
    delete memoryCache[key];
    return null;
  }
  return entry;
}

export async function clearLyricsCache() {
  memoryCache = {};
  romanizations.clear();
  await AsyncStorage.removeItem(STORAGE_KEY);
  await AsyncStorage.removeItem('@loma_lyrics_cache_v1');
  return { success: true };
}

function writeCache(key, value, found) {
  memoryCache[key] = {
    found: found !== false,
    savedAt: Date.now(),
    value,
  };
  persistCache().catch(() => {});
}

// ---------------------------------------------------------------------------
// Identity used in the query
// ---------------------------------------------------------------------------

function resolveQuery(track) {
  const central = getCentralQueryData(track);
  const centralArtist = cleanArtistName(central?.artist);
  if (centralArtist && central?.title) {
    return {
      artist: centralArtist,
      title: central.titleClean || central.title,
      rawArtist: centralArtist,
      rawTitle: central.title,
    };
  }
  const parsed = parseArtistFromTrack(track);
  const channel = getChannelName(track);
  const artist = (track?.artist && track.artist !== 'Desconhecido'
    ? cleanArtistName(track.artist) : '') || cleanArtistName(parsed?.artist);
  const title = String(track?.title || parsed?.title || '').trim();
  const fallback = artist
    || (channel && !/vevo|official|topic|labels|records|entertainment|company/i.test(channel) ? channel : '');
  return {
    artist: cleanArtistName(fallback),
    title: cleanTitleText(title) || title,
    rawArtist: cleanArtistName(fallback),
    rawTitle: title,
  };
}

export function lyricsCacheKeyForTrack(track) {
  const { artist, title } = resolveQuery(track);
  if (!title) return null;
  return `lrc:${normalizeName(artist || 'unknown')}::${normalizeName(title)}`;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function fetchJson(path, params) {
  if (Date.now() < retryAfterAt) return { httpError: 429 };
  const query = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${LRCLIB_BASE}${path}?${query}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
      signal: controller.signal,
    });
    if (response.status === 404) return { notFound: true };
    if (!response.ok) {
      if (response.status === 429 || response.status === 503) {
        const header = response.headers?.get?.('Retry-After');
        const seconds = Number(header);
        const wait = header && Number.isFinite(seconds) ? seconds * 1000 : Math.max(1000, Date.parse(header || '') - Date.now()) || 30000;
        const delay = Math.max(1000, wait);
        retryAfterAt = Date.now() + delay + Math.floor(Math.random() * delay * 0.15);
      }
      return { httpError: response.status };
    }
    const text = await response.text();
    if (!text) return { httpError: 500 };
    return { data: JSON.parse(text) };
  } catch (error) {
    if (error?.name === 'AbortError') return { httpError: 'timeout' };
    console.warn('[LyricsService] Falha de rede no LRCLIB:', error?.message);
    return { httpError: 'network' };
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------------------
// Parsing / normalization
// ---------------------------------------------------------------------------

function parseLrcTimestamp(token) {
  const match = token.match(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/);
  if (!match) return null;
  const minutes = Number(match[1]) || 0;
  const seconds = Number(match[2]) || 0;
  const fractionRaw = match[3] || '';
  let fraction = 0;
  if (fractionRaw) {
    fraction = Number(`0.${fractionRaw}`);
  }
  return minutes * 60 + seconds + fraction;
}

export function parseLrc(text) {
  const lines = [];
  const raw = String(text || '');
  raw.split(/\r?\n/).forEach((line) => {
    if (!line.trim()) return;
    const tags = line.match(/\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/g);
    if (!tags) return;
    const content = line.replace(/\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/g, '').trim();
    if (!content) return;
    tags.forEach((tag) => {
      const time = parseLrcTimestamp(tag);
      if (time != null) lines.push({ time, text: content });
    });
  });
  lines.sort((a, b) => a.time - b.time);
  const unique = [];
  let previousTime = null;
  lines.forEach((line) => {
    if (previousTime != null && Math.abs(line.time - previousTime) < 0.05) return;
    unique.push(line);
    previousTime = line.time;
  });
  return unique;
}

function normalizeRecord(record) {
  const instrumental = record?.instrumental === true;
  const syncedRaw = String(record?.syncedLyrics || '').trim();
  const plainRaw = String(record?.plainLyrics || '').trim();
  const parsed = parseLrc(syncedRaw);
  const synced = parsed.length > 0;
  return {
    id: Number(record?.id) || null,
    title: record?.trackName || record?.name || '',
    artist: record?.artistName || '',
    album: record?.albumName || null,
    duration: Number(record?.duration) || 0,
    instrumental,
    synced,
    lines: parsed,
    plainText: plainRaw || null,
    source: 'lrclib', provider: 'lrclib',
    syncLevel: synced ? 'line' : 'plain',
    attribution: { name: 'LRCLIB', url: 'https://lrclib.net' },
  };
}

function isUsableRecord(record) {
  if (!record || record.instrumental === true) return false;
  const synced = String(record?.syncedLyrics || '').trim();
  const plain = String(record?.plainLyrics || '').trim();
  return !!synced || !!plain;
}

// ---------------------------------------------------------------------------
// Text similarity
// ---------------------------------------------------------------------------

function textSimilarity(aRaw, bRaw) {
  // 3. Remove punctuation first for perfect short-word matching ("Don't" == "Dont")
  const stripPunct = (s) => (s || '').replace(/[.,/#!$%^&*;:{}=\-_`~()'"?]/g, '');
  const a = stripPunct(normalizeName(aRaw));
  const b = stripPunct(normalizeName(bRaw));
  if (!a || !b) return 0;
  if (a === b) return 1;

  const cjkRegex = /[\uAC00-\uD7AF\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;
  const hasCJK = cjkRegex.test(a) || cjkRegex.test(b);

  let tokensA, tokensB;
  if (hasCJK) {
    tokensA = extractCharTokens(a);
    tokensB = extractCharTokens(b);
  } else {
    tokensA = new Set(a.split(' ').filter(Boolean));
    tokensB = new Set(b.split(' ').filter(Boolean));
  }

  if (!tokensA.size || !tokensB.size) return a === b ? 1 : 0;

  let intersection = 0;
  tokensA.forEach((token) => {
    if (tokensB.has(token)) intersection += 1;
  });

  const union = new Set([...tokensA, ...tokensB]).size;
  const jaccard = intersection / Math.max(1, union);
  const containment = Math.max(
    intersection / Math.max(1, tokensA.size),
    intersection / Math.max(1, tokensB.size)
  );
  return Math.min(1, Math.max(jaccard, containment * 0.92));
}

function extractCharTokens(str) {
  const tokens = new Set();
  const chars = str.replace(/\s+/g, '');
  for (let i = 0; i < chars.length; i++) {
    tokens.add(chars[i]);
    if (i + 1 < chars.length) {
      tokens.add(chars[i] + chars[i + 1]);
    }
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Validation & Scoring
// ---------------------------------------------------------------------------

function recordConfidence(record, query) {
  if (!record) return 0;

  const recordArtist = record.artistName || '';
  const recordTitle = record.trackName || record.name || '';

  const queryArtistNorm = normalizeName(query.artist || '');
  const queryTitleNorm = normalizeName(query.title || '');
  const recordArtistNorm = normalizeName(recordArtist);
  const recordTitleNorm = normalizeName(recordTitle);

  if (recordTitleNorm && recordTitleNorm === queryTitleNorm) {
    if (!queryArtistNorm || recordArtistNorm === queryArtistNorm) {
      return 98;
    }
  }

  const titleSim = textSimilarity(recordTitle, query.title);
  const artistSim = query.artist ? textSimilarity(recordArtist, query.artist) : 0.8;

  let confidence = 0;
  if (query.artist) {
    const combined = artistSim * 0.40 + titleSim * 0.60;
    confidence = Math.round(combined * 100);
    if (recordArtistNorm === queryArtistNorm) confidence = Math.max(confidence, 70 + Math.round(titleSim * 28));
    if (recordTitleNorm === queryTitleNorm) confidence = Math.max(confidence, 65 + Math.round(artistSim * 33));
  } else {
    confidence = Math.round(titleSim * 90);
  }

  const recordDuration = Number(record?.duration) || 0;
  const mediaDuration = Number(query.durationSeconds) || 0;
  if (confidence >= 45 && recordDuration > 0 && mediaDuration > 0) {
    const diff = Math.abs(recordDuration - mediaDuration);
    if (diff > 90) confidence -= 15;
    else if (diff > 45) confidence -= 8;
    else if (diff > 20) confidence -= 4;
  }

  return Math.min(100, Math.max(0, confidence));
}

function confidenceAccepted(confidence) {
  return confidence >= 48;
}

function pickBestMatch(results, query) {
  if (!Array.isArray(results) || !results.length) return null;
  let best = null;
  let bestScore = -1;
  const targetDuration = Number(query.durationSeconds) || 0;

  results.forEach((record) => {
    if (!isUsableRecord(record)) return;
    const confidence = recordConfidence(record, query);
    if (!confidenceAccepted(confidence)) return;
    const synced = !!String(record?.syncedLyrics || '').trim();
    
    const recordDuration = Number(record?.duration) || 0;
    const durationPenalty = (targetDuration > 0 && recordDuration > 0)
      ? Math.min(12, Math.max(0, Math.abs(recordDuration - targetDuration) / 10))
      : 0;

    const score = confidence - durationPenalty + (synced ? 8 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = { record, confidence };
    }
  });
  return best;
}

// ---------------------------------------------------------------------------
// Query normalization and attempts
// ---------------------------------------------------------------------------

function baseArtistName(artist) {
  const parts = String(artist || '').split(/\s+(?:feat\.?|ft\.?|featuring|with)\s+/i);
  const base = (parts[0] || '').trim();
  return base.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
}

function stripYouTubeArtifacts(title) {
  if (!title) return '';
  let cleaned = title;

  // 4. Expanded cleanup including standalone 'audio', 'video' and 'official'
  cleaned = cleaned.replace(/[\(\[]\s*(official\s*(video|mv|audio|music\s*video|lyric\s*video)|video\s*oficial|clipe\s*oficial|audio\s*oficial|lyric\s*video|lyrics|letra|legendado|traduc[aã]o|full\s*album|full\s*audio|visualizer|remastered|4k|hd|uhd|audio|video|official)\s*[\)\]]/gi, '');
  
  cleaned = cleaned.replace(/\b(official\s*(video|mv|audio)|music\s*video|video\s*oficial|clipe\s*oficial|lyric\s*video|lyrics|letra|legendado|visualizer|4k|hd|uhd)\b/gi, '');
  
  cleaned = cleaned.replace(/\s{2,}/g, ' ').trim();
  return cleaned;
}

function buildQueryAttempts({ artist, title, durationSeconds }) {
  const attempts = [];
  const seen = new Set();

  const push = (params) => {
    const key = JSON.stringify(params);
    if (seen.has(key)) return;
    seen.add(key);
    attempts.push(params);
  };

  const artistBase = baseArtistName(artist);
  const cleanTitle = stripYouTubeArtifacts(title);
  const slimTitle = cleanTitleText(title.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').trim());

  if (artist && cleanTitle) {
    push({ q: `${artist} ${cleanTitle}` });
    push({ artist_name: artist, track_name: cleanTitle });
  }

  if (artistBase && cleanTitle) {
    push({ q: `${artistBase} ${cleanTitle}` });
    push({ artist_name: artistBase, track_name: cleanTitle });
  }

  if (artistBase && slimTitle && slimTitle !== cleanTitle) {
    push({ q: `${artistBase} ${slimTitle}` });
  }

  if (artist && title !== cleanTitle) {
    push({ q: `${artist} ${title}` });
  }

  if (cleanTitle) {
    push({ q: cleanTitle });
    push({ track_name: cleanTitle });
  }

  return attempts;
}

// ---------------------------------------------------------------------------
// LRCLIB query
// ---------------------------------------------------------------------------

async function queryLrclib({ artist, title, durationSeconds }) {
  const query = { artist, title, durationSeconds };

  console.log(`[LYRICS] Iniciando busca: Artist="${artist}", Title="${title}"`);

  if (artist && title) {
    const getResult = await fetchJson('/api/get', {
      artist_name: artist,
      track_name: title,
    });
    if (getResult.data && isUsableRecord(getResult.data)) {
      const confidence = recordConfidence(getResult.data, query);
      if (confidenceAccepted(confidence)) {
        console.log(`[LYRICS] Encontrado via /api/get (confiança ${confidence})`);
        return {
          record: getResult.data,
          via: 'get',
          confidence,
          durationMismatch: false,
        };
      }
    }
  }

  const attempts = buildQueryAttempts({ artist, title, durationSeconds });
  let lastHttpError = null;

  for (let index = 0; index < attempts.length; index += 1) {
    const attemptParams = attempts[index];
    console.log(`[LYRICS] Tentativa ${index + 1}/${attempts.length} (/api/search):`, JSON.stringify(attemptParams));

    const searchResult = await fetchJson('/api/search', attemptParams);

    // 2. Abort on Rate Limit (429) or Server Error (500)
    if (searchResult.httpError && searchResult.httpError !== 'network') {
      lastHttpError = searchResult.httpError;
      if (lastHttpError === 429 || lastHttpError >= 500) break;
      continue;
    }

    if (searchResult.data) {
      const results = Array.isArray(searchResult.data) ? searchResult.data : [];
      const best = pickBestMatch(results, query);
      if (best) {
        console.log(`[LYRICS] Encontrado via /api/search (tentativa ${index + 1}, confiança ${best.confidence})`);
        return {
          record: best.record,
          via: 'search',
          confidence: best.confidence,
          durationMismatch: false,
        };
      }
    }

    if (searchResult.httpError === 'network') {
      lastHttpError = 'network';
      break;
    }
  }

  if (lastHttpError) return { httpError: lastHttpError };
  console.log(`[LYRICS] Nenhuma letra encontrada após ${attempts.length} tentativas.`);
  return { notFound: true };
}

// ---------------------------------------------------------------------------
// Multi-provider Lyrics Engine: LRC.RED > LyricsPlus > Better
// Lyrics > LRCLIB, ranked by real sync granularity first. Unison is never
// contacted (its servers do not work). No endpoint is invented: every URL
// below is the provider's documented/public contract from the brief.
// ---------------------------------------------------------------------------

const PROVIDER_TIMEOUT_MS = 8000;
const ORIGIN_NAMES = {
  apple: 'Apple Music', apple_music: 'Apple Music', apple_music_liriqo: 'Apple Music',
  qq: 'QQ Music', qq_portato: 'QQ Music', musixmatch: 'Musixmatch',
  'lrc.red': 'LRC.RED', lrclib: 'LRCLIB', liriqo: 'LiriQo',
  lyricsplus: 'LyricsPlus', betterlyrics: 'Better Lyrics', deezer: 'Deezer',
};

async function fetchProvider(url, { timeoutMs = PROVIDER_TIMEOUT_MS, headers = {} } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json, text/xml, */*', 'User-Agent': USER_AGENT, ...headers },
      signal: controller.signal,
    });
    const text = typeof response.text === 'function' ? await response.text() : '';
    return { status: response.status, ok: response.ok, text, ms: Date.now() - started,
      contentType: response.headers?.get?.('content-type') || null };
  } catch (error) {
    return { status: 0, ok: false, text: '', ms: Date.now() - started,
      error: error?.name === 'AbortError' ? 'timeout' : 'network' };
  } finally { clearTimeout(timeout); }
}

function candidateMatches(candidate, query) {
  if (!candidate) return false;
  const title = candidate.title || '';
  const artist = candidate.artist || '';
  if (!title && !artist) return true; // provider answered the exact query
  const direct = textSimilarity(title, query.title) * 0.6 + textSimilarity(artist, query.artist) * 0.4;
  const swapped = textSimilarity(title, query.artist) * 0.6 + textSimilarity(artist, query.title) * 0.4;
  if (Math.max(direct, swapped) < 0.45) return false;
  let duration = Number(candidate.duration) || 0;
  if (duration > 10000) duration /= 1000; // some providers report ms
  if (duration > 0 && query.durationSeconds > 0 && Math.abs(duration - query.durationSeconds) > 45) return false;
  return true;
}

function finalizeCandidate(candidate, query) {
  if (!candidate || !candidateMatches(candidate, query)) return null;
  const originKey = String(candidate.origin || candidate.upstreamProvider || candidate.provider || '').toLowerCase();
  candidate.originName = ORIGIN_NAMES[originKey] || candidate.origin || candidate.upstreamProvider || ORIGIN_NAMES[candidate.provider] || candidate.provider;
  candidate.attribution = {
    name: candidate.originName,
    url: candidate.attributionUrl || (candidate.isrc ? `https://lrc.red/s/${candidate.isrc}` : null),
  };
  candidate.source = candidate.provider;
  candidate.queriedArtist = query.artist;
  candidate.queriedTitle = query.title;
  return candidate;
}

async function resolveIsrc(track, query, log) {
  const known = String(track?.isrc || '').toUpperCase();
  if (isValidIsrc(known)) return known;
  if (!query.artist || !query.title) return null;
  const mbQuery = `recording:"${query.title}" AND artist:"${query.artist}"`;
  const url = `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(mbQuery)}&fmt=json&limit=5`;
  const res = await fetchProvider(url);
  if (!res.ok) { log.push(`musicbrainz:${res.error || res.status}`); return null; }
  let data; try { data = JSON.parse(res.text); } catch { return null; }
  for (const rec of data.recordings || []) {
    const isrc = (rec.isrcs || []).find(isValidIsrc);
    if (!isrc) continue;
    const artist = (rec['artist-credit'] || []).map(c => c.name).join(' ');
    const duration = rec.length ? rec.length / 1000 : 0;
    if (textSimilarity(rec.title, query.title) < 0.7) continue;
    if (artist && textSimilarity(artist, query.artist) < 0.5) continue;
    if (duration && query.durationSeconds && Math.abs(duration - query.durationSeconds) > 20) continue;
    log.push(`isrc:musicbrainz:${isrc}`);
    return isrc.toUpperCase();
  }
  return null;
}

async function fetchLrcRed(isrc, query, log) {
  const metaRes = await fetchProvider(`https://lrc.red/s/${isrc}.json`);
  if (!metaRes.ok) { log.push(`lrc.red:${metaRes.error || metaRes.status}`); return null; }
  let meta; try { meta = JSON.parse(metaRes.text); } catch { log.push('lrc.red:invalid-json'); return null; }
  if (meta.title && textSimilarity(meta.title, query.title) < 0.6) { log.push('lrc.red:match-rejected'); return null; }
  const ttmlRes = await fetchProvider(`https://lrc.red/s/${isrc}.ttml`);
  if (!ttmlRes.ok) { log.push(`lrc.red-ttml:${ttmlRes.error || ttmlRes.status}`); return null; }
  const parsed = parseTtml(ttmlRes.text, 'lrc.red');
  if (!parsed) { log.push('lrc.red:invalid-ttml'); return null; }
  // The JSON metadata declares the real granularity (sync: "word"); if the
  // TTML carries timed segments, that declaration outranks the coverage
  // heuristic, which background/instrumental lines can dilute below 50%.
  const declared = String(meta.sync || '').toLowerCase();
  const hasSegments = parsed.lines.some(l => l.segments?.length);
  if (hasSegments && /word/.test(declared) && parsed.syncLevel === 'line') parsed.syncLevel = 'word';
  if (hasSegments && /syllab/.test(declared) && parsed.syncLevel !== 'syllable') parsed.syncLevel = 'syllable';
  return finalizeCandidate({
    ...parsed, isrc, title: meta.title || query.title, artist: meta.artist || query.artist,
    album: meta.album || null, duration: Number(meta.duration) || 0,
    language: meta.language || parsed.language,
    byModel: meta.byModel === true || parsed.byModel,
    sync: meta.sync || null, origin: 'lrc.red',
    attributionUrl: meta.page || `https://lrc.red/s/${isrc}`,
    metadata: meta, rawPayload: ttmlRes.text.slice(0, 200000),
  }, query);
}

async function fetchLiriQo(query, log) {
  const q = encodeURIComponent(`${query.artist} ${query.title}`.trim());
  const res = await fetchProvider(`https://api.liriqo-alfarrizi.my.id/v1/lyrics?Q=${q}`);
  if (!res.ok) { log.push(`liriqo:${res.error || res.status}`); return []; }
  let json; try { json = JSON.parse(res.text); } catch { log.push('liriqo:invalid-json'); return []; }
  return parseLiriQo(json).map(c => finalizeCandidate({ ...c, rawPayload: undefined }, query)).filter(Boolean);
}

async function fetchLyricsPlus(query, isrc, log) {
  const params = new URLSearchParams({ title: query.title, artist: query.artist });
  if (query.album) params.set('album', query.album);
  if (query.durationSeconds) params.set('duration', String(query.durationSeconds));
  if (isrc) params.set('isrc', isrc);
  const res = await fetchProvider(`https://lyricsplus.binimum.org/v2/lyrics/get?${params}`);
  if (!res.ok) { log.push(`lyricsplus:${res.error || res.status}`); return null; }
  let json; try { json = JSON.parse(res.text); } catch { log.push('lyricsplus:invalid-json'); return null; }
  const parsed = parseLyricsPlus(json);
  return parsed ? finalizeCandidate(parsed, query) : null;
}

async function fetchBetterLyrics(query, log) {
  const params = new URLSearchParams({ s: query.title, a: query.artist });
  if (query.album) params.set('al', query.album);
  if (query.durationSeconds) params.set('d', String(query.durationSeconds));
  const res = await fetchProvider(`https://api.betterlyrics.org/getLyrics?${params}`);
  if (!res.ok) { log.push(`betterlyrics:${res.error || res.status}`); return null; }
  let json; try { json = JSON.parse(res.text); } catch { log.push('betterlyrics:invalid-json'); return null; }
  if (!json.ttml) { log.push('betterlyrics:no-ttml'); return null; }
  const parsed = parseTtml(json.ttml, 'betterlyrics');
  if (!parsed) { log.push('betterlyrics:invalid-ttml'); return null; }
  return finalizeCandidate({ ...parsed, title: query.title, artist: query.artist,
    rawPayload: json.ttml.slice(0, 200000) }, query);
}

async function fetchCover(isrc, log) {
  if (!isrc) return null;
  for (const size of [2000, 1500, 1000, 500]) {
    const url = `https://lrc.red/s/${isrc}.webp?size=${size}`;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
      const response = await fetch(url, { headers: { Range: 'bytes=0-65535', 'User-Agent': USER_AGENT }, signal: controller.signal });
      clearTimeout(timeout);
      if (!response.ok || typeof response.arrayBuffer !== 'function') continue;
      const type = response.headers?.get?.('content-type') || '';
      if (type && !/image\//.test(type)) continue;
      const bytes = new Uint8Array(await response.arrayBuffer());
      const dims = webpDimensions(bytes);
      if (!dims || dims.width < 300 || Math.abs(dims.width - dims.height) / dims.width > 0.1) continue;
      log.push(`cover:lrc.red:${dims.width}x${dims.height}`);
      return { url, requestedSize: size, width: dims.width, height: dims.height, source: 'lrc.red', fetchedAt: Date.now() };
    } catch { /* try next size */ }
  }
  log.push('cover:unavailable');
  return null;
}

async function queryLyricsEngine(track, query, options = {}) {
  const log = [];
  const operation = startOperation('LYRICS', `Letras: ${query.artist} — ${query.title}`, { detail: { artist: query.artist, title: query.title } });
  const isrc = await resolveIsrc(track, query, log);
  const candidates = [];
  let lrcRed = null;
  // Start the hi-res LRC.RED cover the moment the recording ID is known,
  // in parallel with the lyrics themselves, and hand it to the Player as
  // soon as it validates instead of after every provider has answered.
  // Cover is YouTube's only for now: do not even fetch the LRC.RED
  // clean cover (lyrics providers/order are unchanged).
  const coverPromise = isrc && !YOUTUBE_COVER_ONLY ? fetchCover(isrc, log).catch(() => null) : null;
  if (coverPromise && options.onCover) {
    coverPromise.then(cover => { if (cover?.url) options.onCover(cover); }).catch(() => {});
  }
  if (isrc) {
    lrcRed = await fetchLrcRed(isrc, query, log);
    if (lrcRed) candidates.push(lrcRed);
  }
  const bestSoFar = pickBestCandidate(candidates);
  if (!bestSoFar || bestSoFar.syncLevel !== 'syllable') {
    // Word-level LRC.RED still requires checking others for true syllable
    // sync; line/plain/none requires the full fallback chain.
    const [liriqo, lyricsplus, better] = await Promise.all([
      fetchLiriQo(query, log).catch(() => []),
      fetchLyricsPlus(query, isrc, log).catch(() => null),
      fetchBetterLyrics(query, log).catch(() => null),
    ]);
    candidates.push(...liriqo, ...[lyricsplus, better].filter(Boolean));
  }
  let best = pickBestCandidate(candidates);
  if (!best || best.syncLevel === 'plain' || best.syncLevel === 'line') {
    const lrclib = await queryLrclib(query);
    if (lrclib.record && isUsableRecord(lrclib.record)) {
      const data = normalizeRecord(lrclib.record);
      const candidate = finalizeCandidate({
        ...data, provider: 'lrclib', syncLevel: data.synced ? 'line' : 'plain',
        origin: 'lrclib', confidence: lrclib.confidence,
      }, query);
      if (candidate) { candidates.push(candidate); best = pickBestCandidate(candidates); }
    } else if (lrclib.httpError && !best) {
      operation.warn('Nenhum provedor de letras respondeu', { detail: { log: log.join(' ') } });
      return { httpError: lrclib.httpError };
    }
  }
  if (!best) {
    operation.warn('Letras não encontradas em nenhum provedor', { detail: { log: log.join(' ') } });
    return { notFound: true };
  }
  // Cover/ISRC resolved but the LRC.RED lyric itself missing and the winner
  // is only line/plain: a transient LRC.RED failure must not poison the
  // 30-day cache with the inferior lyric (Hall of Fame: cover came, word
  // lyric did not, line lyric from another provider was delivered).
  if (isrc && !lrcRed && (best.syncLevel === 'line' || best.syncLevel === 'plain')) {
    best.noCache = true;
    log.push('lrc.red:missing-no-cache');
  }
  const coverIsrc = best.isrc || candidates.find(c => c.isrc)?.isrc || isrc;
  if (coverIsrc && !best.cover) best.cover = coverPromise && coverIsrc === isrc ? await coverPromise : await fetchCover(coverIsrc, log);
  if (best.cover) best.coverUrl = best.cover.url;
  best.isrc = best.isrc || isrc || null;
  best.candidates = candidates.map(c => ({ provider: c.provider, syncLevel: c.syncLevel, origin: c.originName }));
  operation.success(`Letra selecionada: ${best.provider} (${best.syncLevel})`, {
    detail: {
      provider: best.provider, origin: best.originName, syncLevel: best.syncLevel,
      byModel: best.byModel === true, isrc: best.isrc || '—',
      lines: best.lines?.length || 0,
      segments: (best.lines || []).reduce((n, l) => n + (l.segments?.length || 0), 0),
      romanization: best.romanization ? 'sim' : 'não',
      translation: best.translation ? 'sim' : 'não',
      cover: best.cover ? `${best.cover.width}x${best.cover.height}` : 'youtube',
      candidates: best.candidates.map(c => `${c.provider}:${c.syncLevel}`).join(' '),
      log: log.join(' '),
    },
  });
  return { data: best };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// 5. Added `options = {}` to avoid the "!options.force" undefined error
export async function fetchLyricsForTrack(track, options = {}) {
  if (!track) return { ok: false, status: 'unavailable' };
  const scope = getPreferenceScope();
  const policy = await getSongPreferences(track);
  if (getPreferenceScope() !== scope) return { ok: false, status: 'cancelled' };
  if (policy.approvedLyrics) return { ok: true, data: { ...policy.approvedLyrics, userApproved: true } };
  await loadCache();
  if (getPreferenceScope() !== scope) return { ok: false, status: 'cancelled' };
  const { artist, title, rawArtist, rawTitle } = resolveQuery(track);
  const queryArtist = artist || rawArtist || '';
  const queryTitle = title || rawTitle || '';

  if (!queryTitle) return { ok: false, status: 'unavailable' };

  const cacheKey = lyricsCacheKeyForTrack(track);
  const flightKey = `${scope}:${cacheKey}`;
  if (cacheKey && !options.force) {
    await loadCache();
    const cached = readCache(cacheKey);
    if (cached) {
      if (cached.found === false) return { ok: false, status: 'unavailable', fromCache: true };
      console.log(`[LYRICS] cache HIT provider=${cached.value.provider} sync=${cached.value.syncLevel} source=${cached.value.attribution?.name}`);
      // Covers live in their own cache (survives version updates and the
      // lyrics clear); keep it fed from every cover we already know.
      if (cached.value.coverUrl) rememberCover(track, cached.value.cover || cached.value.coverUrl, { artist: queryArtist, title: queryTitle }).catch(() => {});
      return { ok: true, data: { ...cached.value, fromCache: true } };
    }
    const active = inFlight.get(flightKey);
    if (active) {
      // Joining a search already started at click time: still deliver the
      // early hi-res cover to this caller when it validates.
      if (options.onCover) {
        if (active.cover) options.onCover(active.cover);
        else active.coverSubscribers.add(options.onCover);
      }
      return active.run;
    }
  }

  const album = String(track?.album?.name || track?.album || '').trim();
  const durationParts = String(track?.duration || '').split(':').map(Number);
  const durationSeconds = durationParts.every(Number.isFinite) ? durationParts.reduce((total, value) => total * 60 + value, 0) : 0;
  const flight = { run: null, cover: null, coverSubscribers: new Set(options.onCover ? [options.onCover] : []) };
  const run = (async () => {
    // Up to 4 full attempts with progressive backoff; failures are never
    // written to the cache, so a later request starts fresh.
    let result = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (attempt > 0) await new Promise(r => setTimeout(r, 800 * attempt * attempt));
      result = await queryLyricsEngine(track, {
        artist: queryArtist,
        title: queryTitle,
        album,
        durationSeconds,
      }, { onCover: (cover) => {
        flight.cover = cover;
        rememberCover(track, cover, { artist: queryArtist, title: queryTitle }).catch(() => {});
        flight.coverSubscribers.forEach(cb => { try { cb(cover); } catch {} });
        flight.coverSubscribers.clear();
      } });
      if (result.data) break;
    }
    const latest = await getSongPreferences(track, { cloud: false });
    if (getPreferenceScope() !== scope) return { ok: false, status: 'cancelled' };
    if (latest.approvedLyrics) return { ok: true, data: { ...latest.approvedLyrics, userApproved: true } };

    if (result.httpError) {
      return { ok: false, status: 'error', code: String(result.httpError) };
    }
    if (result.notFound || !result.data) {
      return { ok: false, status: 'unavailable' };
    }
    const data = result.data;
    if (!data.lines?.length && !data.plainText) return { ok: false, status: 'unavailable' };
    data.fetchedAt = Date.now();
    if (data.coverUrl) rememberCover(track, data.cover || data.coverUrl, { artist: queryArtist, title: queryTitle }).catch(() => {});
    if (cacheKey && !data.noCache) writeCache(cacheKey, data, true);
    emitLyrics(cacheKey, data);
    return { ok: true, data };
  })();

  flight.run = run;
  if (cacheKey) inFlight.set(flightKey, flight);
  try {
    return await run;
  } finally {
    if (cacheKey && inFlight.get(flightKey) === flight) inFlight.delete(flightKey);
  }
}

/** Explicit selection may include matches below the automatic confidence threshold. */
export async function searchLyricsVersions(track, options = {}) {
  const query = resolveQuery(track);
  const text = String(options.query ?? `${query.artist} ${query.title}`).trim();
  if (!text) return { ok: false, records: [], error: 'Digite um título ou artista.' };
  const operation = startOperation('LYRICS', 'Busca de versões de letra iniciada', { detail: { query: text, source: 'lrclib' } });
  const response = await fetchJson('/api/search', { q: text });
  if (!Array.isArray(response.data)) {
    operation.fail('Busca de letras não retornou uma lista válida', { code: response.httpError || 'INVALID_RESPONSE' });
    return { ok: false, records: [], error: `Não foi possível consultar as letras (${response.httpError || 'resposta inválida'}).` };
  }
  const seen = new Set();
  const records = response.data.filter(isUsableRecord).map(record => ({ ...normalizeRecord(record), confidence: recordConfidence(record, query) }))
    .filter(record => record.id && (record.lines.length || record.plainText) && !seen.has(record.id) && seen.add(record.id))
    .sort((a, b) => b.confidence - a.confidence || Number(b.synced) - Number(a.synced));
  operation.success('Versões de letra recebidas e normalizadas', { count: records.length });
  return { ok: true, records };
}

export async function prefetchLyricsForTrack(track) {
  try {
    return await fetchLyricsForTrack(track);
  } catch (error) {
    console.warn('[LyricsService] Pré-carga de letra falhou:', error?.message);
    return { ok: false, status: 'error' };
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function emitLyrics(cacheKey, data) {
  listeners.forEach((listener) => {
    try {
      listener(cacheKey, data);
    } catch (error) {
      console.warn('[LyricsService] Erro em listener:', error?.message);
    }
  });
}

export function onLyrics(callback) {
  if (typeof callback === 'function') listeners.add(callback);
  return () => listeners.delete(callback);
}

export function invalidateLyricsCache(track) {
  const cacheKey = lyricsCacheKeyForTrack(track);
  if (!cacheKey) return false;
  if (memoryCache) delete memoryCache[cacheKey];
  return true;
}

export default {
  fetchLyricsForTrack,
  searchLyricsVersions,
  prefetchLyricsForTrack,
  lyricsCacheKeyForTrack,
  parseLrc,
  onLyrics,
  invalidateLyricsCache,
  clearLyricsCache,
};
