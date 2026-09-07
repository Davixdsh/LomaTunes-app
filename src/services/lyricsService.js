/**
 * LyricsService - LomaTunes Mobile
 *
 * Integração com a API pública do LRCLIB (https://lrclib.net) para buscar
 * letras sincronizadas (LRC) ou letras simples de uma música.
 *
 * Fluxo:
 *  1. Usa o título/artista identificados pelo sistema atual (MusicBrainz /
 *     parse local) para montar a consulta — nunca o canal do YouTube.
 *  2. Consulta /api/get (match exato). Se não encontrar, consulta /api/search
 *     (fuzzy) e escolhe o melhor registro disponível.
 *  3. Normaliza a resposta para { synced, lines:[{time,text}], plainText }.
 *  4. Mantém cache local (chave artista+título) para evitar chamadas
 *     repetidas e também um cache "negativo" curto para músicas sem letra.
 *  5. Nunca lança exceção: falha/ausência retorna um status seguro para o
 *     Player apenas exibir "Letras não disponíveis".
 *
 * Observação: LRCLIB exige um User-Agent que identifique o aplicativo.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  normalizeName,
  cleanTitleText,
  parseArtistFromTrack,
  getChannelName,
} from './artistService';

const LRCLIB_BASE = 'https://lrclib.net';
const STORAGE_KEY = '@loma_lyrics_cache_v1';
const REQUEST_TIMEOUT_MS = 10000;
const CACHE_MAX_ENTRIES = 400;
// Resultados encontrados valem 30 dias; "não encontrada" 24h (evita repetir
// consultas inúteis na mesma sessão sem impedir que uma letra nova apareça).
const HIT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 24 * 60 * 60 * 1000;
// LRCLIB pede um User-Agent descritivo (formato AppName/Version (link)).
const USER_AGENT = 'LomaTunes/1.0 (https://github.com/lomatunes)';

let memoryCache = null;
let loadPromise = null;
const inFlight = new Map(); // cacheKey -> Promise
const listeners = new Set();

// ---------------------------------------------------------------------------
// Cache (AsyncStorage, um único bucket com limite de entradas)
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
    // Limita o tamanho do cache (remove as entradas mais antigas).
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
  // Montagem manual da query (encodeURIComponent) para não depender de
  // URLSearchParams no Hermes/Android.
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

/** Converte um tempo LRC "[mm:ss.xx]" (ou "[mm:ss]") em segundos. */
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

/** Interpreta um texto LRC em linhas sincronizadas { time, text }. */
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
  // Remove timestamps duplicados da mesma linha.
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

function isUsableRecord(record, { preferSynced = false } = {}) {
  if (!record || record.instrumental === true) return false;
  const synced = String(record?.syncedLyrics || '').trim();
  const plain = String(record?.plainLyrics || '').trim();
  if (preferSynced) return !!synced;
  return !!synced || !!plain;
}

/**
 * Escolhe o melhor registro da /api/search: primeiro um com letra sincronizada
 * (dentro de ±2s da duração quando ela é conhecida), depois letra simples.
 */
function pickBestSearchResult(results, targetDuration) {
  if (!Array.isArray(results) || !results.length) return null;
  const candidates = results.filter((record) => isUsableRecord(record, { preferSynced: true }));
  if (!candidates.length) {
    return results.find((record) => isUsableRecord(record)) || null;
  }
  if (targetDuration > 0) {
    const byDuration = candidates.find((record) => {
      const duration = Number(record?.duration) || 0;
      return duration > 0 && Math.abs(duration - targetDuration) <= 2;
    });
    if (byDuration) return byDuration;
  }
  return candidates[0];
}

// ---------------------------------------------------------------------------
// Consulta ao LRCLIB
// ---------------------------------------------------------------------------

async function queryLrclib({ artist, title, durationSeconds }) {
  const params = {
    artist_name: artist,
    track_name: title,
    duration: durationSeconds > 0 ? Math.round(durationSeconds) : undefined,
  };

  // 1) /api/get — match exato (normalizado) por artista + título.
  const getResult = await fetchJson('/api/get', params);
  if (getResult.data && isUsableRecord(getResult.data)) {
    return { record: getResult.data, via: 'get' };
  }
  // Instrumental ou registro sem letra no /get não descarta a busca abaixo:
  // o /search pode encontrar outra versão com letra.
  if (getResult.httpError && getResult.httpError !== 'network') {
    // Erro definitivo (5xx/401...) do /get: ainda tenta a busca; se a busca
    // também falhar, o erro é reportado.
  }

  // 2) /api/search — busca difusa; escolhe o melhor registro utilizável.
  const searchResult = await fetchJson('/api/search', {
    track_name: title,
    artist_name: artist,
    duration: params.duration,
  });
  if (searchResult.data) {
    const results = Array.isArray(searchResult.data) ? searchResult.data : [];
    const best = pickBestSearchResult(results, params.duration || 0);
    if (best) return { record: best, via: 'search' };
    if (!getResult.notFound && !getResult.httpError) {
      // /get retornou um registro instrumental/ sem letra: usar seu estado.
      return { record: getResult.data, via: 'get' };
    }
    return { notFound: true };
  }
  if (getResult.data) return { record: getResult.data, via: 'get' };
  if (getResult.httpError || searchResult.httpError) {
    return { httpError: getResult.httpError || searchResult.httpError };
  }
  return { notFound: true };
}

// ---------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------

/**
 * Busca (com cache) a letra de uma faixa usando artista/título identificados.
 *
 * Retorno (nunca lança):
 *  - { ok: true, data: { title, artist, synced, lines, plainText, duration, source } }
 *  - { ok: false, status: 'unavailable' }  → sem letra conhecida
 *  - { ok: false, status: 'error', code }   → falha de rede/API (tentar de novo depois)
 */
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
    // Evita chamadas duplicadas simultâneas para a mesma música.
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

/**
 * Pré-carrega a letra de uma faixa em segundo plano (usada pelo prefetch das
 * próximas músicas). Nunca lança e nunca bloqueia a reprodução.
 */
export async function prefetchLyricsForTrack(track) {
  try {
    return await fetchLyricsForTrack(track);
  } catch (error) {
    console.warn('[LyricsService] Pré-carga de letra falhou:', error?.message);
    return { ok: false, status: 'error' };
  }
}

// ---------------------------------------------------------------------------
// Evento opcional (interface pode acompanhar a chegada de letras)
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

/** Invalida o cache de uma faixa (ex.: quando a identificação muda). */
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
