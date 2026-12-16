/**
 * PlaylistService - LomaTunes Mobile
 *
 * Layer centralizing the playlist operations used by the Player
 * ("Adicionar à playlist"), reusing the existing MusicService/Firestore
 * architecture and adding:
 *  - alphabetical listing (locale-aware);
 *  - duplicate checking by song/video ID;
 *  - playlist song counter updates;
 *  - playlist creation with automatic addition of the current song.
 */

import {
  collection,
  doc,
  getDoc,
  getDocs,
  updateDoc,
  increment,
} from 'firebase/firestore';
import { getDb } from '../config/firebase';
import { getUserId } from './userService';
import {
  getPlaylists,
  createPlaylist,
  addToPlaylist,
} from './musicService';
import { getVideoId } from './artistService';

/** Same document key used by MusicService for tracks. */
export function getTrackDocId(track) {
  if (!track) return null;
  const videoId = getVideoId(track);
  const rawId = track.id || videoId || track.uri;
  return rawId ? String(rawId) : null;
}

/**
 * List the user's playlists in alphabetical order, ignoring case and
 * accents (stable, predictable ordering for the UI).
 */
export async function getPlaylistsSorted(userId) {
  const uid = userId || (await getUserId().catch(() => null));
  if (!uid) return { playlists: [], count: 0 };
  const result = await getPlaylists(uid);
  const sorted = (result.playlists || []).slice().sort((a, b) => {
    const nameA = String(a.name || '');
    const nameB = String(b.name || '');
    const byLocale = nameA.localeCompare(nameB, undefined, {
      numeric: true,
      sensitivity: 'base',
    });
    if (byLocale !== 0) return byLocale;
    return nameA < nameB ? -1 : nameA > nameB ? 1 : 0;
  });
  return { playlists: sorted, count: sorted.length };
}

/**
 * Check whether the song already exists in a playlist (without duplicating).
 */
export async function isTrackInPlaylist(userId, playlistId, trackData) {
  const trackDocId = getTrackDocId(trackData);
  if (!userId || !playlistId || !trackDocId) return false;
  try {
    const db = getDb();
    const trackRef = doc(db, 'users', userId, 'Playlists', playlistId, 'Tracks', trackDocId);
    const snapshot = await getDoc(trackRef);
    return snapshot.exists();
  } catch (error) {
    console.warn('[PlaylistService] Falha ao verificar duplicata:', error?.message);
    // When in doubt, do not block adding: the doc has a fixed ID and setDoc is idempotent.
    return false;
  }
}

/**
 * Add the current song to an existing playlist.
 * Returns { duplicated: true } when the song is already in the playlist.
 */
export async function addTrackToPlaylist(userId, playlistId, trackData) {
  if (!playlistId || !trackData) {
    return { success: false, error: 'Playlist ou música inválida.' };
  }
  const duplicated = await isTrackInPlaylist(userId, playlistId, trackData);
  if (duplicated) {
    return { success: true, duplicated: true, playlistId };
  }

  const result = await addToPlaylist(userId, playlistId, trackData);
  if (!result.success) return result;

  // Update the counter shown in the library.
  try {
    const db = getDb();
    await updateDoc(doc(db, 'users', userId, 'Playlists', playlistId), {
      trackCount: increment(1),
    });
  } catch (error) {
    // The counter is informational; the song has already been added.
    console.warn('[PlaylistService] Falha ao atualizar contador:', error?.message);
  }

  return { success: true, duplicated: false, playlistId };
}

/**
 * Create a playlist and automatically add the current song (flow used
 * by the "＋ Criar nova playlist" button inside the Player window).
 */
export async function createPlaylistAndAddTrack(userId, name, trackData) {
  const cleanName = String(name || '').trim();
  if (!cleanName) {
    return { success: false, error: 'Digite um nome para a playlist.' };
  }

  const created = await createPlaylist(userId, cleanName);
  if (!created.success) return created;

  const added = await addTrackToPlaylist(userId, created.playlistId, trackData);
  return {
    ...added,
    success: added.success,
    playlistId: created.playlistId,
    playlistName: cleanName,
  };
}

/** Return a playlist's total tracks (Tracks subcollection). */
export async function getPlaylistTrackCount(userId, playlistId) {
  try {
    const db = getDb();
    const snapshot = await getDocs(
      collection(db, 'users', userId, 'Playlists', playlistId, 'Tracks')
    );
    return snapshot.size;
  } catch (error) {
    console.warn('[PlaylistService] Falha ao contar faixas:', error?.message);
    return 0;
  }
}

export default {
  getTrackDocId,
  getPlaylistsSorted,
  isTrackInPlaylist,
  addTrackToPlaylist,
  createPlaylistAndAddTrack,
  getPlaylistTrackCount,
};
