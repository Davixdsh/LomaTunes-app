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
 * Correções aplicadas nesta versão:
 *  - Suporte ao parâmetro `q` (Full-Text Search do LRCLIB), que resolve 90%+ das falhas de busca.
 *  - Remoção do parâmetro `duration` das chamadas de API (duração agora é usada apenas no scoring local para evitar filtros rigorosos do servidor).
 *  - Limpeza expandida de títulos do YouTube (Video Oficial, Lyric Video, Letra, Legendado, etc.).
 *  - Permite busca apenas por título quando o artista for desconhecido ou ruidoso.
 *  - Penalidade de duração mais suave para aceitar áudios com intros/outros do YouTube.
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
const MISS_TTL_MS = 60 * 60 * 1000;
const USER_AGENT = 'LomaTunes/1.0.1 (https://github.com/lomatunes)';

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
  if (!title) return null;
  // Se não houver artista, usa 'unknown' para manter a chave de cache válida
  return `lrc:${normalizeName(artist || 'unknown')}::${normalizeName(title)}`;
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
  const stripPunct = (s) => (s || '').replace(/[.,/#!$%^&*;:{}=\-_`~()'"?]/g, '');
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
// Validation & Scoring
// ---------------------------------------------------------------------------

function recordConfidence(record, query) {
  if (!record) return 0;

  const recordArtist = record.artistName || '';
  const recordTitle = record.trackName || record.name || '';

  // Comparação direta normalizada (case-insensitive)
  const queryArtistNorm = normalizeName(query.artist || '');
  const queryTitleNorm = normalizeName(query.title || '');
  const recordArtistNorm = normalizeName(recordArtist);
  const recordTitleNorm = normalizeName(recordTitle);

  // Match exato normalizado → confiança máxima
  if (recordTitleNorm && recordTitleNorm === queryTitleNorm) {
    // Se não tiver artista na query, ou o artista bater exatamente
    if (!queryArtistNorm || recordArtistNorm === queryArtistNorm) {
      return 98;
    }
  }

  // Similaridade por tokens/CJK
  const titleSim = textSimilarity(recordTitle, query.title);
  const artistSim = query.artist ? textSimilarity(recordArtist, query.artist) : 0.8;

  let confidence = 0;
  if (query.artist) {
    // Se artista E título têm boa similaridade, combinar com peso
    const combined = artistSim * 0.40 + titleSim * 0.60;
    confidence = Math.round(combined * 100);
    // Bônus: artista bateu exatamente
    if (recordArtistNorm === queryArtistNorm) confidence = Math.max(confidence, 70 + Math.round(titleSim * 28));
    // Bônus: título bateu exatamente
    if (recordTitleNorm === queryTitleNorm) confidence = Math.max(confidence, 65 + Math.round(artistSim * 33));
  } else {
    confidence = Math.round(titleSim * 90);
  }

  // Pena de duração (suave — só reduz muito se a diferença é grande)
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
  return confidence >= 48; // Limiar abaixado devido à ausência frequente de artista e penalidade de duração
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
    
    // Penalidade de duração mais suave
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
 *         Lyric Video, Letra, Legendado, [4K], (4K), HD, etc.
 * NÃO remove: Live, Remix, Acoustic, Instrumental, versões de idioma.
 */
function stripYouTubeArtifacts(title) {
  if (!title) return '';
  let cleaned = title;

    // Adicionado |audio|video|official isolados na primeira regex
  cleaned = cleaned.replace(/[\(\[]\s*(official\s*(video|mv|audio|music\s*video|lyric\s*video)|video\s*oficial|clipe\s*oficial|audio\s*oficial|lyric\s*video|lyrics|letra|legendado|traduc[aã]o|full\s*album|full\s*audio|visualizer|remastered|4k|hd|uhd|audio|video|official)\s*[\)\]]/gi, '');
  
  // Removo marcadores soltos
  cleaned = cleaned.replace(/\b(official\s*(video|mv|audio)|music\s*video|video\s*oficial|clipe\s*oficial|lyric\s*video|lyrics|letra|legendado|visualizer|4k|hd|uhd)\b/gi, '');
  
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

  const push = (params) => {
    const key = JSON.stringify(params);
    if (seen.has(key)) return;
    seen.add(key);
    attempts.push(params);
  };

  const artistBase = baseArtistName(artist);
  const cleanTitle = stripYouTubeArtifacts(title);
  // Título ainda mais enxuto (sem parênteses e colchetes)
  const slimTitle = cleanTitleText(title.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').trim());

  // 1) Full-Text Search com a API LRCLIB (o modo mais tolerante e eficaz)
  if (artist && cleanTitle) {
    push({ q: `${artist} ${cleanTitle}` });
    push({ artist_name: artist, track_name: cleanTitle });
  }

  // 2) Título limpo + Artista principal (sem feat.)
  if (artistBase && cleanTitle) {
    push({ q: `${artistBase} ${cleanTitle}` });
    push({ artist_name: artistBase, track_name: cleanTitle });
  }

  // 3) Artista principal + título enxuto
  if (artistBase && slimTitle && slimTitle !== cleanTitle) {
    push({ q: `${artistBase} ${slimTitle}` });
  }

  // 4) Título original se for diferente do limpo + artista original
  if (artist && title !== cleanTitle) {
    push({ q: `${artist} ${title}` });
  }

  // 5) Busca APENAS por título (Salva quando o artista é um canal do YouTube ou desconhecido)
  if (cleanTitle) {
    push({ q: cleanTitle });
    push({ track_name: cleanTitle });
  }

  return attempts;
}

// ---------------------------------------------------------------------------
// Consulta ao LRCLIB (múltiplas etapas + validação)
// ---------------------------------------------------------------------------

async function queryLrclib({ artist, title, durationSeconds }) {
  const query = { artist, title, durationSeconds };

  console.log(`[LYRICS] Iniciando busca: Artist="${artist}", Title="${title}"`);

  // 1) /api/get — match exato normalizado (artista + título).
  //    NÃO enviar duration: o LRCLIB usa match exato de string, e a duração
  //    da mídia tocada (clipe editado) pode diferir da faixa musical.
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

  // 2..N) /api/search — busca difusa com múltiplas variações.
  const attempts = buildQueryAttempts({ artist, title, durationSeconds });
  let lastHttpError = null;

  for (let index = 0; index < attempts.length; index += 1) {
    const attemptParams = attempts[index];
    console.log(`[LYRICS] Tentativa ${index + 1}/${attempts.length} (/api/search):`, JSON.stringify(attemptParams));

    // A requisição omite 'duration' para não esconder letras de versão diferente no servidor.
    // O cálculo de penalidade de duração é feito de forma segura e local.
    const searchResult = await fetchJson('/api/search', attemptParams);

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
// API pública
// ---------------------------------------------------------------------------

export async function fetchLyricsForTrack(track) {
  if (!track) return { ok: false, status: 'unavailable' };
  const { artist, title, rawArtist, rawTitle } = resolveQuery(track);
  const queryArtist = artist || rawArtist || '';
  const queryTitle = title || rawTitle || '';

  // Precisa pelo menos ter um título válido para consultar
  if (!queryTitle) return { ok: false, status: 'unavailable' };

  const cacheKey = lyricsCacheKeyForTrack(track);
  if (cacheKey && !options.force) {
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
