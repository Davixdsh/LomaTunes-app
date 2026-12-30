/**
 * Word/syllable lyrics providers (LRC.RED, LiriQo, LyricsPlus, Better
 * Lyrics), ISRC resolution and the LRC.RED cover probe. Split from
 * lyricsService; provider order is decided by the caller and unchanged.
 */

import {
  parseTtml, parseLyricsPlus, parseLiriQo, webpDimensions, isValidIsrc,
  isQqOrigin,
} from './lyricsEngine';
import { textSimilarity, candidateMatches } from './lyricsMatching';
import { USER_AGENT } from './lyricsLrclib';

// ---------------------------------------------------------------------------
// Multi-provider Lyrics Engine: LyricsPlus > LRC.RED > Better
// Lyrics > LiriQo > LRCLIB, ranked by real sync granularity first
// (syllable > word > line; LRCLIB last, Davi 2026-12-29). Unison is never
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

export function finalizeCandidate(candidate, query) {
  if (!candidate || !candidateMatches(candidate, query)) return null;
  if (isQqOrigin(candidate)) {
    // Diagnostic only (provider + declared origin, no secrets):
    // QQ-origin lyrics are refused by Davi's rule, next provider wins.
    console.log(`[LYRICS] QQ-origin candidate refused provider=${candidate.provider || ''} sync=${candidate.syncLevel || ''}`);
    return null;
  }
  // Synced is a fact about the lines, not a label a provider may
  // forget: timed lines always display synced (Davi: synced source
  // shown as plain lines with no highlight).
  const timedLines = (candidate.lines || []).filter(
    (line) => line && Number.isFinite(line.time) && line.time >= 0 && line.text);
  if (timedLines.length > 1) {
    candidate.synced = true;
    if (!candidate.syncLevel || candidate.syncLevel === 'plain') {
      candidate.syncLevel = timedLines.some((line) => line.segments?.length)
        ? 'word' : 'line';
    }
  }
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

export async function resolveIsrc(track, query, log) {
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

export async function fetchLrcRed(isrc, query, log) {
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

export async function fetchLiriQo(query, log) {
  const q = encodeURIComponent(`${query.artist} ${query.title}`.trim());
  const res = await fetchProvider(`https://api.liriqo-alfarrizi.my.id/v1/lyrics?Q=${q}`);
  if (!res.ok) { log.push(`liriqo:${res.error || res.status}`); return []; }
  let json; try { json = JSON.parse(res.text); } catch { log.push('liriqo:invalid-json'); return []; }
  return parseLiriQo(json).map(c => finalizeCandidate({ ...c, rawPayload: undefined }, query)).filter(Boolean);
}

export async function fetchLyricsPlus(query, isrc, log) {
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

export async function fetchBetterLyrics(query, log) {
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

export async function fetchCover(isrc, log) {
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
