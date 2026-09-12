/**
 * LyricsService - LomaTunes Mobile
 *
 * Integração com a API pública do LRCLIB (https://lrclib.net) para buscar
 * letras sincronizadas (LRC) ou letras simples de uma música.
 *
 * Fluxo:
 *  1. Usa o título/artista identificados pelo sistema atual (MusicBrainz /
 *     parse local) para montar a consulta — nunca o canal do YouTube.
 *  2. Consulta /api/get (match exato normalizado). Se não encontrar, consulta
 *     /api/search (fuzzy) com múltiplas variações controladas.
 *  3. Cada resultado é validado por confiança (artista + título + duração).
 *  4. Normaliza a resposta para { synced, lines:[{time,text}], plainText }.
 *  5. Mantém cache local (chave artista+título) para evitar chamadas
 *     repetidas e também um cache "negativo" curto para músicas sem letra.
 *  6. Nunca lança exceção: falha/ausência retorna um status seguro para o
 *     Player apenas exibir "Letras não disponíveis".
 *
 * Melhorias em relação à versão anterior:
 *  - Text similarity handle CJK characters (character-level fallback).
 *  - Mais tentativas de busca (até 7 variações).
 *  - Normalização mais robusta (feat./ft./with, Official Video/MV, etc.).
 *  - Threshold de confiança ajustado (55 com pena de duração, 62 sem).
 *  - Fallback mais inteligente: se artista+bom título, aceita com threshold
 *    mais baixo.
 *  - Logs detalhados para diagnóstico.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  normalizeName,
  cleanTitleText,
  parseArtistFromTrack,
  getChannelName,
} from './artistService';
import { getQueryData as getCentralQueryData } from './trackIdentificationService';

const LRCLIB_BASE = 'https://lrclib.net';
const STORAGE_KEY = '@loma_lyrics_cache_v1';
const REQUEST_TIMEOUT_MS = 10000;
const CACHE_MAX_ENTRIES = 400;
const HIT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 24 * 60 * 60 * 1000;
const USER_AGENT = 'LomaTunes/1.0 (https://github.com/lomatunes)';

let memoryCache = null;
let loadPromise = null;
const inFlight = new Map();
const listeners = new Set();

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
    } catch (error) {
      console.warn('[LyricsService] Falha ao ler cache local:', error?.message);
      memoryCache = {};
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
  const ttl = entry.found === false ? MISS_TTL_MS : HIT_TTL_MS;
  if (Date.now() - (entry.savedAt || 0) > ttl) {
    delete memoryCache[key];
    return null;
  }
  return entry;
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
// Identidade usada na consulta (título/artista identificados)
// ---------------------------------------------------------------------------

function resolveQuery(track) {
  const central = getCentralQueryData(track);
  if (central?.artist && central?.title) {
    return {
      artist: central.artist.trim(),
      title: central.titleClean || central.title,
      rawArtist: central.artist,
      rawTitle: central.title,
    };
  }
  const parsed = parseArtistFromTrack(track);
  const channel = getChannelName(track);
  const artist = String(
    track?.artist && track.artist !== 'Desconhecido'
      ? track.artist
      : parsed?.artist || ''
  ).trim();
  const title = String(track?.title || parsed?.title || '').trim();
  return {
    artist: artist || (channel && !/vevo|official|topic|labels|records|entertainment|company/i.test(channel) ? channel : ''),
    title: cleanTitleText(title) || title,
    rawArtist: artist,
    rawTitle: title,
  };
}

export function lyricsCacheKeyForTrack(track) {
  const { artist, title } = resolveQuery(track);
  if (!artist || !title) return null;
  return `lrc:${normalizeName(artist)}::${normalizeName(title)}`;
}

// ---------------------------------------------------------------------------
// HTTP (com timeout e nunca lança para o chamador)
// ---------------------------------------------------------------------------

async function fetchJson(path, params) {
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
// Parsing / normalização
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
  const synced = !!syncedRaw;
  return {
    title: record?.trackName || record?.name || '',
    artist: record?.artistName || '',
    album: record?.albumName || null,
    duration: Number(record?.duration) || 0,
    instrumental,
    synced,
    lines: synced ? parseLrc(syncedRaw) : [],
    plainText: synced ? null : (plainRaw || null),
  };
}

function isUsableRecord(record) {
  if (!record || record.instrumental === true) return false;
  const synced = String(record?.syncedLyrics || '').trim();
  const plain = String(record?.plainLyrics || '').trim();
  return !!synced || !!plain;
}

// ---------------------------------------------------------------------------
// Text similarity — improved for CJK characters
// ---------------------------------------------------------------------------

/**
 * Similaridade entre dois textos, com suporte a caracteres CJK.
 * Para textos Latin: usa tokens (palavras).
 * Para textos CJK (coreano/japonês/chinês): usa caracteres individuais.
 */
function textSimilarity(aRaw, bRaw) {
  const a = normalizeName(aRaw);
  const b = normalizeName(bRaw);
  if (!a || !b) return 0;
  if (a === b) return 1;

  // Detectar se há caracteres CJK (coreano, japonês, chinês)
  const cjkRegex = /[\uAC00-\uD7AF\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;
  const hasCJK = cjkRegex.test(a) || cjkRegex.test(b);

  let tokensA, tokensB;
  if (hasCJK) {
    // Para CJK: usar caracteres individuais como tokens (mais granular)
    // "마니악" → ["ㅁ", "ㅏ", "ㄴ", "ㅣ", "ㅇ", "ㄱ"]
    // Mas isso pode ser granular demais — usar bigramas de caracteres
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

/** Extrai bigramas de caracteres para similaridade de textos CJK. */
function extractCharTokens(str) {
  const tokens = new Set();
  const chars = str.replace(/\s+/g, '');
  for (let i = 0; i < chars.length; i++) {
    // Unigrama
    tokens.add(chars[i]);
    // Bigrama
    if (i + 1 < chars.length) {
      tokens.add(chars[i] + chars[i + 1]);
    }
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function recordConfidence(record, query) {
  if (!record) return 0;

  const recordArtist = record.artistName || '';
  const recordTitle = record.trackName || record.name || '';

  // Comparação direta normalizada (case-insensitive)
  const queryArtistNorm = normalizeName(query.artist);
  const queryTitleNorm = normalizeName(query.title);
  const recordArtistNorm = normalizeName(recordArtist);
  const recordTitleNorm = normalizeName(recordTitle);

  // Match exato normalizado → confiança máxima
  if (recordArtistNorm === queryArtistNorm && recordTitleNorm === queryTitleNorm) {
    return 98;
  }

  // Similaridade por tokens/CJK
  const artistSim = textSimilarity(recordArtist, query.artist);
  const titleSim = textSimilarity(recordTitle, query.title);

  // Se artista E título têm boa similaridade, combinar com peso
  const combined = artistSim * 0.40 + titleSim * 0.60;
  let confidence = Math.round(combined * 100);

  // Bônus: artista bateu exatamente
  if (recordArtistNorm === queryArtistNorm) confidence = Math.max(confidence, 70 + Math.round(titleSim * 28));
  // Bônus: título bateu exatamente
  if (recordTitleNorm === queryTitleNorm) confidence = Math.max(confidence, 65 + Math.round(artistSim * 33));

  // Pena de duração (suave — só reduz muito se a diferença é grande)
  const recordDuration = Number(record?.duration) || 0;
  const mediaDuration = Number(query.durationSeconds) || 0;
  if (confidence >= 55 && recordDuration > 0 && mediaDuration > 0) {
    const diff = Math.abs(recordDuration - mediaDuration);
    if (diff > 60) confidence -= 20;
    else if (diff > 30) confidence -= 10;
    else if (diff > 15) confidence -= 5;
  }

  return Math.min(100, Math.max(0, confidence));
}

function confidenceAccepted(confidence) {
  return confidence >= 55;
}

function isUsableRecordForBest(record, { preferSynced = false } = {}) {
  if (!record || record.instrumental === true) return false;
  const synced = String(record?.syncedLyrics || '').trim();
  const plain = String(record?.plainLyrics || '').trim();
  if (preferSynced) return !!synced;
  return !!synced || !!plain;
}

function pickBestMatch(results, query) {
  if (!Array.isArray(results) || !results.length) return null;
  let best = null;
  let bestScore = -1;
  const targetDuration = Number(query.durationSeconds) || 0;
  results.forEach((record) => {
    if (!isUsableRecordForBest(record)) return;
    const confidence = recordConfidence(record, query);
    if (!confidenceAccepted(confidence)) return;
    const synced = !!String(record?.syncedLyrics || '').trim();
    // Penalidade de duração mais suave
    const recordDuration = Number(record?.duration) || 0;
    const durationPenalty = (targetDuration > 0 && recordDuration > 0)
      ? Math.min(20, Math.max(0, Math.abs(recordDuration - targetDuration) / 6))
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

/** Remove "feat./ft./featuring/with" e tudo que vem depois (artista principal). */
function baseArtistName(artist) {
  const parts = String(artist || '').split(/\s+(?:feat\.?|ft\.?|featuring|with)\s+/i);
  const base = (parts[0] || '').trim();
  return base.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
}

/**
 * Remove marcadores irrelevantes do título do YouTube que não fazem parte
 * do nome canônico da música no LRCLIB.
 * Remove: Official Video, Official MV, MV, Music Video, Official Audio,
 *         [4K], (4K), HD, etc.
 * NÃO remove: Live, Remix, Acoustic, Instrumental, versões de idioma.
 */
function stripYouTubeArtifacts(title) {
  if (!title) return '';
  let cleaned = title;
  cleaned = cleaned.replace(/\(official\s*(video|mv|audio)\)/gi, '');
  cleaned = cleaned.replace(/\[official\s*(video|mv|audio)\]/gi, '');
  cleaned = cleaned.replace(/\bofficial\s*(video|mv|audio)\b/gi, '');
  cleaned = cleaned.replace(/\bmusic\s*video\b/gi, '');
  cleaned = cleaned.replace(/\b(4k|hd|uhd)\b/gi, '');
  cleaned = cleaned.replace(/\s{2,}/g, ' ').trim();
  return cleaned;
}

/**
 * Gera variações controladas de consulta para busca progressiva.
 * Cada tentativa é uma hipótese de como o LRCLIB pode ter gravado a música.
 */
function buildQueryAttempts({ artist, title, durationSeconds }) {
  const attempts = [];
  const seen = new Set();

  const push = (attemptArtist, attemptTitle) => {
    if (!attemptArtist || !attemptTitle) return;
    const key = `${normalizeName(attemptArtist)}::${normalizeName(attemptTitle)}`;
    if (seen.has(key)) return;
    seen.add(key);
    attempts.push({ artist: attemptArtist, title: attemptTitle, durationSeconds });
  };

  const artistBase = baseArtistName(artist);

  // 1) Consulta principal (o que MusicBrainz/parse identificou)
  push(artist, title);

  // 2) Artista principal (sem feat.) + título
  if (artistBase !== artist) push(artistBase, title);

  // 3) Título limpo (sem marcadores do YouTube) + artista original
  const cleanTitle = stripYouTubeArtifacts(title);
  if (cleanTitle !== title) push(artist, cleanTitle);

  // 4) Título limpo + artista principal
  if (cleanTitle !== title && artistBase !== artist) push(artistBase, cleanTitle);

  // 5) Título ainda mais enxuto (sem parênteses e colchetes)
  const slimTitle = cleanTitleText(title.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').trim());
  if (slimTitle !== title && slimTitle !== cleanTitle) push(artist, slimTitle);

  // 6) Artista principal + título enxuto
  if (slimTitle !== title && artistBase !== artist) push(artistBase, slimTitle);

  // 7) Se o título tem pontuação especial (hífen, apóstrofo), tentar sem
  const noPunctTitle = title.replace(/[''`''""\-]/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (noPunctTitle !== title && noPunctTitle !== slimTitle) push(artist, noPunctTitle);

  return attempts;
}

// ---------------------------------------------------------------------------
// Consulta ao LRCLIB (múltiplas etapas + validação)
// ---------------------------------------------------------------------------

async function queryLrclib({ artist, title, durationSeconds }) {
  const query = { artist, title, durationSeconds };
  const roundedDuration = durationSeconds > 0 ? Math.round(durationSeconds) : undefined;

  console.log(`[LYRICS] Artist: ${artist}`);
  console.log(`[LYRICS] Title: ${title}`);

  // 1) /api/get — match exato normalizado (artista + título).
  //    NÃO enviar duration: o LRCLIB usa match exato de string, e a duração
  //    da mídia tocada (clipe editado) pode diferir da faixa musical.
  const getResult = await fetchJson('/api/get', {
    artist_name: artist,
    track_name: title,
  });
  console.log(`[LYRICS] Attempt 1 (/api/get)`);
  if (getResult.data) {
    const confidence = recordConfidence(getResult.data, query);
    console.log(`[LYRICS] Result artist: ${getResult.data.artistName}`);
    console.log(`[LYRICS] Result title: ${getResult.data.trackName}`);
    console.log(`[LYRICS] Confidence: ${confidence}`);
    if (isUsableRecord(getResult.data) && confidenceAccepted(confidence)) {
      const synced = !!String(getResult.data?.syncedLyrics || '').trim();
      console.log(`[LYRICS] Synced: ${synced}`);
      console.log(`[LYRICS] Result found via /api/get`);
      return {
        record: getResult.data,
        via: 'get',
        confidence,
        durationMismatch: false,
      };
    }
    console.log(`[LYRICS] RESULT REJECTED — confidence ${confidence} < threshold`);
  } else {
    console.log(`[LYRICS] /api/get: not found or error`);
  }

  // 2..N) /api/search — busca difusa com múltiplas variações.
  const attempts = buildQueryAttempts({ artist, title, durationSeconds });
  let lastHttpError = getResult.httpError || null;

  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index];
    console.log(`[LYRICS] Attempt ${index + 2} (/api/search): "${attempt.artist}" + "${attempt.title}"`);

    // A primeira tentativa de busca usa duração para estreitar;
    // as seguintes omitem para não esconder letras de versão diferente.
    const searchResult = await fetchJson('/api/search', {
      track_name: attempt.title,
      artist_name: attempt.artist,
      duration: index === 0 ? roundedDuration : undefined,
    });

    if (searchResult.httpError && searchResult.httpError !== 'network') {
      lastHttpError = searchResult.httpError;
      console.log(`[LYRICS] HTTP error: ${searchResult.httpError}`);
      continue;
    }
    if (searchResult.data) {
      const results = Array.isArray(searchResult.data) ? searchResult.data : [];
      console.log(`[LYRICS] ${results.length} resultado(s)`);
      const best = pickBestMatch(results, attempt);
      if (best) {
        const synced = !!String(best.record?.syncedLyrics || '').trim();
        console.log(`[LYRICS] Result artist: ${best.record.artistName}`);
        console.log(`[LYRICS] Result title: ${best.record.trackName}`);
        console.log(`[LYRICS] Confidence: ${best.confidence}`);
        console.log(`[LYRICS] Synced: ${synced}`);
        const mismatch = Number(best.record?.duration) > 0 &&
          Number(durationSeconds) > 0 &&
          Math.abs(Number(best.record.duration) - Number(durationSeconds)) > 30;
        console.log(`[LYRICS] Result found via /api/search (attempt ${index + 2})`);
        return {
          record: best.record,
          via: 'search',
          confidence: best.confidence,
          durationMismatch: mismatch,
        };
      }
      // Log top 3 results para diagnóstico
      const top3 = results.slice(0, 3);
      top3.forEach((r, i) => {
        const c = recordConfidence(r, query);
        console.log(`[LYRICS]   candidate ${i + 1}: "${r.artistName}" - "${r.trackName}" conf=${c}`);
      });
    }
    if (searchResult.httpError === 'network') {
      lastHttpError = 'network';
      break;
    }
  }

  // Fallback: se o /api/get retornou algum dado (mesmo com confiança baixa),
  // e não há nada melhor, aceitar com confiança mínima quando o artista
  // corresponde ao menos parcialmente (evita "NOT FOUND" para músicas que
  // existem mas têm diferença de normalização).
  if (getResult.data && isUsableRecord(getResult.data)) {
    const fallbackConf = recordConfidence(getResult.data, query);
    if (fallbackConf >= 40) {
      console.log(`[LYRICS] Fallback accept: conf=${fallbackConf}`);
      return { record: getResult.data, via: 'get-fallback', confidence: fallbackConf, durationMismatch: false };
    }
  }

  if (lastHttpError) return { httpError: lastHttpError };
  console.log(`[LYRICS] NOT FOUND after ${attempts.length + 1} attempts`);
  return { notFound: true };
}

// ---------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------

export async function fetchLyricsForTrack(track) {
  if (!track) return { ok: false, status: 'unavailable' };
  const { artist, title, rawArtist, rawTitle } = resolveQuery(track);
  const queryArtist = artist || rawArtist;
  const queryTitle = title || rawTitle;
  if (!queryArtist || !queryTitle) return { ok: false, status: 'unavailable' };

  const cacheKey = lyricsCacheKeyForTrack(track);
  if (cacheKey) {
    await loadCache();
    const cached = readCache(cacheKey);
    if (cached) {
      if (cached.found === false) return { ok: false, status: 'unavailable', fromCache: true };
      return { ok: true, data: { ...cached.value, fromCache: true } };
    }
    const active = inFlight.get(cacheKey);
    if (active) return active;
  }

  const durationSeconds = Number(track?.duration) > 0 ? Number(track.duration) : 0;
  const run = (async () => {
    const result = await queryLrclib({
      artist: queryArtist,
      title: queryTitle,
      durationSeconds,
    });

    if (result.httpError) {
      return { ok: false, status: 'error', code: String(result.httpError) };
    }
    if (result.notFound || !result.record || !isUsableRecord(result.record)) {
      if (cacheKey) writeCache(cacheKey, null, false);
      return { ok: false, status: 'unavailable' };
    }
    const data = normalizeRecord(result.record);
    data.confidence = typeof result.confidence === 'number' ? result.confidence : 0;
    data.durationMismatch = result.durationMismatch === true;
    data.queriedArtist = queryArtist;
    data.queriedTitle = queryTitle;
    if (cacheKey) writeCache(cacheKey, data, true);
    emitLyrics(cacheKey, data);
    return { ok: true, data: { ...data, source: 'lrclib' } };
  })();

  if (cacheKey) inFlight.set(cacheKey, run);
  try {
    return await run;
  } finally {
    if (cacheKey) inFlight.delete(cacheKey);
  }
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
// Evento opcional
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
  prefetchLyricsForTrack,
  lyricsCacheKeyForTrack,
  parseLrc,
  onLyrics,
  invalidateLyricsCache,
};
