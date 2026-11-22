/**
 * Library Screen - LomaTunes Mobile
 * 
 * Tela de biblioteca do usuário.
 * 
 * Funcionalidades:
 * - Lista de playlists
 * - Histórico de reprodução
 * - Criar nova playlist
 * - Abrir e tocar músicas das playlists
 * - Suporte a navegação por foco (controle remoto Bluetooth)
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  TextInput,
  Alert,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';

import PlaylistItem from '../components/PlaylistItem';
import Focusable from '../components/Focusable';
import { getUserId } from '../services/userService';
import { onIdentified, sameTrack } from '../services/artistService';
import { 
  getPlaylists, 
  getPlaylistTracks,
  createPlaylist, 
  getHistory 
} from '../services/musicService';

export default function LibraryScreen({ navigation }) {
  const [playlists, setPlaylists] = useState([]);
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [showCreateInput, setShowCreateInput] = useState(false);
  const [userId, setUserId] = useState(null);
  const [playlistId, setPlaylistId] = useState(null);
  const [playlistContent, setPlaylistContent] = useState(null);
  const [error, setError] = useState('');
  const playlistInputRef = useRef(null);
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);

  // Carregar dados
  const loadData = useCallback(async () => {
    try {
      setLoading(true);
      setError('');
      const uid = await getUserId();
      setUserId(uid);

      const [playlistsResult, historyResult] = await Promise.all([
        getPlaylists(uid),
        getHistory(uid),
      ]);

      setPlaylists(playlistsResult.playlists);
      setHistory(historyResult.history);
      setError(playlistsResult.error || historyResult.error || '');
    } catch (err) {
      console.error('Erro ao carregar biblioteca:', err);
      setError('Não foi possível carregar a biblioteca.');
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(useCallback(() => {
    loadData();
  }, [loadData]));

  useEffect(() => {
    setPlaylistContent(null);
    if (!userId || !playlistId || loading) return undefined;
    let active = true;
    getPlaylistTracks(userId, playlistId).then(result => {
      if (active) setPlaylistContent({ ...result, playlistId });
    });
    return () => { active = false; };
  }, [userId, playlistId, loading]);

  // Artista confirmado em segundo plano (MusicBrainz) reflete no histórico sem
  // precisar recarregar a biblioteca.
  useEffect(() => {
    return onIdentified((enrichedTrack) => {
      if (!enrichedTrack?.uri) return;
      setHistory((previous) => previous.map((item) =>
        sameTrack(item, enrichedTrack) ? { ...item, ...enrichedTrack } : item
      ));
    });
  }, []);

  // Criar playlist
  const handleCreatePlaylist = async () => {
    if (!newPlaylistName.trim()) {
      Alert.alert('Erro', 'Digite um nome para a playlist');
      return;
    }

    try {
      const result = await createPlaylist(userId, newPlaylistName.trim());
      
      if (result.success) {
        setNewPlaylistName('');
        setShowCreateInput(false);
        loadData(); // Recarregar lista
        Alert.alert('Sucesso', 'Playlist criada!');
      } else {
        Alert.alert('Erro', result.error || 'Não foi possível criar a playlist.');
      }
    } catch {
      Alert.alert('Erro', 'Não foi possível criar a playlist');
    }
  };

  // Navegar para player com música do histórico
  const playTrack = (track) => {
    navigation.navigate('Player', { track });
  };
  const togglePlaylist = id => setPlaylistId(current => current === id ? null : id);
  const openedPlaylist = playlists.find(playlist => playlist.id === playlistId);
  const shownContent = playlistContent?.playlistId === playlistId ? playlistContent : null;

  if (loading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color="#1DB954" />
      </View>
    );
  }

  return (
    <ScrollView
      ref={pageScrollRef}
      style={styles.container}
      contentContainerStyle={styles.content}
      onScroll={(event) => { pageOffsetRef.current = event.nativeEvent.contentOffset.y; }}
      scrollEventThrottle={16}
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
    >
      {!!error && <Text accessibilityLiveRegion="polite" style={styles.emptyText}>{error}</Text>}
      {/* Seção Playlists */}
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>Playlists</Text>
          <Focusable id="library-new-playlist" group="library" order={0} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => setShowCreateInput(!showCreateInput)}>
            <TouchableOpacity
              focusable={false}
              onPress={() => setShowCreateInput(!showCreateInput)}
            >
              <Text style={styles.addButton}>+ Nova</Text>
            </TouchableOpacity>
          </Focusable>
        </View>

        {/* Input de criação */}
        {showCreateInput && (
          <View style={styles.createInputContainer}>
            <Focusable id="library-playlist-input" group="library" order={1} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => playlistInputRef.current?.focus()}>
              <TextInput
                ref={playlistInputRef}
                style={styles.createInput}
                placeholder="Nome da playlist"
              placeholderTextColor="#727272"
              value={newPlaylistName}
              onChangeText={setNewPlaylistName}
                onSubmitEditing={handleCreatePlaylist}
              />
            </Focusable>
            <Focusable id="library-create-btn" group="library" order={2} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={handleCreatePlaylist}>
              <TouchableOpacity
                style={styles.createButton}
                onPress={handleCreatePlaylist}
                focusable={false}
              >
                <Text style={styles.createButtonText}>Criar</Text>
              </TouchableOpacity>
            </Focusable>
          </View>
        )}

        {/* Lista de playlists */}
        {playlists.length > 0 ? (
          playlists.map((playlist, index) => (
            <Focusable
              key={playlist.id}
              id={`library-playlist-${index}`}
              group="library"
              order={10 + index}
              scrollRef={pageScrollRef}
              scrollOffsetRef={pageOffsetRef}
              onPress={() => togglePlaylist(playlist.id)}
            >
              <PlaylistItem
                playlist={playlist}
                onPress={() => togglePlaylist(playlist.id)}
              />
            </Focusable>
          ))
        ) : (
          <Text style={styles.emptyText}>
            Nenhuma playlist ainda. Crie uma para organizar suas músicas!
          </Text>
        )}
      </View>

      {openedPlaylist && (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>{openedPlaylist.name}</Text>
          {!shownContent && <ActivityIndicator color="#1DB954" />}
          {!!shownContent?.error && <Text accessibilityLiveRegion="polite" style={styles.emptyText}>{shownContent.error}</Text>}
          {shownContent && !shownContent.error && shownContent.tracks.length === 0 && (
            <Text style={styles.emptyText}>Esta playlist está vazia.</Text>
          )}
          {shownContent?.tracks.map((track, index) => (
            <Focusable key={track.id} id={`playlist-track-${track.id}`} group="library"
              order={60 + index} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
              onPress={() => playTrack(track)}>
              <TouchableOpacity focusable={false} style={styles.historyItem} onPress={() => playTrack(track)}>
                <View style={styles.historyInfo}>
                  <Text style={styles.historyTitle} numberOfLines={1}>{track.title}</Text>
                  <Text style={styles.historyArtist} numberOfLines={1}>{track.artist}</Text>
                </View>
              </TouchableOpacity>
            </Focusable>
          ))}
        </View>
      )}

      {/* Seção Histórico */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Histórico</Text>
        {history.length > 0 ? (
          history.slice(0, 50).map((item, index) => (
            <Focusable
              key={item.id || `history-${index}`}
              id={`history-${index}`}
              group="library"
              order={1000 + index}
              scrollRef={pageScrollRef}
              scrollOffsetRef={pageOffsetRef}
              onPress={() => playTrack(item)}
            >
              <TouchableOpacity
                focusable={false}
                style={styles.historyItem}
                onPress={() => playTrack(item)}
              >
                <View style={styles.historyInfo}>
                  <Text style={styles.historyTitle} numberOfLines={1}>
                    {item.title}
                  </Text>
                  <Text style={styles.historyArtist} numberOfLines={1}>
                    {item.artist}
                  </Text>
                </View>
              </TouchableOpacity>
            </Focusable>
          ))
        ) : (
          <Text style={styles.emptyText}>
            Suas músicas tocadas aparecerão aqui.
          </Text>
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
  },
  content: {
    padding: 20,
    paddingBottom: 46,
    width: '100%',
    maxWidth: 1500,
    alignSelf: 'center',
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#121212',
  },
  section: {
    marginBottom: 30,
  },
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 15,
  },
  sectionTitle: {
    fontSize: 22,
    fontWeight: 'bold',
    color: '#fff',
  },
  addButton: {
    color: '#1DB954',
    fontSize: 16,
    fontWeight: '600',
  },
  createInputContainer: {
    flexDirection: 'row',
    alignItems: 'stretch',
    marginBottom: 15,
    gap: 10,
  },
  createInput: {
    flex: 1,
    backgroundColor: '#282828',
    borderRadius: 8,
    padding: 12,
    color: '#fff',
    fontSize: 16,
  },
  createButton: {
    backgroundColor: '#1DB954',
    borderRadius: 8,
    paddingHorizontal: 20,
    justifyContent: 'center',
  },
  createButtonText: {
    color: '#fff',
    fontWeight: '600',
    fontSize: 16,
  },
  emptyText: {
    color: '#727272',
    fontSize: 14,
    fontStyle: 'italic',
  },
  historyItem: {
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#282828',
  },
  historyInfo: {
    flex: 1,
  },
  historyTitle: {
    color: '#fff',
    fontSize: 16,
    marginBottom: 2,
  },
  historyArtist: {
    color: '#727272',
    fontSize: 14,
  },
});
