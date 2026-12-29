/**
 * Studio-audio fallback for a FAILED videoclip -- the narrow
 * exception Davi authorized on 2026-12-29 to the no-background-
 * version-search rule: "Busca a versão de estúdio só quando o
 * clipe falhar."
 *
 * Trigger is only a real clip failure with no known official ATV
 * counterpart. Never prefetch, never on Player entry, never for
 * the next track. The search is YouTube Music songs (WEB_REMIX),
 * anonymous/local, nothing lands in the user's history, and only
 * proven studio audio (MUSIC_VIDEO_TYPE_ATV) with exact
 * title+artist and a sane duration qualifies. The found pair is
 * kept in memory for this session/slot only -- no permanent cache
 * poisoning with an unconfirmed pair.
 */
import { searchTracks } from './searchService';
import { cleanArtistName } from './artistService';
import { logEvent } from './diagnosticsService';
import { pickLargestArtworkUrl } from '../utils/artworkUrl';

const sessionPairs = new Map();

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Clip titles carry packaging the studio title does not:
// "MEGAVERSE (Official Video)", "2.0 MV", "[MV] ...". Strip only
// those packaging tokens for the exact-match comparison; the
// remaining title must match exactly.
function coreTitle(value) {
  return normalizeText(value)
    .replace(/\b(official|video|mv|m v|music video|clipe|videoclipe|visualizer|audio oficial|official audio)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

const REJECT_MARKER = /\b(remix|live|ao vivo|cover|instrumental|karaoke|playback|sped up|slowed|nightcore|8d|reverb|reaction)\b/;

export function durationSecondsOf(track) {
  const direct = Number(track?.durationSeconds
    ?? (Number(track?.durationMs) > 0 ? Number(track.durationMs) / 1000 : NaN));
  if (Number.isFinite(direct) && direct > 0) return direct;
  const raw = track?.duration;
  if (typeof raw === 'string' && raw.includes(':')) {
    const parts = raw.split(':').map(Number);
    if (parts.length >= 2 && parts.length <= 3
      && parts.every((part) => Number.isFinite(part) && part >= 0)) {
      return parts.reduce((acc, part) => acc * 60 + part, 0);
    }
    return 0;
  }
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

/**
 * Pick the proven studio ATV from search results, or null.
 * Exact core title + exact artist (category prefix removed),
 * ATV type only, never the clip's own id, no remix/live/cover/
 * instrumental, duration sane against the clip (studio is
 * usually shorter; absurd divergence is another recording).
 */
export function pickStudioAudioCandidate(results, track) {
  if (!Array.isArray(results) || !track) return null;
  const ownId = String(track.videoId || track.id || '');
  const wantedTitle = coreTitle(track.title);
  const wantedArtist = normalizeText(cleanArtistName(track.artist) || track.artist);
  if (!wantedTitle || !wantedArtist) return null;
  const clipSeconds = durationSecondsOf(track);
  for (const candidate of results) {
    const id = String(candidate?.videoId || candidate?.id || '');
    if (!/^[A-Za-z0-9_-]{11}$/.test(id) || id === ownId) continue;
    const type = String(candidate?.musicVideoType || candidate?.videoType || '')
      .toUpperCase();
    if (!type.endsWith('_ATV')) continue;
    if (coreTitle(candidate.title) !== wantedTitle) continue;
    if (REJECT_MARKER.test(normalizeText(candidate.title))
      && !REJECT_MARKER.test(normalizeText(track.title))) continue;
    const artists = String(cleanArtistName(candidate.artist) || candidate.artist || '')
      .split(/,|&|\bfeat\.?\b|\bft\.?\b/i)
      .map((part) => normalizeText(part)).filter(Boolean);
    if (!artists.includes(wantedArtist)) continue;
    const seconds = durationSecondsOf(candidate);
    if (clipSeconds > 0 && seconds > 0) {
      if (seconds > clipSeconds + 15) continue;
      if (seconds < clipSeconds * 0.55 || clipSeconds - seconds > 120) continue;
    }
    return {
      videoId: id,
      uri: `https://www.youtube.com/watch?v=${id}`,
      title: candidate.title || track.title || '',
      artist: candidate.artist || track.artist || '',
      durationSeconds: seconds || 0,
      musicVideoType: type,
      // Square studio cover for the settled audio presentation.
      artworkUrl: pickLargestArtworkUrl(candidate) || null,
    };
  }
  return null;
}

/**
 * Search the studio version for a clip that just failed.
 * Returns the candidate or null; never throws into playback.
 */
export async function findStudioAudioForFailedClip(track) {
  const ownId = String(track?.videoId || track?.id || '');
  if (!ownId || !track?.title) return null;
  if (sessionPairs.has(ownId)) return sessionPairs.get(ownId);
  let found = null;
  try {
    const artist = cleanArtistName(track.artist) || track.artist || '';
    const result = await searchTracks(`${artist} ${track.title}`.trim(), {
      type: 'music',
      forceLocal: true,
      personalized: false,
      maxResults: 25,
      useCache: false,
    });
    found = pickStudioAudioCandidate(result?.tracks || [], track);
  } catch (_) {
    found = null;
  }
  sessionPairs.set(ownId, found);
  logEvent('PLAYER', found
    ? 'Clipe falhou; versão de estúdio encontrada na busca autorizada'
    : 'Clipe falhou; busca autorizada não achou versão de estúdio', {
    level: 'warn',
    detail: { studioFound: Boolean(found) },
  });
  return found;
}

export function clearStudioFallbackSession() {
  sessionPairs.clear();
}
