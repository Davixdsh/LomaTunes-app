/**
 * MusicService - LomaTunes
 *
 * Song, playlist and history management, local-only. Most-played,
 * Meu Mix and playback history live in AsyncStorage on this device
 * (plus the local playlist store and recommendation profile); plays
 * are counted locally and nothing is sent to a remote account.
 * Snapshots an older build keyed by a per-account id inside the same
 * local profile are consolidated into the current local id on first
 * use, so existing history keeps showing.
 *
 * Features:
 * - Most Played (most played songs)
 * - Meu Mix (random artists)
 * - User playlists
 * - Playback history
 * - Play counting
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { profileScopedKey } from './profileService';
import { isMusicContent } from './musicContentPolicy';
import {
  getRecommendationProfile,
  recommendationArtistKey,
  recommendationSongKey,
  topProfileEntries,
} from './recommendationProfileService';
import { getChannelName, cleanArtistName, cleanArtistList, cleanTrackArtistFields } from './artistService';
import {
  addTrackToLocalPlaylist,
  createLocalPlaylist,
  deleteLocalPlaylist,
  getLocalPlaylistTracks,
  listLocalPlaylists,
} from './playlistStore';

function sourceMetadata(track) {
  return { channel: getChannelName(track), originalTitle: track.originalTitle || track.title || '', duration: track.duration || '00:00',
    track: typeof track.track === 'string' ? track.track : '',
    artists: cleanArtistList(track.artists),
    resultType: track.resultType || '', videoType: track.videoType || track.video_type || '' };
}

// ---------------------------------------------------------------------------
// Local Home data
//
// Most-played / Meu Mix / history snapshots are kept in AsyncStorage
// per local id, and every play is counted into the same snapshot.
// Home is served from this snapshot merged with local playlists and
// the recommendation profile.
// ---------------------------------------------------------------------------

const HOME_CACHE_PREFIX = '@loma/home-cache/v1/';
const HOME_CACHE_KINDS = ['most-played', 'my-mix', 'history'];

function homeCacheKey(kind, userId) {
  return profileScopedKey(`${HOME_CACHE_PREFIX}${kind}/${encodeURIComponent(String(userId || 'guest'))}`);
}

function jsonSafe(value) {
  if (value == null) return value;
  if (typeof value?.toMillis === 'function') return value.toMillis();
  if (value instanceof Date) return value.getTime();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (typeof value === 'object') {
    const result = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined || typeof entry === 'function') continue;
      result[key] = jsonSafe(entry);
    }
    return result;
  }
  return value;
}

async function readHomeCache(kind, userId) {
  try {
    const parsed = JSON.parse(await AsyncStorage.getItem(homeCacheKey(kind, userId)) || 'null');
    // Old Home snapshots can carry contaminated artists; clean on read.
    return Array.isArray(parsed)
      ? parsed.map(item => (item && typeof item === 'object'
        ? cleanTrackArtistFields(item) : item)) : [];
  } catch (_) {
    return [];
  }
}

async function writeHomeCache(kind, userId, items) {
  try {
    await AsyncStorage.setItem(
      homeCacheKey(kind, userId),
      JSON.stringify(jsonSafe(items).slice(0, 100))
    );
  } catch (_) { /* local snapshot is best-effort */ }
}

const consolidatedHomeIds = new Set();

function mergeHomeItems(kind, current, incoming) {
  const merged = [...current];
  const keyOf = item => kind === 'my-mix'
    ? recommendationArtistKey({ artist: item?.artist })
    : `${item?.id || item?.uri || ''}:${kind === 'history' ? (item?.playedAt || '') : ''}`;
  const seen = new Map(merged.map((item, index) => [keyOf(item), index]));
  for (const item of incoming) {
    if (!item || typeof item !== 'object') continue;
    const key = keyOf(item);
    if (!key || key === ':') continue;
    if (!seen.has(key)) {
      seen.set(key, merged.length);
      merged.push(item);
    } else if (kind !== 'history') {
      const at = seen.get(key);
      const field = kind === 'my-mix' ? 'totalPlays' : 'count';
      if ((Number(item[field]) || 0) > (Number(merged[at][field]) || 0)) {
        merged[at] = item;
      }
    }
  }
  if (kind === 'history') {
    merged.sort((a, b) => (Number(b.playedAt) || 0) - (Number(a.playedAt) || 0));
  } else if (kind === 'most-played') {
    merged.sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0));
  }
  return merged.slice(0, 100);
}

/**
 * Consolidate Home snapshots an older build keyed by another id
 * inside the same local profile into the current local id, once per
 * id per session. Source keys are removed only after the merged
 * snapshot is written; other profiles' snapshots are untouched.
 */
async function consolidateHomeCache(userId) {
  const targetId = String(userId || 'guest');
  const targetKey = homeCacheKey('most-played', targetId);
  const profileSuffix = targetKey.slice(
    `${HOME_CACHE_PREFIX}most-played/${encodeURIComponent(targetId)}`.length);
  const guard = `${targetId}${profileSuffix}`;
  if (consolidatedHomeIds.has(guard)) return;
  consolidatedHomeIds.add(guard);
  try {
    if (typeof AsyncStorage.getAllKeys !== 'function') return;
    const keys = await AsyncStorage.getAllKeys();
    const sources = new Map(); // kind -> [keys]
    for (const key of keys) {
      const text = String(key);
      if (!text.startsWith(HOME_CACHE_PREFIX)) continue;
      const rest = text.slice(HOME_CACHE_PREFIX.length);
      const slash = rest.indexOf('/');
      if (slash <= 0) continue;
      const kind = rest.slice(0, slash);
      if (!HOME_CACHE_KINDS.includes(kind)) continue;
      const tail = rest.slice(slash + 1);
      if (!tail.endsWith(profileSuffix)) continue;
      const sourceId = tail.slice(0, tail.length - profileSuffix.length);
      if (!sourceId || sourceId === encodeURIComponent(targetId)) continue;
      // The default profile has no suffix, so without this guard an
      // extra profile's snapshot (<id>::profile:<profile>) would be
      // absorbed into the default profile and its key deleted --
      // profiles must never consolidate into each other.
      if (sourceId.includes('::profile:')) continue;
      if (!sources.has(kind)) sources.set(kind, []);
      sources.get(kind).push(text);
    }
    for (const [kind, sourceKeys] of sources) {
      let merged = await readHomeCache(kind, targetId);
      const removable = [];
      for (const key of sourceKeys) {
        let parsed = null;
        try { parsed = JSON.parse(await AsyncStorage.getItem(key) || 'null'); }
        catch (_) { continue; }
        if (!Array.isArray(parsed)) continue;
        merged = mergeHomeItems(kind, merged, parsed);
        removable.push(key);
      }
      if (removable.length) {
        await writeHomeCache(kind, targetId, merged);
        for (const key of removable) await AsyncStorage.removeItem(key);
      }
    }
  } catch (_) {
    consolidatedHomeIds.delete(guard);
  }
}

function localTrack(track, count) {
  const id = track?.id || track?.videoId || track?.docId || null;
  const uri = track?.uri || (id ? `https://www.youtube.com/watch?v=${id}` : null);
  if (!id || !uri || !track?.title) return null;
  return {
    id: String(id),
    title: track.title,
    artist: cleanArtistName(track.artist) || cleanArtistName(track.author),
    artworkUrl: track.artworkUrl || '',
    uri,
    isMusicTrack: track.isMusicTrack === true,
    ...sourceMetadata(track),
    count,
  };
}

async function localPlaylistTracks(userId) {
  try {
    const { playlists } = await listLocalPlaylists(userId);
    const groups = await Promise.all((playlists || []).slice(0, 12).map(playlist =>
      getLocalPlaylistTracks(userId, playlist.id, 100)
        .then(result => result.tracks || [])
        .catch(() => [])
    ));
    return groups.flat();
  } catch (_) {
    return [];
  }
}

/**
 * Most-played from local data: the snapshot of locally recorded
 * plays, topped up with local-playlist tracks the recommendation
 * profile shows repeated engagement with. Same 3+ plays threshold
 * as before.
 */
async function localMostPlayed(userId, maxResults) {
  const [cached, playlistTracks, profile] = await Promise.all([
    readHomeCache('most-played', userId),
    localPlaylistTracks(userId),
    getRecommendationProfile().catch(() => null),
  ]);
  const byKey = new Map();
  const add = (track, count) => {
    const normalized = localTrack(track, count);
    if (!normalized) return;
    const key = recommendationSongKey(normalized) || normalized.id;
    const score = profile?.tracks?.[key]?.score || 0;
    // Same 3+ plays threshold as before; a strong profile signal
    // (e.g. favourite) also qualifies a local-playlist track.
    if (count < 3 && score < 4.5) return;
    const previous = byKey.get(key);
    if (!previous || count > previous.count || (count === previous.count && score > previous.score)) {
      byKey.set(key, { ...normalized, score });
    }
  };
  cached.forEach(track => add(track, Number(track.count) || 0));
  playlistTracks.forEach(track => {
    const entry = profile?.tracks?.[recommendationSongKey(track)];
    if (entry && (entry.count >= 3 || entry.score >= 4.5)) add(track, entry.count);
  });
  return [...byKey.values()]
    .sort((a, b) => b.count - a.count || b.score - a.score)
    .slice(0, maxResults)
    .map(({ score, ...track }) => track);
}

/**
 * Meu Mix from local data: the cached snapshot, else the artists the
 * recommendation profile learned (enriched with artwork/counts from local
 * playlists and the most-played snapshot), else artists from local tracks.
 */
async function localMyMix(userId, maxResults) {
  const [cached, playlistTracks, cachedMostPlayed, profile] = await Promise.all([
    readHomeCache('my-mix', userId),
    localPlaylistTracks(userId),
    readHomeCache('most-played', userId),
    getRecommendationProfile().catch(() => null),
  ]);
  const groups = new Map();
  for (const track of [...cachedMostPlayed, ...playlistTracks]) {
    const key = recommendationArtistKey(track);
    if (!key) continue;
    if (!groups.has(key)) {
      groups.set(key, {
        artist: cleanArtistName(track.artist) || cleanArtistName(track.author) || key,
        trackIds: new Set(),
        totalPlays: 0,
        artworkUrl: '',
      });
    }
    const group = groups.get(key);
    group.trackIds.add(String(track.id || track.videoId || track.uri || track.title));
    group.totalPlays += Number(track.count) || 1;
    if (!group.artworkUrl && track.artworkUrl) group.artworkUrl = track.artworkUrl;
  }

  const fromProfile = topProfileEntries(profile?.artists, maxResults).map(entry => {
    const group = groups.get(entry.key);
    return {
      artist: cleanArtistName(entry.label) || entry.key,
      trackCount: group ? group.trackIds.size : entry.count,
      totalPlays: group ? Math.max(group.totalPlays, entry.count) : entry.count,
      artworkUrl: group?.artworkUrl || '',
    };
  });
  if (cached.length) {
    // Keep the snapshot, but let artists learned locally since then join
    // the mix instead of being hidden by the older snapshot.
    const seen = new Set(cached.map(entry =>
      recommendationArtistKey({ artist: entry.artist })));
    const merged = cached.map(entry => ({ ...entry, artist: cleanArtistName(entry.artist) || entry.artist }));
    for (const entry of fromProfile) {
      if (merged.length >= maxResults) break;
      const key = recommendationArtistKey({ artist: entry.artist });
      if (key && !seen.has(key)) { seen.add(key); merged.push(entry); }
    }
    return merged.slice(0, maxResults);
  }
  if (fromProfile.length) return fromProfile;

  return [...groups.values()]
    .sort((a, b) => b.totalPlays - a.totalPlays)
    .slice(0, maxResults)
    .map(group => ({
      artist: group.artist,
      trackCount: group.trackIds.size,
      totalPlays: group.totalPlays,
      artworkUrl: group.artworkUrl,
    }));
}

/** Count a play into the local snapshot so listening reaches Home. */
async function recordLocalPlay(userId, trackData) {
  try {
    const id = trackData?.id || trackData?.videoId || trackData?.uri;
    if (!id) return;
    const [mostPlayed, history] = await Promise.all([
      readHomeCache('most-played', userId),
      readHomeCache('history', userId),
    ]);
    const key = recommendationSongKey(trackData) || String(id);
    const existing = mostPlayed.find(
      track => (recommendationSongKey(track) || String(track.id)) === key
    );
    const entry = localTrack({ ...trackData, id: String(id) }, (Number(existing?.count) || 0) + 1);
    if (entry) {
      entry.lastPlayed = Date.now();
      const next = [entry, ...mostPlayed.filter(track => track !== existing)]
        .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0));
      await writeHomeCache('most-played', userId, next);
    }
    const historyEntry = localTrack({ ...trackData, id: String(id) }, 1);
    if (historyEntry) {
      historyEntry.playedAt = Date.now();
      await writeHomeCache('history', userId, [historyEntry, ...history].slice(0, 100));
    }
  } catch (_) { /* local snapshot is best-effort */ }
}

/**
 * Record a song play locally: most-played counter and history.
 */
export async function reportPlay(userId, trackData) {
  trackData = cleanTrackArtistFields(trackData || {});
  await consolidateHomeCache(userId);
  await recordLocalPlay(userId, trackData);
  return { success: true, source: 'local' };
}

/**
 * Fetch the most played songs from local data.
 * Returns tracks with count >= 3, ordered by count.
 */
export async function getMostPlayed(userId, maxResults = 20) {
  await consolidateHomeCache(userId);
  const tracks = await localMostPlayed(userId, maxResults).catch(() => []);
  return { tracks, count: tracks.length, source: 'local' };
}

/**
 * Generate "Meu Mix" from local data: artists already listened to.
 */
export async function getMyMix(userId, maxResults = 10) {
  await consolidateHomeCache(userId);
  const artists = await localMyMix(userId, maxResults).catch(() => []);
  return { artists, count: artists.length, source: 'local' };
}

/**
 * Get the local playback history, most recent first.
 */
export async function getHistory(userId, maxResults = 50) {
  await consolidateHomeCache(userId);
  const cached = await readHomeCache('history', userId).catch(() => []);
  const history = cached.slice(0, maxResults);
  return { history, count: history.length, source: 'local' };
}

/**
 * Add a song to a user playlist (local, offline-first).
 */
export async function addToPlaylist(userId, playlistId, trackData) {
  try {
    const docId = trackData.id || trackData.uri;
    if (!docId) return { success: false, error: 'Música inválida.' };
    return await addTrackToLocalPlaylist(userId, playlistId, {
      docId: String(docId),
      id: trackData.id || docId,
      videoId: trackData.videoId || null,
      title: trackData.title,
      artist: cleanArtistName(trackData.artist) || cleanArtistName(trackData.author),
      artworkUrl: trackData.artworkUrl || '',
      uri: trackData.uri,
      isMusicTrack: isMusicContent(trackData),
      ...sourceMetadata(trackData),
    });
  } catch (error) {
    console.error('Erro ao adicionar à playlist:', error);
    return { success: false, error: error.message };
  }
}

/**
 * List all of the user's playlists from local storage.
 */
export async function getPlaylists(userId, maxResults) {
  try {
    const { playlists } = await listLocalPlaylists(userId);
    const limited = Number.isInteger(maxResults) ? playlists.slice(0, maxResults) : playlists;
    return { playlists: limited, count: limited.length };
  } catch (error) {
    console.error('Erro ao buscar playlists:', error);
    return { playlists: [], count: 0 };
  }
}

/** Read imported and manually added tracks from the local record. */
export async function getPlaylistTracks(userId, playlistId, maxResults) {
  try {
    return await getLocalPlaylistTracks(userId, playlistId, maxResults);
  } catch (error) {
    return { tracks: [], error: error.message || 'Não foi possível carregar as faixas.' };
  }
}

/**
 * Create a new local playlist.
 */
export async function createPlaylist(userId, name, description = '') {
  try {
    return await createLocalPlaylist(userId, name, description);
  } catch (error) {
    console.error('Erro ao criar playlist:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Remove a playlist from local storage.
 */
export async function deletePlaylist(userId, playlistId) {
  try {
    return await deleteLocalPlaylist(userId, playlistId);
  } catch (error) {
    console.error('Erro ao deletar playlist:', error);
    return { success: false, error: error.message };
  }
}

export default {
  reportPlay,
  getMostPlayed,
  getMyMix,
  getHistory,
  addToPlaylist,
  getPlaylists,
  getPlaylistTracks,
  createPlaylist,
  deletePlaylist,
};
