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
  runTransaction,
  writeBatch,
  query,
  where,
  orderBy,
  limit,
  deleteDoc,
  serverTimestamp,
} from 'firebase/firestore';
import { isMusicContent } from './musicContentPolicy';
import { getDb } from '../config/firebase';
import { getChannelName, getVideoId } from './artistService';

function sourceMetadata(track) {
  return { channel: getChannelName(track), originalTitle: track.originalTitle || track.title || '', duration: track.duration || '00:00',
    track: typeof track.track === 'string' ? track.track : '',
    artists: Array.isArray(track.artists) ? track.artists.map(artist => typeof artist === 'string' ? artist : artist?.name || '').filter(Boolean) : [],
    resultType: track.resultType || '', videoType: track.videoType || track.video_type || '' };
}

function trackDocId(track) {
  const id = getVideoId(track) || track?.id || track?.uri;
  return id ? encodeURIComponent(String(id)) : null;
}

function playlistTrackData(track) {
  return {
    title: track.title || 'Sem título',
    artist: track.artist || track.author || '',
    artworkUrl: track.artworkUrl || '',
    uri: track.uri,
    isMusicTrack: isMusicContent(track),
    ...sourceMetadata(track),
    addedAt: serverTimestamp(),
  };
}

/**
 * Registra uma reprodução de música no Firestore.
 * Incrementa o contador de plays do track.
 */
export async function reportPlay(userId, trackData) {
  try {
    const db = getDb();
    const id = trackDocId(trackData);
    if (!id || !trackData.uri) throw new Error('A faixa não tem endereço para salvar.');
    const trackRef = doc(db, 'users', userId, 'Most played songs', id);
    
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
    return { history: [], count: 0, error: error.message || 'Falha ao carregar histórico.' };
  }
}

/**
 * Adiciona uma música a uma playlist do usuário.
 */
export async function addToPlaylist(userId, playlistId, trackData) {
  try {
    const id = trackDocId(trackData);
    if (!userId || !playlistId || !id || !trackData?.uri) throw new Error('Playlist ou faixa inválida.');
    const db = getDb();
    const playlistRef = doc(db, 'users', userId, 'Playlists', playlistId);
    const trackRef = doc(playlistRef, 'Tracks', id);
    return await runTransaction(db, async transaction => {
      if ((await transaction.get(trackRef)).exists()) return { success: true, duplicated: true, playlistId };
      transaction.set(trackRef, playlistTrackData(trackData));
      transaction.update(playlistRef, { trackCount: increment(1) });
      return { success: true, duplicated: false, playlistId };
    });
  } catch (error) {
    console.error('Erro ao adicionar à playlist:', error);
    return { success: false, error: error.message };
  }
}

export async function getPlaylistTracks(userId, playlistId, maxResults) {
  try {
    const tracksRef = collection(getDb(), 'users', userId, 'Playlists', playlistId, 'Tracks');
    const byDate = orderBy('addedAt', 'asc');
    const snapshot = await getDocs(maxResults ? query(tracksRef, byDate, limit(maxResults)) : query(tracksRef, byDate));
    return { tracks: snapshot.docs.map(item => ({ ...item.data(), id: item.id })) };
  } catch (error) {
    return { tracks: [], error: error.message || 'Não foi possível abrir a playlist.' };
  }
}

/**
 * Lista todas as playlists do usuário.
 */
export async function getPlaylists(userId, maxResults) {
  try {
    const db = getDb();
    const colRef = collection(db, 'users', userId, 'Playlists');
    const snapshot = await getDocs(maxResults ? query(colRef, limit(maxResults)) : colRef);
    const playlists = [];

    snapshot.forEach((docSnap) => {
      const data = docSnap.data();
      playlists.push({
        id: docSnap.id,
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
    return { playlists: [], count: 0, error: error.message || 'Falha ao carregar playlists.' };
  }
}

/**
 * Cria uma nova playlist.
 */
export async function createPlaylist(userId, name, description = '', firstTrack = null) {
  try {
    const playlistName = name?.trim();
    const id = firstTrack ? trackDocId(firstTrack) : null;
    if (!userId || !playlistName || (firstTrack && (!id || !firstTrack.uri))) {
      throw new Error('Informe um nome de playlist e uma faixa válida.');
    }
    const db = getDb();
    const playlistRef = doc(collection(db, 'users', userId, 'Playlists'));
    const playlist = {
      name: playlistName,
      description,
      artworkUrl: '',
      trackCount: firstTrack ? 1 : 0,
      createdAt: serverTimestamp(),
    };
    if (firstTrack) {
      const batch = writeBatch(db);
      batch.set(playlistRef, playlist);
      batch.set(doc(playlistRef, 'Tracks', id), playlistTrackData(firstTrack));
      await batch.commit();
    } else {
      await setDoc(playlistRef, playlist);
    }
    return { success: true, playlistId: playlistRef.id, playlistName };
  } catch (error) {
    console.error('Erro ao criar playlist:', error);
    return { success: false, error: error.message };
  }
}

