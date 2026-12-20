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

import { useFocusEffect } from '@react-navigation/native';
import PlaylistImporter from '../components/PlaylistImporter';
import FocusManager from '../native/FocusManager';
import PlaylistItem from '../components/PlaylistItem';
import Focusable from '../components/Focusable';
import { getUserId } from '../services/userService';
import { youtubePlaylists, youtubeHistory } from '../native/YtDlpBridge';
import { onYouTubeAccountChange } from '../services/youtubeAccountService';
import { prefetchLyricsForTrack } from '../services/lyricsService';
import {
  getPlaylists,
  createPlaylist,
  getHistory
} from '../services/musicService';
import {
  getDownloadsPlaylistTracks, DOWNLOADS_PLAYLIST_ID,
} from '../services/offlineService';

export default function LibraryScreen({ navigation }) {
  const [playlists, setPlaylists] = useState([]);
  const [downloadsCount, setDownloadsCount] = useState(0);
  const [youtubeAccountPlaylists, setYoutubeAccountPlaylists] = useState([]);
  const [youtubeHistoryTracks, setYoutubeHistoryTracks] = useState([]);
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [showCreateInput, setShowCreateInput] = useState(false);
  const [userId, setUserId] = useState(null);
  const [importOpen, setImportOpen] = useState(false);
  const playlistInputRef = useRef(null);
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);

  // Load data
  const loadData = useCallback(async (showLoading = true) => {
    try {
      if (showLoading) setLoading(true);
      const uid = await getUserId();
      setUserId(uid);

      const [playlistsResult, historyResult, downloadsTracks, accountResult, ytHistoryResult] = await Promise.all([
        getPlaylists(uid),
        getHistory(uid),
        // Auto-generated Downloads playlist: downloaded songs that
        // belong to no playlist of this profile.
        getDownloadsPlaylistTracks(uid).catch(() => []),
        youtubePlaylists(100).catch(() => null),
        // Account watch history, music only (filtered in Python:
        // no normal videos, no Shorts).
        youtubeHistory(50).catch(() => null),
      ]);

      setPlaylists(playlistsResult.playlists);
      setDownloadsCount((downloadsTracks || []).length);
      setYoutubeAccountPlaylists(accountResult?.playlists || []);
      setYoutubeHistoryTracks((ytHistoryResult?.tracks || []).map(t => ({
        ...t, id: t.videoId || t.id,
        artworkUrl: t.artworkUrl || t.thumbnail || null,
        uri: t.uri || `https://www.youtube.com/watch?v=${t.videoId || t.id}`,
      })));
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

  // Connecting/disconnecting Google refreshes the account playlists.
  useEffect(() => onYouTubeAccountChange(() => { loadData(false); }), [loadData]);

  // Returning to the library reflects news merged into imported
  // playlists by the background check that runs on app open.
  useFocusEffect(useCallback(() => {
    loadData(false);
  }, [loadData]));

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

  // A playlist opens on its own page (PlaylistDetail), not expanded
  // inline in the library list.
  function openPlaylist(playlist) {
    navigation.navigate('PlaylistDetail', { playlist, userId });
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
      scrollEnabled
      showsVerticalScrollIndicator
      persistentScrollbar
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

        {downloadsCount > 0 && (
          <Focusable id="library-downloads-playlist" group="library" order={5}
            scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
            onPress={() => openPlaylist({ id: DOWNLOADS_PLAYLIST_ID, name: 'Downloads' })}>
            <PlaylistItem
              playlist={{ id: DOWNLOADS_PLAYLIST_ID, name: 'Downloads', trackCount: downloadsCount }}
              onPress={() => openPlaylist({ id: DOWNLOADS_PLAYLIST_ID, name: 'Downloads' })} />
          </Focusable>
        )}

        {/* Playlist list */}
        {playlists.length > 0 ? (
          playlists.map((playlist, index) => (
            <View key={playlist.id}>
              <Focusable id={`library-playlist-${index}`} group="library" order={10 + index}
                scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => openPlaylist(playlist)}>
                <PlaylistItem playlist={playlist} onPress={() => openPlaylist(playlist)} />
              </Focusable>
            </View>
          ))
        ) : downloadsCount > 0 ? null : (
          <Text style={styles.emptyText}>
            Nenhuma playlist ainda. Crie uma para organizar suas músicas!
          </Text>
        )}
      </View>

      {youtubeAccountPlaylists.length > 0 && (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Playlists do YouTube</Text>
          {youtubeAccountPlaylists.map((playlist, index) => (
            <View key={playlist.id}>
              <Focusable id={`library-youtube-playlist-${index}`} group="library"
                order={40 + index} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
                onPress={() => openPlaylist(playlist)}>
                <PlaylistItem playlist={playlist} onPress={() => openPlaylist(playlist)} />
              </Focusable>
            </View>
          ))}
        </View>
      )}

      {youtubeHistoryTracks.length > 0 && (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Histórico do YouTube</Text>
          {youtubeHistoryTracks.map((item, index) => (
            <Focusable key={item.id || `yt-history-${index}`}
              id={`yt-history-${index}`} group="library" order={45 + index}
              scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
              onPress={() => playTrack(item)}>
              <TouchableOpacity focusable={false} style={styles.historyItem}
                onPress={() => playTrack(item)}>
                <View style={styles.historyInfo}>
                  <Text style={styles.historyTitle} numberOfLines={1}>{item.title}</Text>
                  <Text style={styles.historyArtist} numberOfLines={1}>{item.artist}</Text>
                </View>
              </TouchableOpacity>
            </Focusable>
          ))}
        </View>
      )}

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
