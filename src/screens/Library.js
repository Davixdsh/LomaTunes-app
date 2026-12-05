/**
 * Library Screen - LomaTunes Mobile
 * 
 * Tela de biblioteca do usuário.
 * 
 * Funcionalidades:
 * - Lista de playlists
 * - Histórico de reprodução
 * - Criar nova playlist
 * - Favoritos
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
import useAppLayout from '../layout/useAppLayout';

import PlaylistImporter from '../components/PlaylistImporter';
import FocusManager from '../native/FocusManager';
import PlaylistItem from '../components/PlaylistItem';
import Focusable from '../components/Focusable';
import { getUserId } from '../services/userService';
import { onIdentified, sameTrack } from '../services/artistService';
import { 
  getPlaylists, 
  createPlaylist,
  getPlaylistTracks,
  getHistory 
} from '../services/musicService';

export default function LibraryScreen({ navigation }) {
  const { pageStyle, isTV } = useAppLayout();
  const [playlists, setPlaylists] = useState([]);
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [showCreateInput, setShowCreateInput] = useState(false);
  const [userId, setUserId] = useState(null);
  const [importOpen, setImportOpen] = useState(false);
  const [expanded, setExpanded] = useState(null);
  const [visibleTracks, setVisibleTracks] = useState(20);
  const expandedId = useRef(null);
  const libraryRequest = useRef(0);
  const tracksRequest = useRef(0);
  const currentUserId = useRef(null);
  const [readError, setReadError] = useState('');
  const playlistInputRef = useRef(null);
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);

  const loadExpandedTracks = useCallback(async (uid, playlistId) => {
    const request = ++tracksRequest.current;
    const result = await getPlaylistTracks(uid, playlistId);
    if (request !== tracksRequest.current || expandedId.current !== playlistId) return;
    if (result.error) {
      expandedId.current = null;
      setExpanded(null);
      Alert.alert('Falha ao abrir a playlist', result.error);
    } else {
      setExpanded({ id: playlistId, tracks: result.tracks });
    }
  }, []);

  const loadData = useCallback(async (showLoading = false) => {
    const request = ++libraryRequest.current;
    if (showLoading) setLoading(true);
    try {
      const uid = await getUserId();
      if (request !== libraryRequest.current) return;
      if (currentUserId.current !== uid) {
        currentUserId.current = uid;
        expandedId.current = null;
        setExpanded(null);
        setPlaylists([]);
        setHistory([]);
      }
      setUserId(uid);
      const [lists, recent] = await Promise.all([getPlaylists(uid), getHistory(uid)]);
      if (request !== libraryRequest.current) return;
      setReadError(lists.error || recent.error || '');
      if (!lists.error) setPlaylists(lists.playlists);
      if (!recent.error) setHistory(recent.history);
      if (expandedId.current) await loadExpandedTracks(uid, expandedId.current);
    } catch (err) {
      if (request === libraryRequest.current) setReadError(err.message || 'Falha ao carregar a biblioteca.');
    } finally {
      if (request === libraryRequest.current) setLoading(false);
    }
  }, [loadExpandedTracks]);

  useFocusEffect(useCallback(() => {
    loadData();
    return () => { libraryRequest.current++; tracksRequest.current++; };
  }, [loadData]));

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
        Alert.alert('Falha ao criar a playlist', result.error || 'Tente novamente.');
      }
    } catch (err) {
      Alert.alert('Erro', 'Não foi possível criar a playlist');
    }
  };

  function closeImport() {
    setImportOpen(false);
    setTimeout(() => FocusManager.focus('library-import-playlist'), 0);
  }

  async function imported(result) {
    closeImport();
    await loadData(false);
    const title = result.existing ? 'Playlist já importada' : 'Playlist importada';
    const skipped = result.skipped ? `\n${result.skipped} ${result.skipped === 1 ? 'faixa ficou de fora' : 'faixas ficaram de fora'} por indisponibilidade ou falta de correspondência.` : '';
    Alert.alert(title, `${result.name} · ${result.count} ${result.count === 1 ? 'faixa' : 'faixas'}.${skipped}`);
  }

  async function openPlaylist(playlist) {
    if (expandedId.current === playlist.id) {
      expandedId.current = null;
      setExpanded(null);
      return;
    }
    expandedId.current = playlist.id;
    setVisibleTracks(20);
    setExpanded({ id: playlist.id, loading: true, tracks: [] });
    await loadExpandedTracks(userId, playlist.id);
  }

  // Navegar para player com música do histórico
  const playTrack = (track) => {
    navigation.navigate('Player', { track });
  };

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
      contentContainerStyle={[styles.content, pageStyle]}
      onScroll={(event) => { pageOffsetRef.current = event.nativeEvent.contentOffset.y; }}
      scrollEventThrottle={16}
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
    >
      {!!readError && (
        <View>
          <Text style={styles.readError}>Não foi possível atualizar a biblioteca.</Text>
          <Focusable id="library-retry" group="library" order={-1} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => loadData()}>
            <TouchableOpacity style={styles.textAction} focusable={false} onPress={() => loadData()}>
              <Text style={styles.addButton}>Tentar novamente</Text>
            </TouchableOpacity>
          </Focusable>
        </View>
      )}
      {/* Seção Playlists */}
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionTitle, isTV && styles.sectionTitleTV]}>Playlists</Text>
          <Focusable id="library-new-playlist" group="library" order={0} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => { setImportOpen(false); setShowCreateInput(!showCreateInput); }}>
            <TouchableOpacity
              style={styles.textAction}
              focusable={false}
              onPress={() => { setImportOpen(false); setShowCreateInput(!showCreateInput); }}
            >
              <Text style={styles.addButton}>+ Nova</Text>
            </TouchableOpacity>
          </Focusable>
          <Focusable id="library-import-playlist" group="library" order={1} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
            onPress={() => { setShowCreateInput(false); setImportOpen(true); }}>
            <TouchableOpacity style={styles.textAction} accessibilityRole="button" focusable={false} onPress={() => { setShowCreateInput(false); setImportOpen(true); }}>
              <Text style={styles.addButton}>Importar playlist</Text>
            </TouchableOpacity>
          </Focusable>
        </View>

        {importOpen && (
          <PlaylistImporter onDone={imported} onClose={closeImport}
            scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} />
        )}

        {/* Input de criação */}
        {showCreateInput && (
          <View style={styles.createInputContainer}>
            <Focusable style={styles.inputTarget} id="library-playlist-input" group="library" order={2} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => playlistInputRef.current?.focus()}>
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
            <Focusable id="library-create-btn" group="library" order={3} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={handleCreatePlaylist}>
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
            <View key={playlist.id}>
              <Focusable id={`library-playlist-${index}`} group="library" order={10 + index}
                scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => openPlaylist(playlist)}>
                <PlaylistItem playlist={playlist} onPress={() => openPlaylist(playlist)} />
              </Focusable>
              {expanded?.id === playlist.id && (
                <View style={styles.importedTracks}>
                  {expanded.loading && <ActivityIndicator color="#1DB954" />}
                  {!expanded.loading && !expanded.tracks.length && <Text style={styles.emptyText}>Esta playlist ainda está vazia.</Text>}
                  {expanded.tracks.slice(0, visibleTracks).map((track, i) => (
                    <Focusable key={i} id={`library-import-track-${i}`} group="library"
                      order={10 + index + (i + 1) / (visibleTracks + 2)}
                      scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => playTrack(track)}>
                      <TouchableOpacity focusable={false} onPress={() => playTrack(track)} style={styles.historyItem}>
                        <Text numberOfLines={1} style={[styles.historyTitle, isTV && styles.historyTitleTV]}>{i + 1}. {track.title}</Text>
                        <Text numberOfLines={1} style={styles.historyArtist}>{track.artist}</Text>
                      </TouchableOpacity>
                    </Focusable>
                  ))}
                  {expanded.tracks.length > visibleTracks && (
                    <Focusable id="library-import-more" group="library" order={10 + index + (visibleTracks + 1) / (visibleTracks + 2)}
                      scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
                      onPress={() => setVisibleTracks(n => n + 20)}>
                      <TouchableOpacity style={styles.textAction} focusable={false} onPress={() => setVisibleTracks(n => n + 20)}>
                        <Text style={styles.addButton}>Mostrar mais faixas</Text>
                      </TouchableOpacity>
                    </Focusable>
                  )}
                </View>
              )}
            </View>
          ))
        ) : !readError && (
          <Text style={styles.emptyText}>
            Nenhuma playlist ainda. Crie uma para organizar suas músicas!
          </Text>
        )}
      </View>

      {/* Seção Histórico */}
      <View style={styles.section}>
        <Text style={[styles.sectionTitle, isTV && styles.sectionTitleTV]}>Histórico</Text>
        {history.length > 0 ? (
          history.slice(0, 50).map((item, index) => (
            <Focusable
              key={item.id || `history-${index}`}
              id={`history-${index}`}
              group="library"
              order={Math.max(50, 10 + playlists.length) + index}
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
                  <Text style={[styles.historyTitle, isTV && styles.historyTitleTV]} numberOfLines={1}>
                    {item.title}
                  </Text>
                  <Text style={styles.historyArtist} numberOfLines={1}>
                    {item.artist}
                  </Text>
                </View>
              </TouchableOpacity>
            </Focusable>
          ))
        ) : !readError && (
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
    paddingVertical: 20,
    paddingBottom: 40,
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
  importedTracks: { paddingHorizontal: 12, marginBottom: 12 },
  sectionHeader: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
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
    minHeight: 48,
    backgroundColor: '#282828',
    borderRadius: 8,
    padding: 12,
    color: '#fff',
    fontSize: 16,
  },
  readError: { color: '#ffc3bf', fontSize: 16 },
  inputTarget: { flex: 1, minWidth: 0 },
  textAction: { minHeight: 48, paddingHorizontal: 8, justifyContent: 'center' },
  sectionTitleTV: { fontSize: 26 },
  historyTitleTV: { fontSize: 19 },
  createButton: {
    minHeight: 48,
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
