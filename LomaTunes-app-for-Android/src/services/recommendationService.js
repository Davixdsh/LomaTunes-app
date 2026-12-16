import { personalizeQueue } from './musicPreferencesService';
/**
 * RecommendationService - LomaTunes Mobile
 *
 * Generates and maintains the automatic queue of related songs, combining:
 *  1. Songs by the same artist the user has already heard (history / most played)
 *  2. Artist search results (current relevance/popularity)
 *  3. Gradual expansion when the artist has few songs (other artists the
 *     user likes, broader searches)
 *
 * MAIN RULE (current queue): the same song cannot appear twice
 * in the same queue. Deduplication is done at TWO levels:
 *  - video (videoId/URI), the media's reliable identity;
 *  - song (normalized artist + title), so versions of the same
 *    hit (official, audio, lyric) do not stack side by side.
 *
 * The queue never blocks playback: it is built/extended in the background.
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

// Query variations to find more songs by the same artist. The
// first is the most direct; the others are used in queue extensions.
const QUERY_VARIANTS = [
  (artist) => artist,
  (artist) => `${artist} música`,
  (artist) => `${artist} official audio`,
  (artist) => `${artist} - topic`,
  (artist) => `${artist} lyrics`,
];

// Last variations used only when direct artist searches are
// exhausted and the queue still needs content.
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
 * SONG identity (not video): normalized artist + title. Used
 * to keep different versions of the same hit out of the same queue.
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

/** Remove channel suffixes (vevo, official, topic...) before comparing. */
export function normalizeArtistAlias(name) {
  let value = normalizeName(name);
  value = value
    .replace(/\s*(vevo|official|topic|hq|channel)\s*$/g, '')
    .trim();
  return value;
}

// ---------------------------------------------------------------------------
// Registry of already-used IDs (video and song)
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

/** Tell whether a candidate track belongs to the reference artist. */
export function belongsToArtist(candidate, referenceTrack) {
  const references = referenceArtistNames(referenceTrack);
  if (!references.length) return true; // without a reference there is no way to filter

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
 * Choose the best artist name to query YouTube for related
 * songs. Prefers title/MusicBrainz identification over the channel name
 * (which may be a record label/distributor).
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

/** Search the user's history for songs by the same artist. */
async function userTracksForArtist(userId, referenceTrack, seen, limit) {
  if (!userId) return [];
  const candidates = await candidatesFromUser(userId);
  const related = (await personalizeQueue(candidates)).filter((track) => belongsToArtist(track, referenceTrack));
  return dedupeAndSlice(related, seen, limit);
}

/**
 * Gradual expansion (priority 3): when the current artist has few songs,
 * use the user's history to bring in OTHER artists the person likes —
 * without repeating anything already in the current queue.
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
 * Run an artist search, accepting results that look like the artist
 * and filling in with the other search results when needed.
 */
async function searchArtistTracks(artistName, seen, limit, { requireRelated = true, referenceTrack = null } = {}) {
  if (!artistName) return [];
  try {
    // Start with a small catalog page to fill the prefetch window.
    // Only request more results if the first page is not enough.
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

/** Run the artist search variations that have not been used yet. */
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

/** Broader searches (last resort before running out of options). */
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
 * Build the automatic queue for a track (without including the track itself).
 * Priority order:
 *  1. Artist songs the user has already heard (most played first)
 *  2. Artist search (current popularity/relevance)
 *  3. If the artist has few songs, other artists the user likes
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

  // 1) User history for the same artist.
  const historyPromise = candidatesFromUser(userId);

  // 2) Artist searches (uses the next variation not tried yet).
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
  // 3) Artist with few songs: expand to other liked artists.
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
 * Extend the queue near the end, fetching new songs without repeating ones
 * already in the current queue. Never returns an already-used song (video OR song).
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

  // Priority 1 — same artist from the user's history.
  const fromUser = await userTracksForArtist(userId, seedTrack, seen, Math.min(5, maxResults));
  result.push(...fromUser);

  // Priority 2 — artist search variations not tried yet.
  const variantSearch = await runArtistSearchVariants(
    artistName,
    seen,
    maxResults - result.length,
    usedVariants,
    { referenceTrack: seedTrack, requireRelated: true }
  );
  result.push(...variantSearch.tracks);
  newlyUsed.push(...variantSearch.used);

  // Priority 3 — artist exhausted: other artists the user likes.
  if (result.length < maxResults) {
    const others = await userTracksOtherArtists(userId, seedTrack, seen, maxResults - result.length);
    result.push(...others);
  }

  // Priority 4 — broader searches (similar/relevant songs).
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

/** Append candidates to an existing queue avoiding duplicates (video/song). */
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
