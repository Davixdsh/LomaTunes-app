/**
 * MusicService - LomaTunes Mobile
 * 
 * Serviço de gerenciamento de músicas, playlists e histórico.
 * Integra diretamente com o Firestore para operações de leitura/escrita.
 * 
 * Funcionalidades:
 * - Most Played (músicas mais tocadas)
 * - Meu Mix (artistas aleatórios)
 * - Playlists do usuário
 * - Histórico de reprodução
 * - Contagem de plays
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
import { getDb } from '../config/firebase';
import { getChannelName } from './artistService';

function sourceMetadata(track) {
  return { channel: getChannelName(track), originalTitle: track.originalTitle || track.title || '', duration: track.duration || '00:00',
    track: typeof track.track === 'string' ? track.track : '',
    artists: Array.isArray(track.artists) ? track.artists.map(artist => typeof artist === 'string' ? artist : artist?.name || '').filter(Boolean) : [],
    resultType: track.resultType || '', videoType: track.videoType || track.video_type || '' };
}

/**
 * Registra uma reprodução de música no Firestore.
 * Incrementa o contador de plays do track.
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

    // Adicionar ao histórico
    await addToHistory(userId, trackData);

    return { success: true };
  } catch (error) {
    console.error('Erro ao reportar play:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Adiciona música ao histórico de reprodução.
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

    // Manter apenas os últimos 100 registros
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
 * Busca as músicas mais tocadas do usuário.
 * Retorna tracks com count >= 3, ordenadas por contagem.
 */
export async function getMostPlayed(userId, maxResults = 20) {
  try {
    const db = getDb();
    const colRef = collection(db, 'users', userId, 'Most played songs');
    // Nota: Esta query requer um índice composto no Firestore:
    // Coleção: users/{uid}/Most played songs
    // Campo 1: count (Ascending)
    // Campo 2: count (Descending)
    // Crie o índice no Firebase Console > Firestore > Índices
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
 * Gera o "Meu Mix" do usuário.
 * Retorna artistas aleatórios que o usuário já ouviu.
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

    // Embaralhar artistas
    const artists = Array.from(artistMap.values());
    for (let i = artists.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [artists[i], artists[j]] = [artists[j], artists[i]];
    }

    const result = artists.slice(0, maxResults).map((a) => ({
      artist: a.artist,
      trackCount: a.tracks.length,
      totalPlays: a.totalCount,
      artworkUrl: a.tracks[0]?.artworkUrl || '',
    }));

    return { artists: result, count: result.length };
  } catch (error) {
    console.error('Erro ao buscar my mix:', error);
    return { artists: [], count: 0, error: error.message || 'Falha ao carregar mix.' };
  }
}

/**
 * Obtém o histórico de reprodução do usuário.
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
    return { history: [], count: 0, error: error.message || 'Falha ao carregar o histórico.' };
  }
}

/**
 * Adiciona uma música a uma playlist do usuário.
 */
export async function addToPlaylist(userId, playlistId, trackData) {
  try {
    const db = getDb();
    const trackRef = doc(
      db, 
      'users', 
      userId, 
      'Playlists', 
      playlistId, 
      'Tracks', 
      trackData.id || trackData.uri
    );

    await setDoc(trackRef, {
      title: trackData.title,
      artist: trackData.artist || trackData.author || '',
      artworkUrl: trackData.artworkUrl || '',
      uri: trackData.uri,
      isMusicTrack: isMusicContent(trackData),
      ...sourceMetadata(trackData),
      addedAt: serverTimestamp(),
    });

    return { success: true };
  } catch (error) {
    console.error('Erro ao adicionar à playlist:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Lista todas as playlists do usuário.
 */
export async function getPlaylists(userId) {
  try {
    const db = getDb();
    const colRef = collection(db, 'users', userId, 'Playlists');
    const snapshot = await getDocs(colRef);
    const playlists = [];

    snapshot.forEach((docSnap) => {
      const data = docSnap.data();
      if (data.importPending) return;
      playlists.push({
        id: docSnap.id,
        importSource: data.importSource || null,
        name: data.name,
        description: data.description || '',
        artworkUrl: data.artworkUrl || '',
        trackCount: data.trackCount || 0,
        createdAt: data.createdAt,
      });
    });

    return { playlists, count: playlists.length };
  } catch (error) {
    console.error('Erro ao buscar playlists:', error);
    return { playlists: [], count: 0, error: error.message || 'Falha ao carregar as playlists.' };
  }
}

/** Read imported and manually added tracks using the same library documents. */
export async function getPlaylistTracks(userId, playlistId, maxResults) {
  try {
    const ref = collection(getDb(), 'users', userId, 'Playlists', playlistId, 'Tracks');
    const snapshot = await getDocs(ref);
    const tracks = snapshot.docs.map(row => ({ id: row.id, ...row.data() }));
    tracks.sort((a, b) => {
      const position = (a.importPosition ?? Number.MAX_SAFE_INTEGER) - (b.importPosition ?? Number.MAX_SAFE_INTEGER);
      return position || (a.addedAt?.toMillis?.() || 0) - (b.addedAt?.toMillis?.() || 0);
    });
    return { tracks: Number.isInteger(maxResults) ? tracks.slice(0, maxResults) : tracks };
  } catch (error) {
    return { tracks: [], error: error.message || 'Não foi possível carregar as faixas.' };
  }
}

/**
 * Cria uma nova playlist.
 */
export async function createPlaylist(userId, name, description = '') {
  try {
    const db = getDb();
    const playlistRef = doc(collection(db, 'users', userId, 'Playlists'));

    await setDoc(playlistRef, {
      name,
      description,
      artworkUrl: '',
      trackCount: 0,
      createdAt: serverTimestamp(),
    });

    return { success: true, playlistId: playlistRef.id };
  } catch (error) {
    console.error('Erro ao criar playlist:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Remove uma playlist.
 */
export async function deletePlaylist(userId, playlistId) {
  try {
    const db = getDb();
    await deleteDoc(doc(db, 'users', userId, 'Playlists', playlistId));
    return { success: true };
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
  createPlaylist,
  deletePlaylist,
};
