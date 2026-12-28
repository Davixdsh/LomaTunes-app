/**
 * PlaylistService - LomaTunes Mobile
 *
 * Layer centralizing the playlist operations used by the Player
 * ("Adicionar à playlist"), delegating to the offline-first local
 * playlist store through MusicService and adding:
 *  - alphabetical listing (locale-aware);
 *  - duplicate checking by song/video ID;
 *  - playlist creation with automatic addition of the current song.
 *
 * The store keeps each playlist's trackCount in sync with its tracks,
 * so no separate counter update is needed here.
 */

import { getUserId } from './userService';
import {
  getPlaylists,
  createPlaylist,
  addToPlaylist,
} from './musicService';
import { getVideoId } from './artistService';
import { recordRecommendationSignal } from './recommendationProfileService';
import {
  getLocalPlaylistTrackCount,
  hasTrackInLocalPlaylist,
  removeTrackFromLocalPlaylist,
} from './playlistStore';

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
  if (!playlistId || !trackDocId) return false;
  try {
    return await hasTrackInLocalPlaylist(userId, playlistId, [
      trackDocId,
      trackData.id,
      trackData.videoId,
      getVideoId(trackData),
      trackData.uri,
    ]);
  } catch (error) {
    console.warn('[PlaylistService] Falha ao verificar duplicata:', error?.message);
    // When in doubt, do not block adding: the store dedupes by track key.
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
  // No early duplicate return: the store dedupes AND merges
  // the incoming clip identity into the existing entry, so
  // saving the clip version of a song already in the playlist
  // as audio updates what the entry reopens.
  const result = await addToPlaylist(userId, playlistId, trackData);
  if (!result.duplicated) recordRecommendationSignal({ type: 'playlist', track: trackData });
  if (!result.success) return result;

  return { success: true, duplicated: result.duplicated === true, playlistId };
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

export async function removeTrackFromPlaylist(userId, playlistId, trackData) {
  if (!playlistId || !trackData) return { success: false, error: 'Playlist ou música inválida.' };
  return removeTrackFromLocalPlaylist(userId, playlistId, trackData);
}

/** Return a playlist's total tracks (local index summary). */
export async function getPlaylistTrackCount(userId, playlistId) {
  try {
    return await getLocalPlaylistTrackCount(userId, playlistId);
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
  removeTrackFromPlaylist,
};
