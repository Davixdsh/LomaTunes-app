import { personalizeQueue } from './musicPreferencesService';
/**
 * RecommendationService - LomaTunes Mobile
 *
 * Gera e mantém a fila automática de músicas relacionadas, combinando:
 *  1. Músicas do mesmo artista que o usuário já ouviu (histórico / mais tocadas)
 *  2. Resultados de busca pelo artista (relevância/popularidade atual)
 *  3. Expansão gradual quando o artista tem poucas músicas (outros artistas do
 *     gosto do usuário, buscas ampliadas)
 *
 * REGRA PRINCIPAL (fila atual): uma mesma música não pode aparecer duas vezes
 * na mesma fila. A deduplicação é feita em DOIS níveis:
 *  - vídeo (videoId/URI), identidade confiável da mídia;
 *  - música (artista + título normalizados), para não empilhar versões do
 *    mesmo hit (official, audio, lyric) lado a lado.
 *
 * A fila nunca bloqueia a reprodução: é construída/estendida em segundo plano.
 */

import { getMostPlayed, getHistory } from './musicService';
import { isMusicCandidate } from './musicContentPolicy';
import { logEvent } from './diagnosticsService';
import { searchTracks } from './searchService';
import {
  parseArtistFromTrack,
  normalizeName,
  cleanTitleText,
  getChannelName,
  sameTrack,
} from './artistService';

// Variações de consulta para encontrar mais músicas do mesmo artista. A
// primeira é a mais direta; as demais são usadas em extensões da fila.
const QUERY_VARIANTS = [
  (artist) => artist,
  (artist) => `${artist} música`,
  (artist) => `${artist} official audio`,
  (artist) => `${artist} - topic`,
  (artist) => `${artist} lyrics`,
];

// Últimas variações usadas somente quando as buscas diretas pelo artista se
// esgotam e a fila ainda precisa de conteúdo.
const FALLBACK_QUERIES = [
  (artist) => `${artist} top hits`,
  (artist) => `${artist} playlist`,
];

export function trackIdentityKey(track) {
  if (!track) return null;
  const videoId = track.id || track.videoId;
  if (videoId && typeof videoId === 'string' && /^[A-Za-z0-9_-]{6,}$/.test(videoId)) {
    return `vid:${videoId}`;
  }
  if (track.uri) return `uri:${track.uri}`;
  if (track.title) return `title:${normalizeName(track.title)}`;
  return null;
}

/**
 * Identidade da MÚSICA (e não do vídeo): artista + título normalizados. Usada
 * para evitar que versões diferentes do mesmo hit ocupem a mesma fila.
 */
export function musicIdentityKey(track) {
  if (!track) return null;
  const parsed = parseArtistFromTrack(track);
  const artist = normalizeArtistAlias(
    parsed?.artist || track.artist || track.author || track.uploader ||
    track.channelTitle || getChannelName(track) || ''
  );
  const title = normalizeName(cleanTitleText(parsed?.title || track.title || ''));
  if (!title) return null;
  return `song:${artist || '?'}::${title}`;
}

/** Remove sufixos de canal (vevo, official, topic...) antes de comparar. */
export function normalizeArtistAlias(name) {
  let value = normalizeName(name);
  value = value
    .replace(/\s*(vevo|official|topic|hq|channel)\s*$/g, '')
    .trim();
  return value;
}

// ---------------------------------------------------------------------------
// Registro de IDs já utilizados (vídeo e música)
// ---------------------------------------------------------------------------

function createSeen(tracks = [], blockedKeys = []) {
  const seen = { videos: new Set(), songs: new Set() };
  (blockedKeys || []).forEach((key) => {
    if (key) seen.videos.add(key);
  });
  (tracks || []).forEach((track) => markSeen(seen, track));
  return seen;
}

function markSeen(seen, track) {
  const videoKey = trackIdentityKey(track);
  if (videoKey) seen.videos.add(videoKey);
  const songKey = musicIdentityKey(track);
  if (songKey) seen.songs.add(songKey);
}

function isSeen(seen, track) {
  const videoKey = trackIdentityKey(track);
  if (videoKey && seen.videos.has(videoKey)) return true;
  const songKey = musicIdentityKey(track);
  if (songKey && seen.songs.has(songKey)) return true;
  return false;
}

function dedupeAndSlice(tracks, seen, limit) {
  const result = [];
  if (limit <= 0) return result;
  for (const track of tracks) {
    if (!track || !track.uri || !isMusicCandidate(track)) continue;
    if (isSeen(seen, track)) continue;
    markSeen(seen, track);
    result.push(track);
    if (result.length >= limit) break;
  }
  return result;
}

function referenceArtistNames(track) {
  const parsed = parseArtistFromTrack(track);
  const names = new Set();
  if (track?.artist) names.add(track.artist);
  if (track?.author) names.add(track.author);
  if (parsed?.artist) names.add(parsed.artist);
  (parsed?.artists || []).forEach((artist) => names.add(artist));
  return Array.from(names).map(normalizeArtistAlias).filter(Boolean);
}

function namesOverlap(aliasA, aliasB) {
  if (!aliasA || !aliasB) return false;
  if (aliasA === aliasB) return true;
  if (aliasA.length >= 5 && (aliasA.includes(aliasB) || aliasB.includes(aliasA))) return true;
  return false;
}

/** Diz se uma faixa candidata pertence ao artista de referência. */
export function belongsToArtist(candidate, referenceTrack) {
  const references = referenceArtistNames(referenceTrack);
  if (!references.length) return true; // sem referência não há como filtrar

  const candidateNames = [];
  if (candidate?.artist) candidateNames.push(candidate.artist);
  if (candidate?.author) candidateNames.push(candidate.author);
  if (candidate?.uploader) candidateNames.push(candidate.uploader);
  if (candidate?.channelTitle) candidateNames.push(candidate.channelTitle);
  const parsedCandidate = parseArtistFromTrack(candidate);
  if (parsedCandidate?.artist) candidateNames.push(parsedCandidate.artist);
  (parsedCandidate?.artists || []).forEach((artist) => candidateNames.push(artist));

  const normalized = candidateNames.map(normalizeArtistAlias).filter(Boolean);
  return normalized.some((candidateName) =>
    references.some((reference) => namesOverlap(candidateName, reference))
  );
}

/**
 * Escolhe o melhor nome de artista para consultar o YouTube em busca de
 * músicas relacionadas. Prefere a identificação do título/MusicBrainz ao nome
 * do canal (que pode ser gravadora/distribuidora).
 */
export function pickArtistQueryName(track) {
  const parsed = parseArtistFromTrack(track);
  if (parsed?.artist && !/vevo|official|topic|labels|records|music|entertainment/i.test(parsed.artist)) {
    return parsed.artist;
  }
  const namedArtist = normalizeArtistAlias(track?.artist || '');
  if (namedArtist && !/labels|records|entertainment|company|distribut/i.test(namedArtist)) return namedArtist;
  const channel = getChannelName(track);
  if (channel && !/vevo|official|topic|labels|records|entertainment|company|distribut/i.test(channel)) {
    return channel;
  }
  return null;
}

function candidatesFromUser(userId) {
  if (!userId) return Promise.resolve([]);
  return Promise.all([
    getMostPlayed(userId, 50).catch(() => ({ tracks: [] })),
    getHistory(userId, 50).catch(() => ({ history: [] })),
  ]).then(([mostPlayed, history]) => [
    ...(mostPlayed.tracks || []),
    ...(history.history || []),
  ]).catch(() => []);
}

/** Busca no histórico do usuário as músicas do mesmo artista. */
async function userTracksForArtist(userId, referenceTrack, seen, limit) {
  if (!userId) return [];
  const candidates = await candidatesFromUser(userId);
  const related = (await personalizeQueue(candidates)).filter((track) => belongsToArtist(track, referenceTrack));
  return dedupeAndSlice(related, seen, limit);
}

/**
 * Expansão gradual (prioridade 3): quando o artista atual tem poucas músicas,
 * usa o histórico do usuário para trazer OUTROS artistas do gosto da pessoa —
 * sem repetir nada que já esteja na fila atual.
 */
async function userTracksOtherArtists(userId, referenceTrack, seen, limit) {
  if (!userId) return [];
  const candidates = await candidatesFromUser(userId);
  const references = referenceArtistNames(referenceTrack);
  const other = (await personalizeQueue(candidates)).filter((track) => {
    const parsed = parseArtistFromTrack(track);
    const names = [
      track?.artist,
      track?.author,
      track?.uploader,
      track?.channelTitle,
      parsed?.artist,
      ...(parsed?.artists || []),
    ].map(normalizeArtistAlias).filter(Boolean);
    if (!names.length) return false;
    return !names.some((name) =>
      references.some((reference) => namesOverlap(name, reference))
    );
  });
  return dedupeAndSlice(other, seen, limit);
}

/**
 * Executa uma busca pelo artista, aceitando resultados que pareçam do artista
 * e completando com os demais resultados da busca quando necessário.
 */
async function searchArtistTracks(artistName, seen, limit, { requireRelated = true, referenceTrack = null } = {}) {
  if (!artistName) return [];
  try {
    // Começa com uma página pequena do catálogo para encher a janela de
    // prefetch. Só pede mais resultados se a primeira página não bastar.
    const firstLimit = Math.max(limit, 12);
    const expandedLimit = Math.max(limit + 8, 25);
    const accepted = [];
    for (const maxResults of [firstLimit, expandedLimit]) {
      const result = await searchTracks(artistName, { maxResults });
      if (!result.success) break;
      let tracks = await personalizeQueue(result.tracks || []);
      if (requireRelated && referenceTrack) {
        tracks = tracks.filter((track) => belongsToArtist(track, referenceTrack));
      }
      accepted.push(...dedupeAndSlice(tracks, seen, limit - accepted.length));
      if (accepted.length >= limit || result.count < maxResults) break;
    }
    return accepted;
  } catch (error) {
    console.warn('[Recommendation] Busca por artista falhou:', error?.message);
    return [];
  }
}

/** Executa as variações de busca do artista que ainda não foram usadas. */
async function runArtistSearchVariants(artistName, seen, limit, usedVariants = [], { requireRelated = false, referenceTrack = null } = {}) {
  if (!artistName || limit <= 0) return { tracks: [], used: [] };
  const result = [];
  const used = [];
  const remainingIndexes = QUERY_VARIANTS
    .map((_, index) => index)
    .filter((index) => !usedVariants.includes(index));
  for (const index of remainingIndexes) {
    if (result.length >= limit) break;
    if (used.length >= 2) break;
    const query = QUERY_VARIANTS[index]?.(artistName);
    if (!query) continue;
    const tracks = await searchArtistTracks(query, seen, limit - result.length, {
      referenceTrack,
      requireRelated,
    });
    used.push(index);
    if (tracks.length) result.push(...tracks);
  }
  return { tracks: result.slice(0, limit), used };
}

/** Buscas ampliadas (último recurso antes de esgotar as opções). */
async function runFallbackSearches(seedTrack, artistName, seen, limit) {
  if (limit <= 0) return [];
  const result = [];
  const seedTitle = cleanTitleText(seedTrack?.title || '');
  const queries = [];
  (seedTitle ? [`${seedTitle} song`] : []).forEach((query) => queries.push(query));
  FALLBACK_QUERIES.forEach((builder) => {
    if (artistName) queries.push(builder(artistName));
  });
  for (const query of queries) {
    if (result.length >= limit) break;
    const tracks = await searchArtistTracks(query, seen, limit - result.length, {
      referenceTrack: null,
      requireRelated: false,
    });
    result.push(...tracks);
  }
  return result.slice(0, limit);
}

/**
 * Monta a fila automática para uma faixa (sem incluir a própria faixa).
 * Ordem de prioridade:
 *  1. Músicas do artista que o usuário já ouviu (mais tocadas primeiro)
 *  2. Busca pelo artista (popularidade/relevância atual)
 *  3. Se o artista tiver poucas músicas, outros artistas do gosto do usuário
 */
export async function buildAutomaticQueue(seedTrack, options = {}) {
  const {
    userId = null,
    maxResults = 3,
    usedVariants = [],
    blockedKeys = [],
  } = options;

  const seen = createSeen([seedTrack], blockedKeys);
  const result = [];
  const artistName = pickArtistQueryName(seedTrack) || seedTrack?.artist || null;

  // 1) Histórico do usuário do mesmo artista.
  const historyPromise = candidatesFromUser(userId);

  // 2) Buscas pelo artista (usa a próxima variação ainda não tentada).
  const variantSearch = await runArtistSearchVariants(
    artistName,
    seen,
    maxResults - result.length,
    usedVariants,
    { referenceTrack: seedTrack, requireRelated: true }
  );
  result.push(...variantSearch.tracks);

  if (result.length < maxResults) {
    const history = await historyPromise;
    result.push(...dedupeAndSlice((await personalizeQueue(history)).filter(t => belongsToArtist(t, seedTrack)), seen, maxResults - result.length));
  }
  // 3) Artista com poucas músicas: expande para outros artistas do gosto.
  if (result.length < Math.min(8, maxResults)) {
    const others = await userTracksOtherArtists(userId, seedTrack, seen, maxResults - result.length);
    result.push(...others);
  }

  if (maxResults > 3 && result.length < maxResults) {
    const fallback = await runFallbackSearches(seedTrack, artistName, seen, maxResults - result.length);
    result.push(...fallback);
  }

  logEvent('PREFETCH', 'Músicas relacionadas selecionadas', { detail: { count: result.length, artistName } });
  return {
    tracks: result.slice(0, maxResults),
    artistName,
    usedVariants: Array.from(new Set([...(usedVariants || []), ...variantSearch.used])),
  };
}

/**
 * Estende a fila perto do fim, buscando novas músicas sem repetir as que já
 * estão na fila atual. Nunca devolve uma música já utilizada (vídeo OU música).
 */
export async function extendAutomaticQueue(seedTrack, options = {}) {
  const {
    userId = null,
    existingTracks = [],
    usedVariants = [],
    maxResults = 3,
    blockedKeys = [],
  } = options;

  const seen = createSeen(existingTracks, blockedKeys);
  markSeen(seen, seedTrack);

  const artistName = pickArtistQueryName(seedTrack) || seedTrack?.artist || null;
  const result = [];
  const newlyUsed = [];

  // Prioridade 1 — mesmo artista do histórico do usuário.
  const fromUser = await userTracksForArtist(userId, seedTrack, seen, Math.min(5, maxResults));
  result.push(...fromUser);

  // Prioridade 2 — variações de busca do artista ainda não experimentadas.
  const variantSearch = await runArtistSearchVariants(
    artistName,
    seen,
    maxResults - result.length,
    usedVariants,
    { referenceTrack: seedTrack, requireRelated: true }
  );
  result.push(...variantSearch.tracks);
  newlyUsed.push(...variantSearch.used);

  // Prioridade 3 — artista esgotado: outros artistas do gosto do usuário.
  if (result.length < maxResults) {
    const others = await userTracksOtherArtists(userId, seedTrack, seen, maxResults - result.length);
    result.push(...others);
  }

  // Prioridade 4 — buscas ampliadas (músicas semelhantes/relevantes).
  if (result.length < maxResults) {
    const fallback = await runFallbackSearches(seedTrack, artistName, seen, maxResults - result.length);
    result.push(...fallback);
  }

  logEvent('PREFETCH', 'Músicas relacionadas selecionadas', { detail: { count: result.length, artistName } });
  return {
    tracks: result.slice(0, maxResults),
    usedVariants: Array.from(new Set([...(usedVariants || []), ...newlyUsed])),
  };
}

/** Concatena candidatos a uma fila existente evitando duplicatas (vídeo/música). */
export function appendUniqueToQueue(queue, candidates) {
  if (!Array.isArray(candidates) || !candidates.length) return queue;
  const seen = createSeen(queue);
  const additions = dedupeAndSlice(candidates, seen, candidates.length);
  return [...queue, ...additions];
}

export function isSameTrack(a, b) {
  return sameTrack(a, b) || (trackIdentityKey(a) && trackIdentityKey(a) === trackIdentityKey(b));
}

export default {
  trackIdentityKey,
  musicIdentityKey,
  normalizeArtistAlias,
  belongsToArtist,
  pickArtistQueryName,
  buildAutomaticQueue,
  extendAutomaticQueue,
  appendUniqueToQueue,
  isSameTrack,
};
