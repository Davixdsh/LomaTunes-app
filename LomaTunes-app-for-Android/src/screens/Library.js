/**
 * Library Screen - LomaTunes Mobile
 * 
 * User library screen.
 * 
 * Features:
 * - Playlist list
 * - Playback history
 * - Create a new playlist
 * - Favorites
 * - Focus navigation support (Bluetooth remote control)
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

import PlaylistImporter from '../components/PlaylistImporter';
import FocusManager from '../native/FocusManager';
import PlaylistItem from '../components/PlaylistItem';
import Focusable from '../components/Focusable';
import { getUserId } from '../services/userService';
import { prefetchLyricsForTrack } from '../services/lyricsService';
import { onIdentified, sameTrack } from '../services/artistService';
import { 
  getPlaylists, 
  createPlaylist,
  getPlaylistTracks,
  getHistory 
} from '../services/musicService';

export default function LibraryScreen({ navigation }) {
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
  const playlistInputRef = useRef(null);
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);

  // Load data
  const loadData = useCallback(async (showLoading = true) => {
    try {
      if (showLoading) setLoading(true);
      const uid = await getUserId();
      setUserId(uid);

      const [playlistsResult, historyResult] = await Promise.all([
        getPlaylists(uid),
        getHistory(uid),
      ]);

      setPlaylists(playlistsResult.playlists);
      setHistory(historyResult.history);
    } catch (err) {
      console.error('Erro ao carregar biblioteca:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // An artist confirmed in the background (MusicBrainz) is reflected in the
  // history without needing to reload the library.
  useEffect(() => {
    return onIdentified((enrichedTrack) => {
      if (!enrichedTrack?.uri) return;
      setHistory((previous) => previous.map((item) =>
        sameTrack(item, enrichedTrack) ? { ...item, ...enrichedTrack } : item
      ));
    });
  }, []);

  // Create playlist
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
        loadData(); // Reload list
        Alert.alert('Sucesso', 'Playlist criada!');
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
    const result = await getPlaylistTracks(userId, playlist.id);
    if (expandedId.current !== playlist.id) return;
    if (result.error) {
      expandedId.current = null;
      setExpanded(null);
      Alert.alert('Falha ao abrir a playlist', result.error);
    } else {
      setExpanded({ id: playlist.id, tracks: result.tracks });
    }
  }

  // Navigate to player with a history song
  const playTrack = (track) => {
    prefetchLyricsForTrack(track).catch(() => {});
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
      contentContainerStyle={styles.content}
      onScroll={(event) => { pageOffsetRef.current = event.nativeEvent.contentOffset.y; }}
      scrollEventThrottle={16}
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
    >
      {/* Playlists Section */}
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>Playlists</Text>
          <Focusable id="library-new-playlist" group="library" order={0} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => { setImportOpen(false); setShowCreateInput(!showCreateInput); }}>
            <TouchableOpacity
              focusable={false}
              onPress={() => { setImportOpen(false); setShowCreateInput(!showCreateInput); }}
            >
              <Text style={styles.addButton}>+ Nova</Text>
            </TouchableOpacity>
          </Focusable>
          <Focusable id="library-import-playlist" group="library" order={1} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
            onPress={() => { setShowCreateInput(false); setImportOpen(true); }}>
            <TouchableOpacity accessibilityRole="button" focusable={false} onPress={() => { setShowCreateInput(false); setImportOpen(true); }}>
              <Text style={styles.addButton}>Importar playlist</Text>
            </TouchableOpacity>
          </Focusable>
        </View>

        {importOpen && (
          <PlaylistImporter onDone={imported} onClose={closeImport}
            scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} />
        )}

        {/* Creation input */}
        {showCreateInput && (
          <View style={styles.createInputContainer}>
            <Focusable id="library-playlist-input" group="library" order={2} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => playlistInputRef.current?.focus()}>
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

        {/* Playlist list */}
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
                  {!expanded.loading && expanded.tracks.length > 0 && (
                    <Focusable id={`library-play-all-${index}`} group="library"
                      order={10 + index + 0.01} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
                      onPress={() => { prefetchLyricsForTrack(expanded.tracks[0]).catch(() => {}); navigation.navigate('Player', {
                        track: expanded.tracks[0],
                        queue: expanded.tracks,
                        playlistName: playlist.name,
                      }); }}>
                      <TouchableOpacity focusable={false} style={styles.playAllButton}
                        onPress={() => { prefetchLyricsForTrack(expanded.tracks[0]).catch(() => {}); navigation.navigate('Player', {
                          track: expanded.tracks[0],
                          queue: expanded.tracks,
                          playlistName: playlist.name,
                        }); }}>
                        <Text style={styles.playAllButtonText}>▶ Reproduzir playlist inteira</Text>
                      </TouchableOpacity>
                    </Focusable>
                  )}
                  {expanded.tracks.slice(0, visibleTracks).map((track, i) => (
                    <Focusable key={i} id={`library-import-track-${i}`} group="library"
                      order={10 + index + (i + 1) / (visibleTracks + 2)}
                      scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => playTrack(track)}>
                      <TouchableOpacity focusable={false} onPress={() => playTrack(track)} style={styles.historyItem}>
                        <Text numberOfLines={1} style={styles.historyTitle}>{i + 1}. {track.title}</Text>
                        <Text numberOfLines={1} style={styles.historyArtist}>{track.artist}</Text>
                      </TouchableOpacity>
                    </Focusable>
                  ))}
                  {expanded.tracks.length > visibleTracks && (
                    <Focusable id="library-import-more" group="library" order={10 + index + (visibleTracks + 1) / (visibleTracks + 2)}
                      scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
                      onPress={() => setVisibleTracks(n => n + 20)}>
                      <TouchableOpacity focusable={false} onPress={() => setVisibleTracks(n => n + 20)}>
                        <Text style={styles.addButton}>Mostrar mais faixas</Text>
                      </TouchableOpacity>
                    </Focusable>
                  )}
                </View>
              )}
            </View>
          ))
        ) : (
          <Text style={styles.emptyText}>
            Nenhuma playlist ainda. Crie uma para organizar suas músicas!
          </Text>
        )}
      </View>

      {/* History Section */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Histórico</Text>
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
  importedTracks: { paddingHorizontal: 12, marginBottom: 12 },
  playAllButton: { backgroundColor: '#1DB954', borderRadius: 8, paddingVertical: 12, paddingHorizontal: 16, marginBottom: 10, alignItems: 'center' },
  playAllButtonText: { color: '#fff', fontSize: 15, fontWeight: '700' },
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
