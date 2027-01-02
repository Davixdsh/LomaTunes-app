/**
 * Pure identity, ranking and radio-filter helpers for the automatic
 * queue, split out of recommendationService.js (which keeps queue
 * building and re-exports the public names below unchanged).
 */
import { personalizeQueue } from './musicPreferencesService';
import {
  recommendationArtistKey,
  recommendationGenres,
  recommendationSongKey,
} from './recommendationProfileService';
import { isMusicCandidate } from './musicContentPolicy';
import {
  parseArtistFromTrack,
  normalizeName,
  getChannelName,
  cleanArtistName,
  cleanTrackArtistFields,
} from './artistService';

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
  let value = normalizeName(cleanArtistName(name));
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
    if (source === 'playlist') score += 26;
    else if (source === 'artist-top') score += Math.max(0, 22 - sourceRank * 0.9);
    else if (source === 'favourite-top') score += Math.max(0, 16 - sourceRank * 0.9);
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
    const { __recSource, __recRank, ...restTrack } = best.track;
    selected.push(cleanTrackArtistFields(restTrack));
    if (best.artist) selectedArtists.set(best.artist, (selectedArtists.get(best.artist) || 0) + 1);
    for (const genre of best.genres) selectedGenres.set(genre, (selectedGenres.get(genre) || 0) + 1);
  }
  return selected;
}

// ---------------------------------------------------------------------------
// Registry of already-used IDs (video and song)
// ---------------------------------------------------------------------------

export function createSeen(tracks = [], blockedKeys = []) {
  const seen = { videos: new Set(), songs: new Set() };
  (blockedKeys || []).forEach((key) => {
    if (key) seen.videos.add(key);
  });
  (tracks || []).forEach((track) => markSeen(seen, track));
  return seen;
}

export function markSeen(seen, track) {
  const videoKey = trackIdentityKey(track);
  if (videoKey) seen.videos.add(videoKey);
  const songKey = musicIdentityKey(track);
  if (songKey) seen.songs.add(songKey);
}

export function isSeen(seen, track) {
  const videoKey = trackIdentityKey(track);
  if (videoKey && seen.videos.has(videoKey)) return true;
  const songKey = musicIdentityKey(track);
  if (songKey && seen.songs.has(songKey)) return true;
  return false;
}

export function dedupeAndSlice(tracks, seen, limit) {
  const result = [];
  if (limit <= 0) return result;
  for (const track of tracks) {
    if (!track || !track.uri || !isMusicCandidate(track)) continue;
    if (isSeen(seen, track)) continue;
    markSeen(seen, track);
    result.push(cleanTrackArtistFields(track));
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
  const parsedArtist = cleanArtistName(parsed?.artist);
  if (parsedArtist && !/vevo|official|topic|labels|records|music|entertainment/i.test(parsedArtist)) {
    return parsedArtist;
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
export function annotateSource(tracks, source) {
  return (tracks || []).map((track, index) => ({ ...track, __recSource: source, __recRank: index }));
}

/**
 * Merge duplicate candidates (same video or same song) keeping the
 * strongest source tag, so a famous artist song that is ALSO in one of
 * the user's playlists gets the playlist priority instead of whichever
 * copy happened to be collected first.
 */
const SOURCE_PRIORITY = { playlist: 4, 'artist-top': 3, 'favourite-top': 2, history: 1 };
export function mergeCandidatePool(pool) {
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

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
export function validVideoId(track) {
  const candidates = [track?.videoId, track?.id];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && VIDEO_ID_PATTERN.test(candidate)) {
      return candidate;
    }
  }
  const match = String(track?.uri || '').match(/[?&]v=([A-Za-z0-9_-]{11})/);
  return match ? match[1] : '';
}

/**
 * Short identity proof for diagnostics: FNV-1a (32-bit, 8 hex chars)
 * over the videoIds in order, one separator per slot, so order,
 * boundaries and count all change the hash and a track without a
 * valid videoId still occupies its position. Lets Diagnóstico e
 * Logs prove two queue/grid lists are the same without logging the
 * ids or titles themselves. Not a security hash: compare it
 * together with the logged count.
 */
export function queueIdsHash(tracks) {
  let hash = 0x811c9dc5;
  for (const track of tracks || []) {
    const videoId = validVideoId(track);
    for (let index = 0; index < videoId.length; index += 1) {
      hash ^= videoId.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    hash ^= 0x0a;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

const RADIO_HARD_REJECT = /\b(cover|remix|live|ao vivo|karaoke|instrumental|sped up|slowed|nightcore|reaction|tutorial|podcast|interview|entrevista|gameplay)\b/i;

/**
 * Hard filters only for radio tracks. Authenticated account radio
 * keeps YouTube's exact order (preserveOrder); anonymous radio gets
 * the light local preference (liked first) inside the same filters:
 * "Não recomendar", already-seen recording, Shorts/live/non-music
 * and cover/remix/live titles outside the studio policy never pass.
 */
export async function filterRadioTracks(tracks, {
  seedVideoId = '', preserveOrder = true, blockedKeys = [],
} = {}) {
  const blocked = new Set(blockedKeys || []);
  const seenVideos = new Set(seedVideoId ? [`vid:${seedVideoId}`] : []);
  const seenSongs = new Set();
  const accepted = [];
  for (const track of tracks || []) {
    const videoId = validVideoId(track);
    if (!videoId || !track?.title) continue;
    if (track.isLive === true || track.is_live === true) continue;
    if (/SHORTS/i.test(String(track.contentType || ''))) continue;
    if (RADIO_HARD_REJECT.test(String(track.title))) continue;
    if (!isMusicCandidate(track)) continue;
    const normalized = cleanTrackArtistFields({
      ...track,
      id: videoId,
      videoId,
      uri: track.uri || `https://www.youtube.com/watch?v=${videoId}`,
      artworkUrl: track.artworkUrl || track.thumbnail || null,
    });
    const videoKey = trackIdentityKey(normalized);
    const songKey = musicIdentityKey(normalized);
    if (blocked.has(videoKey) || seenVideos.has(videoKey)) continue;
    if (songKey && seenSongs.has(songKey)) continue;
    seenVideos.add(videoKey);
    if (songKey) seenSongs.add(songKey);
    accepted.push(normalized);
  }
  return personalizeQueue(accepted, {preserveOrder});
}

/**
 * Seed for people without a YouTube account: the track this device
 * knows best (most played, then recent history, then playlists).
 * Null for a brand-new person with no history at all.
 */
