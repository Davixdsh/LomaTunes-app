/**
 * MusicService - LomaTunes Mobile
 * 
 * Song, playlist and history management service.
 * History/most-played sync with Firestore when Firebase is configured,
 * but every read degrades to local data (last cloud snapshot, locally
 * recorded plays, local playlists and the recommendation profile) when
 * it is not — guest/offline mode never surfaces a technical Firebase
 * error. Playlists are offline-first in the local playlist store
 * (Firebase only migrates and syncs them in the background).
 * 
 * Features:
 * - Most Played (most played songs)
 * - Meu Mix (random artists)
 * - User playlists
 * - Playback history
 * - Play counting
 */

import {
  collection,
  doc,
  getDocs,
  getDoc,
  setDoc,
  updateDoc,
  increment,
  query,
  where,
  orderBy,
  limit,
  deleteDoc,
  serverTimestamp,
} from 'firebase/firestore';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { profileScopedKey } from './profileService';
import { isMusicContent } from './musicContentPolicy';
import {
  getRecommendationProfile,
  recommendationArtistKey,
  recommendationSongKey,
  topProfileEntries,
} from './recommendationProfileService';
import { getDb, isFirebaseUnavailableError } from '../config/firebase';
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
// Local Home data (offline-first fallback)
//
// The last successful cloud snapshot of most-played / Meu Mix / history is
// kept in AsyncStorage per user, and plays recorded without Firebase are
// counted into the same snapshot. When Firebase is unavailable (missing
// EXPO_PUBLIC_* variables, guest mode, SDK failure) or a cloud read fails,
// Home is served from this snapshot merged with local playlists and the
// recommendation profile instead of showing a technical error.
// ---------------------------------------------------------------------------

const HOME_CACHE_PREFIX = '@loma/home-cache/v1/';
const FRIENDLY_LOAD_ERROR = 'Não foi possível carregar agora. Verifique sua conexão e tente novamente.';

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
 * Most-played from local data only: the cached snapshot (last cloud read
 * plus locally recorded plays), topped up with local-playlist tracks the
 * recommendation profile shows repeated engagement with. Same 3+ plays
 * threshold as the cloud query.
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
    // Same 3+ plays threshold as the cloud query; a strong profile signal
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
 * Meu Mix from local data only: the cached snapshot, else the artists the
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
    // the mix instead of being hidden by the older cloud snapshot.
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

/** Count a play into the local snapshot so guest listening reaches Home. */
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
 * Degraded read result: local data with no error when Firebase is simply
 * unavailable (guest mode is supported, empty sections are fine) or when
 * local data exists; a friendly, non-technical error only when a configured
 * cloud read failed and there is nothing local to show.
 */
function degradedResult(items, error) {
  const result = { count: items.length, source: 'local', offline: true };
  if (!isFirebaseUnavailableError(error) && items.length === 0) {
    result.error = FRIENDLY_LOAD_ERROR;
  }
  return result;
}

/**
 * Record a song play in Firestore.
 * Increment the track's play counter.
 */
export async function reportPlay(userId, trackData) {
  trackData = cleanTrackArtistFields(trackData || {});
  try {
    const db = getDb();
    const trackRef = doc(db, 'users', userId, 'Most played songs', trackData.id || trackData.uri);
    
    const existing = await getDoc(trackRef);
    
    if (existing.exists()) {
      await updateDoc(trackRef, {
        // Heal a contaminated artist/title stored by an older build.
        title: trackData.title,
        artist: cleanArtistName(trackData.artist) || cleanArtistName(trackData.author),
        artworkUrl: trackData.artworkUrl || '',
        uri: trackData.uri,
        isMusicTrack: isMusicContent(trackData),
        ...sourceMetadata(trackData),
        count: increment(1),
        lastPlayed: serverTimestamp(),
      });
    } else {
      await setDoc(trackRef, {
        title: trackData.title,
        artist: cleanArtistName(trackData.artist) || cleanArtistName(trackData.author),
        artworkUrl: trackData.artworkUrl || '',
        uri: trackData.uri,
      isMusicTrack: isMusicContent(trackData),
      ...sourceMetadata(trackData),
        count: 1,
        firstPlayed: serverTimestamp(),
        lastPlayed: serverTimestamp(),
      });
    }

    // Add to history
    await addToHistory(userId, trackData);

    // Keep the local snapshot in step so Home stays correct if Firebase
    // becomes unavailable later; the next cloud read remains authoritative.
    await recordLocalPlay(userId, trackData);
    return { success: true };
  } catch (error) {
    // Without Firebase the play still counts locally (guest/offline-first).
    await recordLocalPlay(userId, trackData);
    if (isFirebaseUnavailableError(error)) {
      return { success: true, offline: true, source: 'local' };
    }
    console.warn('[Music] Play registrado só localmente:', error.code || error.message);
    return { success: false, offline: true, error: error.message };
  }
}

/**
 * Add a song to the playback history.
 */
async function addToHistory(userId, trackData) {
  trackData = cleanTrackArtistFields(trackData || {});
  try {
    const db = getDb();
    const historyRef = doc(collection(db, 'users', userId, 'History'));
    
    await setDoc(historyRef, {
      title: trackData.title,
      artist: cleanArtistName(trackData.artist) || cleanArtistName(trackData.author),
      artworkUrl: trackData.artworkUrl || '',
      uri: trackData.uri,
      isMusicTrack: isMusicContent(trackData),
      ...sourceMetadata(trackData),
      playedAt: serverTimestamp(),
    });

    // Keep only the last 100 records
    const q = query(
      collection(db, 'users', userId, 'History'),
      orderBy('playedAt', 'desc')
    );
    const snapshot = await getDocs(q);
    
    if (snapshot.size > 100) {
      const toDelete = snapshot.docs.slice(100);
      for (const docSnap of toDelete) {
        await deleteDoc(docSnap.ref);
      }
    }
  } catch (error) {
    console.error('Erro ao adicionar ao histórico:', error);
  }
}

/**
 * Fetch the user's most played songs.
 * Returns tracks with count >= 3, ordered by count.
 */
export async function getMostPlayed(userId, maxResults = 20) {
  try {
    const db = getDb();
    const colRef = collection(db, 'users', userId, 'Most played songs');
    // Note: This query requires a composite index in Firestore:
    // Collection: users/{uid}/Most played songs
    // Field 1: count (Ascending)
    // Field 2: count (Descending)
    // Create the index in Firebase Console > Firestore > Indexes
    const q = query(
      colRef,
      where('count', '>=', 3),
      orderBy('count', 'desc'),
      limit(maxResults)
    );
    
    const snapshot = await getDocs(q);
    const tracks = [];

    snapshot.forEach((docSnap) => {
      const data = docSnap.data();
      tracks.push({
        id: docSnap.id,
        title: data.title,
        artist: cleanArtistName(data.artist) || cleanArtistName(data.author),
        artworkUrl: data.artworkUrl || '',
        uri: data.uri,
        isMusicTrack: data.isMusicTrack === true,
        ...sourceMetadata(data),
        count: data.count || 0,
        lastPlayed: data.lastPlayed,
      });
    });

    await writeHomeCache('most-played', userId, tracks);
    return { tracks, count: tracks.length, source: 'cloud' };
  } catch (error) {
    if (!isFirebaseUnavailableError(error)) {
      console.warn('[Music] Most played da nuvem falhou; usando dados locais:', error.code || error.message);
    }
    const tracks = await localMostPlayed(userId, maxResults).catch(() => []);
    return { tracks, ...degradedResult(tracks, error) };
  }
}

/**
 * Generate the user's "Meu Mix".
 * Returns random artists the user has already listened to.
 */
export async function getMyMix(userId, maxResults = 10) {
  try {
    const db = getDb();
    const colRef = collection(db, 'users', userId, 'Most played songs');
    const q = query(
      colRef,
      where('count', '>=', 1),
      orderBy('count', 'desc')
    );
    
    const snapshot = await getDocs(q);
    const artistMap = new Map();

    snapshot.forEach((docSnap) => {
      const data = docSnap.data();
      const artist = cleanArtistName(data.artist) || cleanArtistName(data.author) || 'Desconhecido';

      if (!artistMap.has(artist)) {
        artistMap.set(artist, {
          artist,
          tracks: [],
          totalCount: 0,
        });
      }

      const entry = artistMap.get(artist);
      entry.tracks.push({
        title: data.title,
        count: data.count,
        artworkUrl: data.artworkUrl || '',
      });
      entry.totalCount += data.count || 0;
    });

    // Rank by learned profile first (plays/completions/favourites minus
    // skips), then play count, with a small daily rotation for discovery.
    const profile = await getRecommendationProfile().catch(() => null);
    const day = Math.floor(Date.now() / 86400000);
    const artists = Array.from(artistMap.values()).sort((a, b) => {
      const score = entry => (profile?.artists?.[recommendationArtistKey({ artist: entry.artist })]?.score || 0)
        + Math.log1p(entry.totalCount) * 2
        + (((day * 31 + entry.artist.length * 17) % 10) / 10);
      return score(b) - score(a);
    });

    const result = artists.slice(0, maxResults).map((a) => ({
      artist: a.artist,
      trackCount: a.tracks.length,
      totalPlays: a.totalCount,
      artworkUrl: a.tracks[0]?.artworkUrl || '',
    }));

    await writeHomeCache('my-mix', userId, result);
    return { artists: result, count: result.length, source: 'cloud' };
  } catch (error) {
    if (!isFirebaseUnavailableError(error)) {
      console.warn('[Music] Meu Mix da nuvem falhou; usando dados locais:', error.code || error.message);
    }
    const artists = await localMyMix(userId, maxResults).catch(() => []);
    return { artists, ...degradedResult(artists, error) };
  }
}

/**
 * Get the user's playback history.
 */
export async function getHistory(userId, maxResults = 50) {
  try {
    const db = getDb();
    const colRef = collection(db, 'users', userId, 'History');
    const q = query(
      colRef,
      orderBy('playedAt', 'desc'),
      limit(maxResults)
    );
    
    const snapshot = await getDocs(q);
    const history = [];

    snapshot.forEach((docSnap) => {
      const data = docSnap.data();
      history.push({
        id: docSnap.id,
        title: data.title,
        artist: cleanArtistName(data.artist) || cleanArtistName(data.author),
        artworkUrl: data.artworkUrl || '',
        uri: data.uri,
        isMusicTrack: data.isMusicTrack === true,
        ...sourceMetadata(data),
        playedAt: data.playedAt,
      });
    });

    await writeHomeCache('history', userId, history);
    return { history, count: history.length, source: 'cloud' };
  } catch (error) {
    if (!isFirebaseUnavailableError(error)) {
      console.warn('[Music] Histórico da nuvem falhou; usando dados locais:', error.code || error.message);
    }
    const cached = await readHomeCache('history', userId).catch(() => []);
    const history = cached.slice(0, maxResults);
    return { history, count: history.length, source: 'local', offline: true };
  }
}

/** Delete this account's synced listening/library data from Firestore.
 * Local-only clearing resurrected everything: getHistory/getMostPlayed
 * re-read History/Most played and playlist migration re-imported
 * Playlists after the local keys were removed. Account document itself
 * (login identity) is kept; only user data collections go. */
export async function clearCloudUserData(userId) {
  if (!userId) return { success: true, removed: 0, skipped: true };
  try {
    const db = getDb();
    let removed = 0;
    for (const name of ['History', 'Most played songs', 'MusicPreferences']) {
      const snapshot = await getDocs(collection(db, 'users', userId, name));
      for (const docSnap of snapshot.docs) { await deleteDoc(docSnap.ref); removed += 1; }
    }
    const playlists = await getDocs(collection(db, 'users', userId, 'Playlists'));
    for (const playlist of playlists.docs) {
      const tracks = await getDocs(collection(db, 'users', userId, 'Playlists', playlist.id, 'Tracks'));
      for (const track of tracks.docs) { await deleteDoc(track.ref); removed += 1; }
      await deleteDoc(playlist.ref); removed += 1;
    }
    return { success: true, removed };
  } catch (error) {
    if (isFirebaseUnavailableError(error)) return { success: true, removed: 0, skipped: true };
    return { success: false, removed: 0, error: error?.message || String(error) };
  }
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
 * List all of the user's playlists from local storage. Existing cloud
 * playlists migrate in once when a Firebase session is available.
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
 * Remove a playlist locally; the cloud copy is deleted by background
 * sync through the store's tombstone.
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
