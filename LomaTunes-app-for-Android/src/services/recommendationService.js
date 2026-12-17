import { personalizeQueue } from './musicPreferencesService';
import {
  getRecommendationProfile,
  recordRecommendationSignals,
  recommendationArtistKey,
  recommendationGenres,
  recommendationSongKey,
  topProfileEntries,
} from './recommendationProfileService';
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

import { getMostPlayed, getHistory, getPlaylists, getPlaylistTracks } from './musicService';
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
// Ordered so the artist's most famous songs come first: a plain artist
// search on YouTube Music returns the top songs in popularity order, and
// "top hits" reinforces that. Obscure variants only fill later pages.
const QUERY_VARIANTS = [
  (artist) => artist,
  (artist) => `${artist} top hits`,
  (artist) => `${artist} official audio`,
  (artist) => `${artist} - topic`,
  (artist) => `${artist} música`,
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
  const key = recommendationSongKey(track);
  return key ? `song:${key}` : null;
}

/** Remove channel suffixes (vevo, official, topic...) before comparing. */
export function normalizeArtistAlias(name) {
  let value = normalizeName(name);
  value = value
    .replace(/\s*(vevo|official|topic|hq|channel)\s*$/g, '')
    .trim();
  return value;
}


/**
 * Rank a candidate pool for the automatic queue.
 *
 * Score = learned preference (artist/genre/recording, including skip and
 * block penalties) + similarity to the seed + provider relevance +
 * discovery bonus for artists the profile does not know yet. Selection is
 * greedy with a growing same-artist / same-genre penalty, so one favourite
 * artist cannot fill the whole queue and related/new artists get room.
 * Different versions of one recording share a song key and are removed by
 * the seen-registry before ranking ever sees them.
 */
export function rankRecommendationCandidates(candidates, {
  profile = null,
  seedTrack = null,
  existingTracks = [],
  limit = 10,
  now = Date.now(),
} = {}) {
  const seedArtist = recommendationArtistKey(seedTrack);
  const seedGenres = new Set(recommendationGenres(seedTrack));
  const existingArtists = new Map();
  const existingGenres = new Map();
  for (const track of existingTracks || []) {
    const artist = recommendationArtistKey(track);
    if (artist) existingArtists.set(artist, (existingArtists.get(artist) || 0) + 1);
    for (const genre of recommendationGenres(track)) existingGenres.set(genre, (existingGenres.get(genre) || 0) + 1);
  }
  const recent = new Map((profile?.recentSongs || []).map((item, index) => [item.key, index]));
  const scored = (candidates || []).map((track, index) => {
    const artist = recommendationArtistKey(track);
    const genres = recommendationGenres(track);
    const songKey = recommendationSongKey(track);
    const artistProfile = profile?.artists?.[artist];
    const trackProfile = profile?.tracks?.[songKey];
    // Source priority (Davi's rule): songs already in the user's own
    // playlists and the artist's most famous songs lead the queue.
    // __recRank is the position inside its source list (search results
    // arrive in popularity order, so a low rank = a famous song).
    const source = track.__recSource || null;
    const sourceRank = Number.isFinite(track.__recRank) ? track.__recRank : index;
    let score = Math.max(0, 12 - index * 0.35); // provider relevance
    if (source === 'playlist') score += 18;
    else if (source === 'artist-top') score += Math.max(0, 16 - sourceRank * 1.1);
    else if (source === 'favourite-top') score += Math.max(0, 12 - sourceRank * 1.1);
    else if (source === 'history') score += 8;
    const views = Number(track.viewCount || track.views || track.playCount || 0);
    if (views > 0) score += Math.min(10, Math.log10(views));
    if (artist && artist === seedArtist) score += 14;
    score += genres.filter(genre => seedGenres.has(genre)).length * 5;
    score += Math.min(18, Math.max(-18, artistProfile?.score || 0));
    score += Math.min(10, Math.max(-14, trackProfile?.score || 0));
    score += genres.reduce((sum, genre) => sum + Math.min(8, Math.max(-8, profile?.genres?.[genre]?.score || 0)), 0);
    if (artist && !artistProfile) score += 4; // discovery
    if (trackProfile?.count > 2) score -= Math.min(8, trackProfile.count); // avoid over-repeating favourites
    if (recent.has(songKey)) score -= Math.max(2, 10 - recent.get(songKey) * 0.2);
    return { track, artist, genres, score, index };
  }).filter(item => item.score > -20);

  const selected = [];
  const selectedArtists = new Map(existingArtists);
  const selectedGenres = new Map(existingGenres);
  while (scored.length && selected.length < limit) {
    let best = null;
    let bestAdjusted = -Infinity;
    for (const item of scored) {
      const artistCount = selectedArtists.get(item.artist) || 0;
      const genreCount = item.genres.reduce((sum, genre) => sum + (selectedGenres.get(genre) || 0), 0);
      // First repeat is cheap, then diversity pressure grows quadratically.
      const adjusted = item.score - artistCount * artistCount * 4 - genreCount * 1.5;
      if (adjusted > bestAdjusted) { best = item; bestAdjusted = adjusted; }
    }
    scored.splice(scored.indexOf(best), 1);
    const { __recSource, __recRank, ...cleanTrack } = best.track;
    selected.push(cleanTrack);
    if (best.artist) selectedArtists.set(best.artist, (selectedArtists.get(best.artist) || 0) + 1);
    for (const genre of best.genres) selectedGenres.set(genre, (selectedGenres.get(genre) || 0) + 1);
  }
  return selected;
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

/** Tag candidates with where they came from and their rank in that list. */
function annotateSource(tracks, source) {
  return (tracks || []).map((track, index) => ({ ...track, __recSource: source, __recRank: index }));
}

/**
 * Merge duplicate candidates (same video or same song) keeping the
 * strongest source tag, so a famous artist song that is ALSO in one of
 * the user's playlists gets the playlist priority instead of whichever
 * copy happened to be collected first.
 */
const SOURCE_PRIORITY = { playlist: 4, 'artist-top': 3, 'favourite-top': 2, history: 1 };
function mergeCandidatePool(pool) {
  const byKey = new Map();
  const result = [];
  for (const track of pool || []) {
    const key = trackIdentityKey(track) || musicIdentityKey(track);
    if (!key || !byKey.has(key)) {
      if (key) byKey.set(key, result.length);
      result.push(track);
      continue;
    }
    const existing = result[byKey.get(key)];
    const better = (SOURCE_PRIORITY[track.__recSource] || 0) > (SOURCE_PRIORITY[existing.__recSource] || 0)
      || ((SOURCE_PRIORITY[track.__recSource] || 0) === (SOURCE_PRIORITY[existing.__recSource] || 0)
        && (track.__recRank ?? 99) < (existing.__recRank ?? 99));
    if (better) result[byKey.get(key)] = { ...existing, __recSource: track.__recSource, __recRank: track.__recRank };
  }
  return result;
}

async function candidatesFromPlaylists(userId) {
  try {
    const { playlists = [] } = await getPlaylists(userId);
    const groups = await Promise.all(playlists.slice(0, 8).map(playlist =>
      getPlaylistTracks(userId, playlist.id, 50).then(result => result.tracks || []).catch(() => [])
    ));
    return groups.flat();
  } catch (_) { return []; }
}

async function candidatesFromUser(userId) {
  const [mostPlayed, history, playlistTracks] = await Promise.all([
    userId ? getMostPlayed(userId, 50).catch(() => ({ tracks: [] })) : Promise.resolve({ tracks: [] }),
    userId ? getHistory(userId, 50).catch(() => ({ history: [] })) : Promise.resolve({ history: [] }),
    candidatesFromPlaylists(userId),
  ]).catch(() => [{ tracks: [] }, { history: [] }, []]);
  return {
    // The user's own playlists are a first-class recommendation source.
    playlist: annotateSource(playlistTracks, 'playlist'),
    history: annotateSource([...(mostPlayed.tracks || []), ...(history.history || [])], 'history'),
  };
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
 * Collect a broad candidate pool, then rank it once. Sources: seed artist,
 * history/most-played, local playlists, favourite profile artists and a
 * genre discovery search. Small requests (prefetch window) keep the old
 * single-search cost; full queue pages get the diversified pool.
 */
async function collectRankedQueue(seedTrack, { userId, maxResults, usedVariants, seen, existingTracks = [] }) {
  const artistName = pickArtistQueryName(seedTrack) || seedTrack?.artist || null;
  let profile = await getRecommendationProfile().catch(() => null);
  const pool = [];
  const poolLimit = Math.max(maxResults * 3, 18);

  // Artist top songs and the user's own library are collected in
  // parallel; neither may starve the other out of the pool.
  // The artist search dedupes against its OWN seen registry: if it shared
  // the main one, a song that is both a famous artist song and in the
  // user's playlist would be marked seen as artist-top and the playlist
  // copy (the higher-priority source) would be dropped before ranking.
  const artistSeen = createSeen(existingTracks);
  markSeen(artistSeen, seedTrack);
  const [variantSearch, local] = await Promise.all([
    runArtistSearchVariants(
      artistName, artistSeen, maxResults <= 3 ? maxResults : Math.min(poolLimit, Math.max(maxResults * 2, 12)), usedVariants,
      { referenceTrack: seedTrack, requireRelated: true }
    ),
    candidatesFromUser(userId),
  ]);

  const localAll = [...local.playlist, ...local.history];
  if (localAll.length && !Object.keys(profile?.artists || {}).length) {
    // First run after this feature lands: learn from the library/history
    // the user already has instead of starting from an empty profile.
    profile = await recordRecommendationSignals(
      localAll.slice(0, 100).map(track => ({ type: 'play', track }))
    ).catch(() => profile);
  }
  // Playlist songs get reserved pool room even when the artist search
  // already filled its share; ranking decides the final order.
  if (local.playlist.length) {
    pool.push(...dedupeAndSlice(await personalizeQueue(local.playlist), seen, Math.max(maxResults, 12)));
  }
  // Artist top songs next, deduped against the main registry so playlist
  // copies already in the pool keep their priority tag.
  pool.push(...dedupeAndSlice(annotateSource(variantSearch.tracks, 'artist-top'), seen, poolLimit));
  if (local.history.length && pool.length < poolLimit) {
    pool.push(...dedupeAndSlice(await personalizeQueue(local.history), seen, poolLimit - pool.length));
  }

  if (maxResults > 3 && pool.length < poolLimit) {
    const seedArtist = recommendationArtistKey(seedTrack);
    const favouriteArtists = topProfileEntries(profile?.artists, 6)
      .filter(entry => entry.key !== seedArtist)
      .slice(0, 2);
    for (const entry of favouriteArtists) {
      if (pool.length >= poolLimit) break;
      pool.push(...annotateSource(await searchArtistTracks(`${entry.label || entry.key} top hits`, seen, 12, { requireRelated: false }), 'favourite-top'));
    }
    const genre = recommendationGenres(seedTrack)[0] || topProfileEntries(profile?.genres, 1)[0]?.key;
    if (genre && pool.length < poolLimit) {
      pool.push(...await searchArtistTracks(`${genre} music`, seen, 12, { requireRelated: false }));
    }
  }

  if (pool.length < maxResults) {
    pool.push(...await runFallbackSearches(seedTrack, artistName, seen, maxResults - pool.length));
  }

  const tracks = rankRecommendationCandidates(mergeCandidatePool(pool), {
    profile, seedTrack, existingTracks, limit: maxResults,
  });
  logEvent('PREFETCH', 'Músicas relacionadas selecionadas', {
    detail: { count: tracks.length, pool: pool.length, artistName, profileArtists: Object.keys(profile?.artists || {}).length },
  });
  return { tracks, artistName, usedVariants: variantSearch.used };
}

export async function buildAutomaticQueue(seedTrack, options = {}) {
  const { userId = null, maxResults = 3, usedVariants = [], blockedKeys = [] } = options;
  const seen = createSeen([seedTrack], blockedKeys);
  const result = await collectRankedQueue(seedTrack, {
    userId, maxResults, usedVariants, seen, existingTracks: [seedTrack],
  });
  return {
    tracks: result.tracks,
    artistName: result.artistName,
    usedVariants: Array.from(new Set([...(usedVariants || []), ...result.usedVariants])),
  };
}

/**
 * Extend the queue near the end, fetching new songs without repeating ones
 * already in the current queue. Never returns an already-used song (video OR song).
 */
export async function extendAutomaticQueue(seedTrack, options = {}) {
  const {
    userId = null, existingTracks = [], usedVariants = [], maxResults = 3, blockedKeys = [],
  } = options;
  const seen = createSeen(existingTracks, blockedKeys);
  markSeen(seen, seedTrack);
  const result = await collectRankedQueue(seedTrack, {
    userId, maxResults, usedVariants, seen, existingTracks,
  });
  return {
    tracks: result.tracks,
    usedVariants: Array.from(new Set([...(usedVariants || []), ...result.usedVariants])),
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
  rankRecommendationCandidates,
};
