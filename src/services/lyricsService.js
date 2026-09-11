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
import { getQueryData as getCentralQueryData } from './trackIdentificationService';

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
  // Usa a identificação central (artistService/MusicBrainz) em vez de
  // parseArtistFromTrack independente — áudio, vídeo e letras compartilham
  // o mesmo resultado de artista + título.
  const central = getCentralQueryData(track);
  if (central?.artist && central?.title) {
    return {
      artist: central.artist.trim(),
      title: central.titleClean || central.title,
      rawArtist: central.artist,
      rawTitle: central.title,
    };
  }
  // Fallback: parse local (quando a identificação central ainda não rodou).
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

// ---------------------------------------------------------------------------
// Validação por confiança (evita letra de OUTRA música parecida)
// ---------------------------------------------------------------------------

/** Similaridade entre dois textos normalizados (tokens, 0..1). */
function textSimilarity(aRaw, bRaw) {
  const a = normalizeName(aRaw);
  const b = normalizeName(bRaw);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const tokensA = new Set(a.split(' ').filter(Boolean));
  const tokensB = new Set(b.split(' ').filter(Boolean));
  if (!tokensA.size || !tokensB.size) return a === b ? 1 : 0;
  let intersection = 0;
  tokensA.forEach((token) => {
    if (tokensB.has(token)) intersection += 1;
  });
  // Título/artista são curtos: penalizar quando um lado tem muitos tokens que
  // o outro não tem (ex.: "Magnetic (Sped Up)" vs "Magnetic").
  const union = new Set([...tokensA, ...tokensB]).size;
  const jaccard = intersection / Math.max(1, union);
  // Containment ajuda quando um texto é subconjunto do outro (palavras-chave
  // em ordem diferente, pequenos sufixos de versão).
  const containment = Math.max(
    intersection / Math.max(1, tokensA.size),
    intersection / Math.max(1, tokensB.size)
  );
  return Math.min(1, Math.max(jaccard, containment * 0.92));
}

/**
 * Confiança (0..100) de um registro do LRCLIB em relação à consulta feita.
 * Pondera artista e título; nunca aceita apenas o primeiro resultado.
 */
function recordConfidence(record, query) {
  if (!record) return 0;
  const artistSim = textSimilarity(record.artistName, query.artist);
  const titleSim = textSimilarity(record.trackName || record.name, query.title);
  const combined = artistSim * 0.45 + titleSim * 0.55;
  // A duração informada pelo LRCLIB muito diferente da mídia reproduzida
  // indica versões diferentes (clipe com cena/edição ≠ faixa musical): reduz
  // a confiança para tentar uma correspondência melhor antes de aceitar.
  let confidence = Math.round(combined * 100);
  const recordDuration = Number(record?.duration) || 0;
  const mediaDuration = Number(query.durationSeconds) || 0;
  if (confidence >= 60 && recordDuration > 0 && mediaDuration > 0) {
    const diff = Math.abs(recordDuration - mediaDuration);
    const tolerance = Math.max(12, mediaDuration * 0.12);
    if (diff > tolerance) {
      confidence = Math.max(40, confidence - 25);
    }
  }
  return Math.min(100, Math.max(0, confidence));
}

/** É aceitável exibir a letra deste registro para esta consulta? */
function confidenceAccepted(confidence) {
  return confidence >= 62;
}

/** Tempo decorrido (segundos) desde o início até o instante em que a linha
 * cuja duração mais se aproxima da mídia (para escolher a versão do registro). */
function durationDistance(record, targetDuration) {
  const recordDuration = Number(record?.duration) || 0;
  if (!recordDuration || !targetDuration) return 0; // desconhecida: neutro
  return Math.abs(recordDuration - targetDuration);
}

/**
 * Seleciona o melhor registro de uma lista da /api/search comparando com a
 * consulta real (confiança) — nunca aceita cegamente o primeiro resultado.
 * Retorna { record, confidence } ou null.
 */
function pickBestMatch(results, query) {
  if (!Array.isArray(results) || !results.length) return null;
  let best = null;
  let bestScore = -1;
  const targetDuration = Number(query.durationSeconds) || 0;
  results.forEach((record) => {
    if (!isUsableRecord(record)) return;
    const confidence = recordConfidence(record, query);
    if (!confidenceAccepted(confidence)) return;
    // Preferir letra sincronizada; entre registros válidos, o de duração mais
    // próxima da mídia (mesma versão) ganha.
    const synced = !!String(record?.syncedLyrics || '').trim();
    const durationPenalty = targetDuration > 0
      ? Math.min(40, durationDistance(record, targetDuration) / 2)
      : 0;
    const score = confidence - durationPenalty + (synced ? 8 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = { record, confidence };
    }
  });
  return best;
}

/** Remove "feat./ft." e tudo que vier depois (artista principal da faixa). */
function baseArtistName(artist) {
  const parts = String(artist || '').split(/\s+(?:feat\.?|ft\.?|featuring)\s+/i);
  const base = (parts[0] || '').trim();
  return base.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
}

/** Gera variações controladas de consulta (evita spam no LRCLIB). */
function buildQueryAttempts({ artist, title, durationSeconds }) {
  const attempts = [];
  const seen = new Set();
  const push = (attemptArtist, attemptTitle) => {
    const key = `${normalizeName(attemptArtist)}::${normalizeName(attemptTitle)}`;
    if (!attemptArtist || !attemptTitle || seen.has(key)) return;
    seen.add(key);
    attempts.push({ artist: attemptArtist, title: attemptTitle });
  };
  const artistBase = baseArtistName(artist);
  // 1) Consulta principal (o que o MusicBrainz/parse identificou).
  push(artist, title);
  // 2) Artista principal (sem feat.) + título — cobre bancos que gravam a
  //    faixa apenas com o artista principal.
  push(artistBase, title);
  // 3) Título ainda mais enxuto (sem parênteses de marcador e sufixos) para
  //    o caso de o título do banco ser mais limpo que o do YouTube.
  const slimTitle = cleanTitleText(title.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').trim());
  push(artist, slimTitle);
  // 4) Última tentativa controlada: título + artista principal; somente
  //    registros com confiança suficiente são aceitos na validação.
  if (artistBase !== artist) push(artistBase, slimTitle);
  return attempts.map((attempt) => ({
    ...attempt,
    durationSeconds,
  }));
}

// ---------------------------------------------------------------------------
// Consulta ao LRCLIB (múltiplas etapas + validação)
// ---------------------------------------------------------------------------

/**
 * Consulta o LRCLIB em até 4 etapas controladas:
 *  1. /api/get com a consulta principal (match exato normalizado).
 *  2. /api/search com a consulta principal.
 *  3. /api/search com variações normalizadas (sem feat., título limpo).
 *  4. /api/search derradeiro (artista principal + título limpo).
 * Cada resultado é validado por confiança (artista + título + duração).
 */
async function queryLrclib({ artist, title, durationSeconds }) {
  const query = { artist, title, durationSeconds };
  const roundedDuration = durationSeconds > 0 ? Math.round(durationSeconds) : undefined;
  // O /api/get não recebe duração: o match é por artista + título e não esconde
  // uma letra existente quando a mídia tocada é um clipe com edição diferente.
  const params = {
    artist_name: artist,
    track_name: title,
    duration: undefined,
  };

  // 1) /api/get — match exato normalizado (artista + título).
  const getResult = await fetchJson('/api/get', params);
  if (getResult.data) {
    const confidence = recordConfidence(getResult.data, query);
    if (isUsableRecord(getResult.data) && confidenceAccepted(confidence)) {
      return {
        record: getResult.data,
        via: 'get',
        confidence,
        durationMismatch: confidence < 75,
      };
    }
    // Instrumental ou registro sem letra no /get não descarta a busca: o
    // /search pode encontrar outra versão com letra.
  } else if (getResult.httpError && getResult.httpError !== 'network' && getResult.httpError !== 404) {
    // Erro definitivo (5xx/401...): ainda tenta a busca; se ela também
    // falhar, o erro é reportado ao chamador.
  }

  // 2..4) /api/search — busca difusa em etapas, sempre validando por
  // confiança. Cada etapa só roda se a anterior não achou nada aceitável. A
  // duração estreita apenas a PRIMEIRA busca; nas seguintes ela é omitida para
  // o banco não esconder letras cuja versão tem duração diferente da mídia
  // (clipe ≠ faixa) — a validação final compara a duração dos candidatos.
  const attempts = buildQueryAttempts({ artist, title, durationSeconds });
  let lastHttpError = getResult.httpError || null;
  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index];
    const searchResult = await fetchJson('/api/search', {
      track_name: attempt.title,
      artist_name: attempt.artist,
      duration: index === 0 ? roundedDuration : undefined,
    });
    if (searchResult.httpError && searchResult.httpError !== 'network') {
      lastHttpError = searchResult.httpError;
      continue;
    }
    if (searchResult.data) {
      const results = Array.isArray(searchResult.data) ? searchResult.data : [];
      const best = pickBestMatch(results, attempt);
      if (best) {
        // Versões muito diferentes: a letra ainda é exibida (nunca inventar
        // deslocamento), mas o Player é avisado para não forçar sincronia.
        const mismatch = Number(best.record?.duration) > 0 &&
          Number(durationSeconds) > 0 &&
          Math.abs(Number(best.record.duration) - Number(durationSeconds)) >
            Math.max(12, (Number(durationSeconds) || 0) * 0.12);
        return {
          record: best.record,
          via: 'search',
          confidence: best.confidence,
          durationMismatch: mismatch,
        };
      }
    }
    if (searchResult.httpError === 'network') {
      lastHttpError = 'network';
      break; // Sem rede: não adianta tentar as próximas etapas.
    }
  }

  if (getResult.data) return { record: getResult.data, via: 'get', confidence: 40 };
  if (lastHttpError) return { httpError: lastHttpError };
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
    // Confiança da correspondência e possível diferença de versão (clipe com
    // cena/edição ≠ faixa musical). Nunca aplicamos deslocamento artificial;
    // o Player apenas usa esses campos para escolher/tolerar a sincronia.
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
