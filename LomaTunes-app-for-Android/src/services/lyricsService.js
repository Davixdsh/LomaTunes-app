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
 * Implementation is split by concern (cache, matching, LRCLIB client,
 * word/syllable providers, romanization); this module keeps the public
 * API and the provider orchestration.
 */

import {
  normalizeName,
  cleanTitleText,
  parseArtistFromTrack,
  getChannelName,
  cleanArtistName,
} from './artistService';
import { getQueryData as getCentralQueryData } from './trackIdentificationService';
import { getSongPreferences, getPreferenceScope } from './musicPreferencesService';
import { startOperation } from './diagnosticsService';
import { pickBestCandidate, runLyricsCascade } from './lyricsEngine';
import { rememberCover, YOUTUBE_COVER_ONLY } from './coverCacheService';
import {
  loadCache, readCache, writeCache,
  clearLyricsCacheEntries, invalidateLyricsCacheKey,
} from './lyricsCache';
import {
  fetchJson, parseLrc, normalizeRecord, isUsableRecord, queryLrclib,
} from './lyricsLrclib';
import { recordConfidence } from './lyricsMatching';
import {
  finalizeCandidate, resolveIsrc, fetchLrcRed, fetchLiriQo,
  fetchLyricsPlus, fetchBetterLyrics, fetchCover,
} from './lyricsProviders';
import { romanizeLyricsData, clearRomanizationCache } from './lyricsRomanization';

export { parseLrc, romanizeLyricsData };

const inFlight = new Map();
const listeners = new Set();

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

async function queryLyricsEngine(track, query, options = {}) {
  const log = [];
  const operation = startOperation('LYRICS', `Letras: ${query.artist} — ${query.title}`, { detail: { artist: query.artist, title: query.title } });
  // Provider cascade (Davi, 2026-12-29): LyricsPlus > LRC.RED
  // (the two syllable-capable providers) > Better Lyrics > LiriQo
  // > LRCLIB, granularity first. Syllable from either of the
  // first two stops everything -- no further provider requests.
  // Word from LyricsPlus still asks LRC.RED (syllable possible);
  // with no syllable from the two, a word in hand stops the
  // cascade, and the rest are word/line reserve only.
  let isrc = null;
  let lrcRed = null;
  let coverPromise = null;
  let lrclib = { notFound: true };
  const { candidates } = await runLyricsCascade([
    { provider: 'lyricsplus', syllableCapable: true,
      fetch: () => fetchLyricsPlus(query, null, log).catch(() => null) },
    { provider: 'lrc.red', syllableCapable: true,
      fetch: async () => {
        isrc = await resolveIsrc(track, query, log);
        coverPromise = isrc && !YOUTUBE_COVER_ONLY
          ? fetchCover(isrc, log).catch(() => null) : null;
        if (coverPromise && options.onCover) {
          coverPromise.then(cover => { if (cover?.url) options.onCover(cover); }).catch(() => {});
        }
        lrcRed = isrc ? await fetchLrcRed(isrc, query, log) : null;
        return lrcRed;
      } },
    { provider: 'betterlyrics', syllableCapable: false,
      fetch: () => fetchBetterLyrics(query, log).catch(() => null) },
    { provider: 'liriqo', syllableCapable: false,
      fetch: () => fetchLiriQo(query, log).catch(() => []) },
    { provider: 'lrclib', syllableCapable: false,
      fetch: async () => {
        lrclib = await queryLrclib(query).catch(() => ({ notFound: true }));
        if (lrclib.record && isUsableRecord(lrclib.record)) {
          const data = normalizeRecord(lrclib.record);
          return finalizeCandidate({
            ...data, provider: 'lrclib', syncLevel: data.synced ? 'line' : 'plain',
            origin: 'lrclib', confidence: lrclib.confidence,
          }, query);
        }
        return null;
      } },
  ]);
  let best = pickBestCandidate(candidates);
  if (!best && lrclib.httpError) {
    operation.warn('Nenhum provedor de letras respondeu', { detail: { log: log.join(' ') } });
    return { httpError: lrclib.httpError };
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
  // Cover never blocks the lyrics: with YouTube-cover-only there is
  // nothing to fetch, and the old await here could add seconds of
  // cover probing after the lyric itself was already chosen.
  if (!YOUTUBE_COVER_ONLY && coverPromise && !best.cover) {
    best.cover = await Promise.race([
      coverPromise, new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
    ]);
  }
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
    // Retry ONLY transient provider failure, once. The old loop
    // repeated the whole engine up to 4 times even on a definitive
    // not-found, stacking backoff into the loading time.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await new Promise(r => setTimeout(r, 800));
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
      if (result.data || result.notFound) break;
    }
    const latest = await getSongPreferences(track);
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

export async function clearLyricsCache() {
  clearRomanizationCache();
  return clearLyricsCacheEntries();
}

export function invalidateLyricsCache(track) {
  const cacheKey = lyricsCacheKeyForTrack(track);
  if (!cacheKey) return false;
  return invalidateLyricsCacheKey(cacheKey);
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
