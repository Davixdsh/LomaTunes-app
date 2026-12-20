/**
 * LRCLIB client: HTTP, LRC parsing, record normalization, controlled
 * query attempts and best-match selection. Split from lyricsService;
 * endpoints and acceptance thresholds are unchanged.
 */

import { cleanTitleText } from './artistService';
import { recordConfidence, confidenceAccepted } from './lyricsMatching';

const LRCLIB_BASE = 'https://lrclib.net';
const REQUEST_TIMEOUT_MS = 10000;
export const USER_AGENT = 'LomaTunes/1.0.61 (https://github.com/lomatunes)';

let retryAfterAt = 0;

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export async function fetchJson(path, params) {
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

export function normalizeRecord(record) {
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

export function isUsableRecord(record) {
  if (!record || record.instrumental === true) return false;
  const synced = String(record?.syncedLyrics || '').trim();
  const plain = String(record?.plainLyrics || '').trim();
  return !!synced || !!plain;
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

export async function queryLrclib({ artist, title, durationSeconds }) {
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
