/**
 * PlaylistService - LomaTunes Mobile
 *
 * Camada que centraliza as operações de playlist usadas pelo Player
 * ("Adicionar à playlist"), reaproveitando a arquitetura existente do
 * MusicService/Firestore e adicionando:
 *  - listagem em ordem alfabética (locale-aware);
 *  - verificação de duplicatas pelo ID da música/vídeo;
 *  - atualização do contador de músicas da playlist;
 *  - criação de playlist com adição automática da música atual.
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

/** Mesma chave de documento usada pelo MusicService para as faixas. */
export function getTrackDocId(track) {
  if (!track) return null;
  const videoId = getVideoId(track);
  const rawId = track.id || videoId || track.uri;
  return rawId ? String(rawId) : null;
}

/**
 * Lista as playlists do usuário em ordem alfabética, ignorando caixa e
 * acentos (ordenação estável e previsível para a interface).
 */
export async function getPlaylistsSorted(userId) {
  const uid = userId || (await getUserId().catch(() => null));
  if (!uid) return { playlists: [], count: 0 };
  const result = await getPlaylists(uid);
  if (result.error) return result;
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
 * Verifica se a música já existe em uma playlist (sem duplicar).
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
    // Na dúvida, não bloqueia a adição: o doc tem ID fixo e setDoc é idempotente.
    return false;
  }
}

/**
 * Adiciona a música atual a uma playlist existente.
 * Retorna { duplicated: true } quando a música já está na playlist.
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

  // Atualiza o contador exibido na biblioteca.
  try {
    const db = getDb();
    await updateDoc(doc(db, 'users', userId, 'Playlists', playlistId), {
      trackCount: increment(1),
    });
  } catch (error) {
    // O contador é informativo; a música já foi adicionada.
    console.warn('[PlaylistService] Falha ao atualizar contador:', error?.message);
  }

  return { success: true, duplicated: false, playlistId };
}

/**
 * Cria uma playlist e adiciona automaticamente a música atual (fluxo usado
 * pelo botão "＋ Criar nova playlist" dentro da janela do Player).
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

/** Retorna o total de faixas de uma playlist (subcoleção Tracks). */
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
