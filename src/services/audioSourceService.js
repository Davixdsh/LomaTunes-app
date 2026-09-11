/**
 * AudioSourceService - LomaTunes Mobile
 *
 * Encontra a MELHOR versão de áudio oficial de uma música no YouTube para o
 * modo ÁUDIO, em vez de simplesmente extrair o áudio do videoclipe.
 *
 * Fluxo:
 *  Música selecionada (título + artista identificados)
 *       ↓
 *  AudioSourceService.resolveAudioSource(track)
 *       ↓
 *  Pesquisa no YouTube por "Artista - Música"
 *       ↓
 *  Pontua cada resultado (título, artista, canal Topic/oficial, duração,
 *  marcadores de versão)
 *       ↓
 *  Encontrou versão oficial de áudio / Topic com confiança suficiente?
 *     SIM → retorna { uri, videoId, confidence, sourceType } dessa versão
 *     NÃO → fallback para o áudio do vídeo original
 *
 * Áudio e vídeo são fluxos diferentes: essa busca só é usada quando o modo
 * solicitado é ÁUDIO; o modo VÍDEO continua usando o vídeo original.
 *
 * Características:
 *  - Usa título/artista já identificados (artistService) — nunca só o canal.
 *  - Validação por duração e por marcadores de versão (Remix/Live etc.).
 *  - Nunca escolhe outra versão silenciosamente.
 *  - Cache em memória + deduplicação de buscas simultâneas.
 *  - Nunca lança exceção; falhas retornam fallback seguro.
 */

import { searchTracks } from './searchService';
import {
  getVideoId,
  getChannelName,
  normalizeName,
  cleanTitleText,
  parseArtistFromTrack,
} from './artistService';
import { getQueryData as getCentralQueryData } from './trackIdentificationService';

// ---------------------------------------------------------------------------
// Cache / deduplicação
// ---------------------------------------------------------------------------

const resolvedCache = new Map(); // key -> { uri, videoId, confidence, sourceType, title, artist, channel, at }
const inFlight = new Map(); // key -> Promise
const NEGATIVE_TTL_MS = 6 * 60 * 60 * 1000; // 6h para "não encontrado"
const POSITIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7d para encontrado
const MAX_CACHE_ENTRIES = 300;

function trackCacheKey(track) {
  if (!track) return null;
  const vid = getVideoId(track);
  if (vid) return `vid:${vid}`;
  const uri = track.uri || track.id || '';
  if (uri) return `uri:${String(uri)}`;
  const title = String(track.title || '').trim();
  const artist = String(track.artist || track.author || '').trim();
  if (title || artist) return `ta:${normalizeName(artist)}::${normalizeName(title)}`;
  return null;
}

function pruneCache() {
  if (resolvedCache.size <= MAX_CACHE_ENTRIES) return;
  const entries = Array.from(resolvedCache.entries());
  entries.sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
  const toDelete = entries.length - MAX_CACHE_ENTRIES;
  for (let i = 0; i < toDelete; i++) resolvedCache.delete(entries[i][0]);
}

function isCacheValid(entry) {
  if (!entry) return false;
  const ttl = entry.fallback ? NEGATIVE_TTL_MS : POSITIVE_TTL_MS;
  return Date.now() - (entry.at || 0) < ttl;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseDurationToSec(value) {
  if (value == null) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) {
    // yt-dlp search returns seconds as number; searchService normalizes to string,
    // but track.duration may already be number (seconds) from other sources.
    return value > 1000 ? Math.floor(value / 1000) : Math.floor(value);
  }
  const str = String(value).trim();
  if (!str) return 0;
  // Formato "mm:ss" ou "hh:mm:ss" produzido por searchService.formatDuration
  if (/^\d+:\d{2}(:\d{2})?$/.test(str)) {
    const parts = str.split(':').map(Number);
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
  }
  const num = Number(str);
  if (Number.isFinite(num)) return num > 1000 ? Math.floor(num / 1000) : Math.floor(num);
  return 0;
}

function textSimilarity(aRaw, bRaw) {
  const a = normalizeName(aRaw);
  const b = normalizeName(bRaw);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const tokensA = new Set(a.split(' ').filter(Boolean));
  const tokensB = new Set(b.split(' ').filter(Boolean));
  if (!tokensA.size || !tokensB.size) return a === b ? 1 : 0;
  let intersection = 0;
  tokensA.forEach((t) => { if (tokensB.has(t)) intersection += 1; });
  const union = new Set([...tokensA, ...tokensB]).size;
  const jaccard = intersection / Math.max(1, union);
  const containment = Math.max(
    intersection / Math.max(1, tokensA.size),
    intersection / Math.max(1, tokensB.size)
  );
  return Math.min(1, Math.max(jaccard, containment * 0.92));
}

function resolveQuery(track) {
  // Usa a identificação central (artistService/MusicBrainz) em vez de
  // parseArtistFromTrack independente — todos os serviços compartilham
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
  const rawArtist = String(
    track?.artist && track.artist !== 'Desconhecido' ? track.artist : parsed?.artist || ''
  ).trim();
  const rawTitle = String(track?.title || parsed?.title || '').trim();
  const title = cleanTitleText(rawTitle) || rawTitle;
  const artist = rawArtist || (channel && !/vevo|official|topic|labels|records|entertainment|company/i.test(channel) ? channel : '');
  return { artist: artist.trim(), title: String(title).trim(), rawArtist, rawTitle };
}

function hasMarker(title, marker) {
  return new RegExp(`\\b${marker}\\b`, 'i').test(title);
}

function isOfficialAudioTitle(title) {
  return /official audio/i.test(title);
}

function isTopicChannel(channel) {
  const c = String(channel || '').toLowerCase();
  return c.includes(' - topic') || /\btopic\b/i.test(c);
}

function channelIsOfficialForArtist(channel, artist) {
  const cn = normalizeName(channel);
  const an = normalizeName(artist);
  if (!cn || !an) return false;
  if (cn === an) return true;
  if (cn === `${an} official`) return true;
  if (cn === `${an} vevo`) return true;
  // "Artist Official" channel
  if (cn.startsWith(an) && /official/.test(cn)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Pontuação
// ---------------------------------------------------------------------------

function scoreCandidate(candidate, queryArtist, queryTitle, queryDurationSec) {
  const title = String(candidate.title || '');
  const titleLower = title.toLowerCase();
  const channel = String(candidate.artist || candidate.uploader || candidate.channelTitle || candidate.author || '');
  const channelLower = channel.toLowerCase();
  const queryArtistNorm = normalizeName(queryArtist);
  const queryTitleNorm = normalizeName(queryTitle);
  const candTitleNorm = normalizeName(title);
  const candChannelNorm = normalizeName(channel);

  let score = 0;

  // 1) Título corresponde
  const titleSim = textSimilarity(title, queryTitle);
  if (titleSim >= 0.96) score += 46;
  else if (titleSim >= 0.88) score += 36;
  else if (titleSim >= 0.74) score += 22;
  else if (titleSim >= 0.56) score += 10;
  else if (titleSim >= 0.40) score += 0;
  else score -= 18;

  // 2) Artista corresponde (canal / artista do resultado)
  const parsedCand = parseArtistFromTrack(candidate);
  const candArtistFromTitle = parsedCand?.artist ? normalizeName(parsedCand.artist) : '';
  let artistScore = -14;
  if (candChannelNorm === queryArtistNorm) artistScore = 30;
  else if (candChannelNorm && queryArtistNorm && (candChannelNorm.includes(queryArtistNorm) || queryArtistNorm.includes(candChannelNorm))) artistScore = 20;
  else if (textSimilarity(channel, queryArtist) > 0.72) artistScore = 16;
  else if (candArtistFromTitle && (candArtistFromTitle === queryArtistNorm || candArtistFromTitle.includes(queryArtistNorm) || queryArtistNorm.includes(candArtistFromTitle))) artistScore = 18;
  else if (textSimilarity(parsedCand?.artist || '', queryArtist) > 0.70) artistScore = 14;
  score += artistScore;

  // 3) Canal oficial
  if (channelIsOfficialForArtist(channel, queryArtist)) score += 16;

  // 4) Canal Topic
  if (isTopicChannel(channel)) {
    // Topic só vale se o Topic for do artista perguntado (evita Topic de outro artista)
    const topicBase = channel.toLowerCase().replace(' - topic', '').trim();
    if (normalizeName(topicBase) === queryArtistNorm || textSimilarity(topicBase, queryArtist) > 0.70) score += 24;
    else score += 8;
  }

  // 5) Indicação "Official Audio"
  if (isOfficialAudioTitle(title)) score += 28;
  else if (/\[official audio\]|\(official audio\)/i.test(title)) score += 28;

  // 6) Duração compatível
  const candDur = parseDurationToSec(candidate.duration);
  if (queryDurationSec > 0 && candDur > 0) {
    const diff = Math.abs(candDur - queryDurationSec);
    if (diff <= 2) score += 12;
    else if (diff <= 5) score += 8;
    else if (diff <= 10) score += 4;
    else if (diff <= 18) score -= 6;
    else if (diff <= 35) score -= 14;
    else score -= 22;
  }

  // 7) Penalties — Music Video / MV
  if (/\bofficial\s+music\s+video\b/i.test(titleLower) || /\bmusic\s+video\b/i.test(titleLower)) score -= 24;
  else if (/\bofficial\s+video\b/i.test(titleLower)) score -= 22;
  // "MV" genérico (K-pop) — é videoclipe; penalizar quando buscamos áudio
  if (/\b(official\s+mv|mv)\b/i.test(titleLower) && !isOfficialAudioTitle(titleLower)) {
    // Evitar falso positivo em "movement" etc.: só quando MV aparece isolado
    if (/\bmv\b/i.test(titleLower)) score -= 16;
  }

  // Live / Remix / etc. quando original NÃO é essa versão
  const queryLower = String(queryTitle).toLowerCase();
  const liveCand = /\blive\b/i.test(titleLower);
  const liveQuery = /\blive\b/i.test(queryLower);
  if (liveCand && !liveQuery) score -= 38;
  else if (liveCand && liveQuery) score += 6;

  if (/\bremix\b/i.test(titleLower) && !/\bremix\b/i.test(queryLower)) score -= 42;
  if (/\bacoustic\b/i.test(titleLower) && !/\bacoustic\b/i.test(queryLower)) score -= 34;
  if (/\binstrumental\b/i.test(titleLower) && !/\binstrumental\b/i.test(queryLower)) score -= 36;
  if (/\bcover\b/i.test(titleLower) && !/\bcover\b/i.test(queryLower)) score -= 40;
  if (/\bsped\s*up\b/i.test(titleLower) && !/\bsped/i.test(queryLower)) score -= 36;
  if (/\bslowed\b/i.test(titleLower) && !/\bslowed/i.test(queryLower)) score -= 36;
  if (/\bextended\b/i.test(titleLower) && !/\bextended\b/i.test(queryLower)) score -= 28;
  if (/\b(japanese|english|korean) version\b/i.test(titleLower) && !queryLower.includes('version')) score -= 28;
  if (/\bnightcore\b/i.test(titleLower) && !/\bnightcore\b/i.test(queryLower)) score -= 32;

  // Lyric video sem ser official audio — penalizar moderado (áudio oficial é preferido)
  if (/\blyric\b/i.test(titleLower) && !isOfficialAudioTitle(titleLower)) score -= 14;

  // Fan upload: canal não bate com artista, não é Topic nem oficial
  const isFanUpload = artistScore < 8 && !isTopicChannel(channel) && !channelIsOfficialForArtist(channel, queryArtist);
  if (isFanUpload) score -= 10;

  // Bônus leve quando título é exatamente "Artista - Música" (formato canônico de áudio)
  if (titleSim >= 0.92 && candChannelNorm === queryArtistNorm) score += 6;

  return Math.round(score);
}

function candidateSourceType(candidate) {
  const title = String(candidate.title || '');
  const channel = String(candidate.artist || candidate.uploader || '');
  if (isOfficialAudioTitle(title)) return 'Official Audio';
  if (isTopicChannel(channel)) return 'Topic';
  if (/official/i.test(title) && /audio/i.test(title)) return 'Official Audio';
  if (channelIsOfficialForArtist(channel, candidate.artist || '')) return 'Official Channel';
  return 'Audio';
}

// ---------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------

/**
 * Encontra (ou reutiliza do cache) a melhor versão de áudio oficial no
 * YouTube para a faixa informada. Nunca lança; em falha retorna fallback.
 *
 * @param {object} track - Faixa original (com title/artist/uri/duration)
 * @param {object} options - { force: boolean }
 * @returns {Promise<{ uri, videoId, title, artist, channel, confidence, sourceType, fromCache, fallback, fallbackReason }>}
 */
export async function resolveAudioSource(track, options = {}) {
  const force = options && options.force === true;
  if (!track || (!track.title && !track.uri)) {
    return { uri: track?.uri || null, videoId: getVideoId(track) || null, fallback: true, fallbackReason: 'no-query', confidence: 0, sourceType: 'fallback' };
  }

  const cacheKey = trackCacheKey(track);
  if (!force && cacheKey) {
    const cached = resolvedCache.get(cacheKey);
    if (cached && isCacheValid(cached)) {
      return { ...cached, fromCache: true };
    }
    const inflight = inFlight.get(cacheKey);
    if (inflight) return inflight;
  }

  const { artist: queryArtist, title: queryTitle } = resolveQuery(track);
  if (!queryArtist || !queryTitle) {
    const fallback = {
      uri: track.uri || null,
      videoId: getVideoId(track) || null,
      title: queryTitle || track.title || '',
      artist: queryArtist || '',
      channel: getChannelName(track) || '',
      confidence: 0,
      sourceType: 'fallback',
      fallback: true,
      fallbackReason: 'missing-artist-title',
      at: Date.now(),
    };
    if (cacheKey) {
      resolvedCache.set(cacheKey, fallback);
      pruneCache();
    }
    return { ...fallback, fromCache: false };
  }

  const run = (async () => {
    const queryDurationSec = parseDurationToSec(track.duration);
    console.log('[AUDIO SEARCH] Procurando versão de áudio');
    console.log(`[AUDIO SEARCH] Título: ${queryTitle}`);
    console.log(`[AUDIO SEARCH] Artista: ${queryArtist}`);

    const query = `${queryArtist} - ${queryTitle}`;
    let searchResult;
    try {
      searchResult = await searchTracks(query, { maxResults: 18, useCache: false });
    } catch (error) {
      console.warn('[AUDIO SEARCH] Falha na busca:', error?.message);
      const fallback = {
        uri: track.uri || null,
        videoId: getVideoId(track) || null,
        title: queryTitle,
        artist: queryArtist,
        channel: getChannelName(track) || '',
        confidence: 0,
        sourceType: 'fallback',
        fallback: true,
        fallbackReason: 'search-error',
        at: Date.now(),
      };
      if (cacheKey) { resolvedCache.set(cacheKey, fallback); pruneCache(); }
      console.log('[AUDIO SEARCH] Nenhuma versão oficial encontrada');
      console.log('[AUDIO] Usando fallback existente');
      return fallback;
    }

    const candidates = Array.isArray(searchResult?.tracks) ? searchResult.tracks : [];
    if (!candidates.length) {
      const fallback = {
        uri: track.uri || null,
        videoId: getVideoId(track) || null,
        title: queryTitle,
        artist: queryArtist,
        channel: getChannelName(track) || '',
        confidence: 0,
        sourceType: 'fallback',
        fallback: true,
        fallbackReason: 'no-results',
        at: Date.now(),
      };
      if (cacheKey) { resolvedCache.set(cacheKey, fallback); pruneCache(); }
      console.log('[AUDIO SEARCH] Nenhuma versão oficial encontrada');
      console.log('[AUDIO] Usando fallback existente');
      return fallback;
    }

    // Pontuar todos os candidatos
    const scored = candidates.map((cand) => {
      const score = scoreCandidate(cand, queryArtist, queryTitle, queryDurationSec);
      // Confiança 0..100 mapeada a partir do score
      // score ~ 40 → confiança ~ 70, score ~ 60 → 90, score 80+ → 100
      let confidence = Math.round(Math.min(100, Math.max(0, 45 + score * 0.75)));
      // Topic/Official Audio com artista/título batendo deve ter confiança alta
      if (isOfficialAudioTitle(cand.title || '') && textSimilarity(cand.title || '', queryTitle) > 0.70) {
        confidence = Math.max(confidence, 86);
      }
      return { candidate: cand, score, confidence };
    });

    scored.sort((a, b) => b.score - a.score);
    const best = scored[0];

    // Limiar de confiança para aceitar como áudio oficial sem arriscar outra música
    const ACCEPT_THRESHOLD_SCORE = 22;
    const ACCEPT_THRESHOLD_CONF = 62;

    if (!best || best.score < ACCEPT_THRESHOLD_SCORE || best.confidence < ACCEPT_THRESHOLD_CONF) {
      const fallback = {
        uri: track.uri || null,
        videoId: getVideoId(track) || null,
        title: queryTitle,
        artist: queryArtist,
        channel: getChannelName(track) || '',
        confidence: best ? best.confidence : 0,
        sourceType: 'fallback',
        fallback: true,
        fallbackReason: 'low-confidence',
        at: Date.now(),
      };
      if (cacheKey) { resolvedCache.set(cacheKey, fallback); pruneCache(); }
      console.log('[AUDIO SEARCH] Nenhuma versão oficial encontrada');
      console.log(`[AUDIO SEARCH] Melhor candidato confiança: ${best ? best.confidence : 0}% (abaixo do limiar)`);
      console.log('[AUDIO] Usando fallback existente');
      return fallback;
    }

    const chosen = best.candidate;
    const videoId = getVideoId(chosen) || chosen.id || null;
    const uri = chosen.uri || (videoId ? `https://www.youtube.com/watch?v=${videoId}` : track.uri);
    const channel = String(chosen.artist || chosen.uploader || chosen.channelTitle || '');
    const sourceType = candidateSourceType(chosen);

    const result = {
      uri,
      videoId,
      title: chosen.title || queryTitle,
      artist: queryArtist,
      channel,
      confidence: best.confidence,
      sourceType,
      score: best.score,
      fallback: false,
      at: Date.now(),
    };

    if (cacheKey) {
      resolvedCache.set(cacheKey, result);
      pruneCache();
    }

    console.log('[AUDIO SEARCH] Resultado encontrado');
    console.log(`[AUDIO SEARCH] Tipo: ${sourceType}`);
    console.log(`[AUDIO SEARCH] Canal: ${channel || 'desconhecido'}`);
    console.log(`[AUDIO SEARCH] Confiança: ${best.confidence}%`);
    console.log(`[AUDIO] Usando versão de áudio: ${videoId || uri}`);
    return result;
  })();

  if (cacheKey) inFlight.set(cacheKey, run);
  try {
    const result = await run;
    return { ...result, fromCache: false };
  } finally {
    if (cacheKey) inFlight.delete(cacheKey);
  }
}

/** Invalida o cache de áudio para uma faixa (ex.: identificação mudou). */
export function invalidateAudioSourceCache(track) {
  const key = trackCacheKey(track);
  if (!key) return false;
  return resolvedCache.delete(key);
}

export function clearAudioSourceCache() {
  resolvedCache.clear();
  inFlight.clear();
}

/** Retorna a entrada em cache (se houver e ainda válida) sem disparar busca. */
export function getCachedAudioSource(track) {
  const key = trackCacheKey(track);
  if (!key) return null;
  const entry = resolvedCache.get(key);
  if (!entry || !isCacheValid(entry)) return null;
  return { ...entry, fromCache: true };
}

export default {
  resolveAudioSource,
  getCachedAudioSource,
  invalidateAudioSourceCache,
  clearAudioSourceCache,
};
