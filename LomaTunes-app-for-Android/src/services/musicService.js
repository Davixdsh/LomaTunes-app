/**
 * MusicService - LomaTunes Mobile
 * 
 * Song, playlist and history management service.
 * History/most-played integrate directly with Firestore; playlists are
 * offline-first in the local playlist store (Firebase only migrates and
 * syncs them in the background).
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
import { isMusicContent } from './musicContentPolicy';
import { getRecommendationProfile, recommendationArtistKey, topProfileEntries } from './recommendationProfileService';
import { getDb } from '../config/firebase';
import { getChannelName } from './artistService';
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
    artists: Array.isArray(track.artists) ? track.artists.map(artist => typeof artist === 'string' ? artist : artist?.name || '').filter(Boolean) : [],
    resultType: track.resultType || '', videoType: track.videoType || track.video_type || '' };
}

/**
 * Record a song play in Firestore.
 * Increment the track's play counter.
 */
export async function reportPlay(userId, trackData) {
  try {
    const db = getDb();
    const trackRef = doc(db, 'users', userId, 'Most played songs', trackData.id || trackData.uri);
    
    const existing = await getDoc(trackRef);
    
    if (existing.exists()) {
      await updateDoc(trackRef, {
        isMusicTrack: isMusicContent(trackData),
        ...sourceMetadata(trackData),
        count: increment(1),
        lastPlayed: serverTimestamp(),
      });
    } else {
      await setDoc(trackRef, {
        title: trackData.title,
        artist: trackData.artist || trackData.author || '',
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

    return { success: true };
  } catch (error) {
    console.error('Erro ao reportar play:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Add a song to the playback history.
 */
async function addToHistory(userId, trackData) {
  try {
    const db = getDb();
    const historyRef = doc(collection(db, 'users', userId, 'History'));
    
    await setDoc(historyRef, {
      title: trackData.title,
      artist: trackData.artist || trackData.author || '',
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
        artist: data.artist || '',
        artworkUrl: data.artworkUrl || '',
        uri: data.uri,
        isMusicTrack: data.isMusicTrack === true,
        ...sourceMetadata(data),
        count: data.count || 0,
        lastPlayed: data.lastPlayed,
      });
    });

    return { tracks, count: tracks.length };
  } catch (error) {
    console.error('Erro ao buscar most played:', error);
    return { tracks: [], count: 0, error: error.message || 'Falha ao carregar músicas.' };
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
      const artist = data.artist || 'Desconhecido';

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

    return { artists: result, count: result.length };
  } catch (error) {
    // Offline/guest fallback: the local profile still knows favourite artists.
    const profile = await getRecommendationProfile().catch(() => null);
    const artists = topProfileEntries(profile?.artists, maxResults).map(entry => ({
      artist: entry.label || entry.key, trackCount: entry.count, totalPlays: entry.count, artworkUrl: '',
    }));
    if (artists.length) return { artists, count: artists.length };
    console.error('Erro ao buscar my mix:', error);
    return { artists: [], count: 0, error: error.message || 'Falha ao carregar mix.' };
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
        artist: data.artist || '',
        artworkUrl: data.artworkUrl || '',
        uri: data.uri,
        isMusicTrack: data.isMusicTrack === true,
        ...sourceMetadata(data),
        playedAt: data.playedAt,
      });
    });

    return { history, count: history.length };
  } catch (error) {
    console.error('Erro ao buscar histórico:', error);
    return { history: [], count: 0 };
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
      artist: trackData.artist || trackData.author || '',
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
