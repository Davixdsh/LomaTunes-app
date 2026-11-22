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

import { getUserId } from './userService';
import { getPlaylists, createPlaylist } from './musicService';
export { addToPlaylist as addTrackToPlaylist } from './musicService';

/**
 * Lista as playlists do usuário em ordem alfabética, ignorando caixa e
 * acentos (ordenação estável e previsível para a interface).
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
 * Cria uma playlist e adiciona automaticamente a música atual (fluxo usado
 * pelo botão "＋ Criar nova playlist" dentro da janela do Player).
 */
export async function createPlaylistAndAddTrack(userId, name, trackData) {
  if (!trackData) return { success: false, error: 'Selecione uma faixa válida.' };
  return createPlaylist(userId, name, '', trackData);
}
