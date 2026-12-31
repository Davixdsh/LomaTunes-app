/**
 * Library Screen - LomaTunes
 *
 * YouTube Music-style library (Davi 2026-12-26): BIBLIOTECA /
 * DOWNLOADS tabs and filter chips Playlists, Músicas, Álbuns,
 * Artistas, Perfis, Podcasts. With no chip selected the grid mixes
 * playlists with the most listened artists and the rest; tapping a
 * chip filters, tapping it again clears. Artist cards open the
 * Artist page. Focus navigation support (D-pad) throughout.
 */
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity,
  ActivityIndicator, TextInput, Alert, useWindowDimensions,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import PlaylistImporter from '../components/PlaylistImporter';
import FocusManager from '../native/FocusManager';
import Focusable from '../components/Focusable';
import TrackArtwork from '../components/TrackArtwork';
import { getUserId } from '../services/userService';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  youtubePlaylists, youtubeHistory, youtubeArtist,
} from '../native/YtDlpBridge';
import { onYouTubeAccountChange } from '../services/youtubeAccountService';
import { normalizeName } from '../services/artistService';
import { prefetchLyricsForTrack } from '../services/lyricsService';
import { initialMediaTypeForTrack } from '../utils/playbackMode';
import { dedupeAudioVideoPairs } from '../utils/queuePairs';
import {
  getPlaylists, createPlaylist, getHistory,
} from '../services/musicService';
import {
  getDownloadsPlaylistTracks, DOWNLOADS_PLAYLIST_ID,
} from '../services/offlineService';
import {
  loadProfiles, setActiveProfile,
} from '../services/profileService';
import {
  LIBRARY_FILTERS, dedupeSongs, deriveArtists, deriveAlbums, sortCards,
} from './libraryModel';

export default function LibraryScreen({ navigation }) {
  const [playlists, setPlaylists] = useState([]);
  const [downloadsCount, setDownloadsCount] = useState(0);
  const [youtubeAccountPlaylists, setYoutubeAccountPlaylists] = useState([]);
  const [youtubeHistoryTracks, setYoutubeHistoryTracks] = useState([]);
  const [history, setHistory] = useState([]);
  const [profiles, setProfiles] = useState([]);
  const [activeProfileId, setActiveProfileId] = useState(null);
  const [filter, setFilter] = useState(null);
  const [sortMode, setSortMode] = useState('recent');
  const [loading, setLoading] = useState(true);
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [showCreateInput, setShowCreateInput] = useState(false);
  const [userId, setUserId] = useState(null);
  // Official artist photos resolved from YouTube (never song
  // covers), keyed by lowercase name; refreshed after a day so
  // the Library never shows stale identity (Davi 2026-12-26).
  const [artistArtwork, setArtistArtwork] = useState({});
  const artistArtworkRef = useRef({});
  const artistLookupRef = useRef(new Set());
  const [importOpen, setImportOpen] = useState(false);
  const playlistInputRef = useRef(null);
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);
  const chipsScrollRef = useRef(null);
  const chipsOffsetRef = useRef(0);
  const { width } = useWindowDimensions();
  const cardWidth = width >= 1100 ? '15%' : width >= 700 ? '22.5%' : '30.5%';

  const loadData = useCallback(async (showLoading = true) => {
    try {
      if (showLoading) setLoading(true);
      const uid = await getUserId();
      setUserId(uid);
      const [playlistsResult, historyResult, downloadsTracks,
        accountResult, ytHistoryResult, profileSnapshot] = await Promise.all([
        getPlaylists(uid),
        getHistory(uid),
        getDownloadsPlaylistTracks(uid).catch(() => []),
        youtubePlaylists(100).catch(() => null),
        youtubeHistory(50).catch(() => null),
        loadProfiles().catch(() => null),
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
      if (profileSnapshot) {
        setProfiles(profileSnapshot.profiles || []);
        setActiveProfileId(profileSnapshot.activeId);
      }
    } catch (err) {
      console.error('Erro ao carregar biblioteca:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { loadData(); }, [loadData]);
  useEffect(() => onYouTubeAccountChange(() => { loadData(false); }), [loadData]);
  useFocusEffect(useCallback(() => { loadData(false); }, [loadData]));

  // Músicas is an audio list: history keeps both plays, but an
  // ATV/OMV pair shows once as studio audio (clip via flip).
  const songs = useMemo(
    () => dedupeAudioVideoPairs(
      dedupeSongs(history, youtubeHistoryTracks)).queue,
    [history, youtubeHistoryTracks]);
  const artists = useMemo(() => deriveArtists(songs), [songs]);
  const albums = useMemo(() => deriveAlbums(songs), [songs]);

  const playlistCards = useMemo(() => {
    const cards = [];
    if (downloadsCount > 0) {
      cards.push({
        kind: 'playlist', id: DOWNLOADS_PLAYLIST_ID, title: 'Downloads',
        subtitle: `Playlist • ${downloadsCount} ${downloadsCount === 1 ? 'item' : 'itens'}`,
        artworkUrl: null,
        playlist: { id: DOWNLOADS_PLAYLIST_ID, name: 'Downloads' },
      });
    }
    for (const playlist of playlists) {
      cards.push({
        kind: 'playlist', id: `local:${playlist.id}`,
        title: playlist.name || 'Sem nome',
        subtitle: `Playlist • ${playlist.trackCount || 0} ${(playlist.trackCount || 0) === 1 ? 'item' : 'itens'}`,
        artworkUrl: playlist.artworkUrl || null, playlist,
      });
    }
    for (const playlist of youtubeAccountPlaylists) {
      cards.push({
        kind: 'playlist', id: `youtube:${playlist.id}`,
        title: playlist.name || playlist.title || 'Sem nome',
        subtitle: playlist.subtitle
          || `Playlist • YouTube${playlist.trackCount ? ` • ${playlist.trackCount} itens` : ''}`,
        artworkUrl: playlist.artworkUrl || playlist.thumbnail || null,
        playlist,
      });
    }
    return cards;
  }, [downloadsCount, playlists, youtubeAccountPlaylists]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const TTL = 24 * 60 * 60 * 1000;
      let cache = {};
      try {
        cache = JSON.parse(
          await AsyncStorage.getItem('@loma_artist_artwork_v2') || '{}');
      } catch (_) { cache = {}; }
      const now = Date.now();
      const fresh = {};
      for (const [key, entry] of Object.entries(cache)) {
        if (entry?.artworkUrl && now - (entry.at || 0) < TTL) {
          fresh[key] = entry;
        }
      }
      if (!cancelled && Object.keys(fresh).length) {
        artistArtworkRef.current = { ...artistArtworkRef.current, ...fresh };
        setArtistArtwork(artistArtworkRef.current);
      }
      const missing = artists.slice(0, 24).filter((artist) => {
        const key = artist.name.toLowerCase();
        const known = artistArtworkRef.current[key];
        const knownFresh = known?.artworkUrl
          && now - (known.at || 0) < TTL && (known.at || 0) <= now;
        return !knownFresh && !artistLookupRef.current.has(key);
      });
      missing.forEach((artist) =>
        artistLookupRef.current.add(artist.name.toLowerCase()));
      for (let i = 0; i < missing.length && !cancelled; i += 4) {
        const batch = missing.slice(i, i + 4);
        const results = await Promise.all(batch.map(async (artist) => {
          const result = await youtubeArtist(
            artist.name, artist.browseId || '', { summary: true })
            .catch(() => null);
          const found = result?.artist;
          const valid = found
            && normalizeName(found.name) === normalizeName(artist.name);
          const artworkUrl = valid
            ? (found.avatar || found.thumbnail || null) : null;
          return artworkUrl ? [artist.name.toLowerCase(), {
            artworkUrl, browseId: found.browseId || artist.browseId || '',
            at: Date.now(),
          }] : null;
        }));
        const foundEntries = results.filter(Boolean);
        if (!foundEntries.length || cancelled) continue;
        artistArtworkRef.current = {
          ...artistArtworkRef.current, ...Object.fromEntries(foundEntries),
        };
        setArtistArtwork(artistArtworkRef.current);
        AsyncStorage.setItem('@loma_artist_artwork_v2',
          JSON.stringify(artistArtworkRef.current)).catch(() => {});
      }
    })();
    return () => { cancelled = true; };
  }, [artists]);

  const artistCards = useMemo(() => artists.map((artist) => {
    const resolved = artistArtwork[artist.name.toLowerCase()];
    return {
      ...artist,
      artworkUrl: resolved?.artworkUrl || null,
      browseId: resolved?.browseId || artist.browseId || '',
      subtitle: `Artista • ${artist.plays} ${artist.plays === 1 ? 'reprodução' : 'reproduções'}`,
    };
  }), [artists, artistArtwork]);
  const albumCards = useMemo(() => albums.map((album) => ({
    ...album,
    subtitle: `Álbum${album.artist ? ` • ${album.artist}` : ''}`,
  })), [albums]);
  const profileCards = useMemo(() => profiles.map((profile) => ({
    kind: 'profile', id: `profile:${profile.id}`,
    title: profile.name || 'Perfil',
    subtitle: profile.id === activeProfileId ? 'Perfil • atual' : 'Perfil',
    artworkUrl: profile.avatarUrl || null, profile,
  })), [profiles, activeProfileId]);

  // No chip selected: playlists first, then most listened artists,
  // albums and profiles mixed in the same grid, like the reference.
  const gridCards = useMemo(() => {
    const byFilter = {
      playlists: playlistCards, albums: albumCards,
      artists: artistCards, profiles: profileCards, podcasts: [],
    };
    const cards = filter
      ? (byFilter[filter] || [])
      : [...playlistCards, ...artistCards, ...albumCards, ...profileCards];
    return sortCards(cards, sortMode);
  }, [filter, playlistCards, artistCards, albumCards, profileCards, sortMode]);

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
        loadData();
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

  function openPlaylist(playlist) {
    navigation.navigate('PlaylistDetail', { playlist, userId });
  }

  const playTrack = (track) => {
    prefetchLyricsForTrack(track).catch(() => {});
    // History/clip identity opens as video; explicit params
    // also clear stale merged route params (items 1, 80).
    navigation.navigate('Player', {
      track,
      initialMediaType: initialMediaTypeForTrack(track),
      queue: null, initialIndex: 0, reattachTrackUri: null,
    });
  };

  async function openCard(card) {
    if (card.kind === 'playlist') openPlaylist(card.playlist);
    else if (card.kind === 'artist') {
      navigation.navigate('Artist', {
        artist: {
          name: card.name, browseId: card.browseId || '',
          artworkUrl: card.artworkUrl, artworkIsArtist: !!card.artworkUrl,
        },
      });
    } else if (card.kind === 'album') {
      if (card.firstTrack) playTrack(card.firstTrack);
    } else if (card.kind === 'profile') {
      if (card.profile.id !== activeProfileId) {
        await setActiveProfile(card.profile.id);
        loadData(false);
      }
    }
  }

  if (loading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color="#1DB954" />
      </View>
    );
  }

  const emptyByFilter = {
    playlists: 'Nenhuma playlist ainda. Crie uma para organizar suas músicas!',
    albums: 'Nenhum álbum no seu histórico ainda.',
    artists: 'Os artistas que você ouvir aparecerão aqui.',
    profiles: 'Nenhum perfil encontrado.',
    podcasts: 'Nenhum podcast salvo ainda.',
  };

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
      <View style={styles.topTabs}>
        <View style={[styles.topTab, styles.topTabActive]}>
          <Text style={[styles.topTabText, styles.topTabTextActive]}>BIBLIOTECA</Text>
        </View>
        <Focusable id="library-tab-downloads" group="library" order={0}
          scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
          onPress={() => openPlaylist({ id: DOWNLOADS_PLAYLIST_ID, name: 'Downloads' })}>
          <TouchableOpacity focusable={false} style={styles.topTab}
            onPress={() => openPlaylist({ id: DOWNLOADS_PLAYLIST_ID, name: 'Downloads' })}>
            <Text style={styles.topTabText}>DOWNLOADS</Text>
          </TouchableOpacity>
        </Focusable>
      </View>

      <View style={styles.chipsRow}>
        <ScrollView ref={chipsScrollRef} horizontal
          showsHorizontalScrollIndicator={false}
          onScroll={(e) => {
            chipsOffsetRef.current = e.nativeEvent.contentOffset.x;
          }}
          scrollEventThrottle={16}
          contentContainerStyle={styles.chipsContent}>
          {LIBRARY_FILTERS.map((item, index) => {
            const selected = filter === item.id;
            const toggle = () => setFilter(selected ? null : item.id);
            return (
              <Focusable key={item.id} id={`library-chip-${item.id}`}
                group="library" order={1 + index}
                scrollRef={chipsScrollRef} scrollOffsetRef={chipsOffsetRef}
                scrollDirection="horizontal"
                scrollRefs={[{ ref: pageScrollRef, offsetRef: pageOffsetRef, direction: 'vertical' }]}
                onPress={toggle}>
                <TouchableOpacity focusable={false} onPress={toggle}
                  style={[styles.chip, selected && styles.chipSelected]}>
                  <Text style={[styles.chipText, selected && styles.chipTextSelected]}>
                    {item.label}
                  </Text>
                </TouchableOpacity>
              </Focusable>
            );
          })}
        </ScrollView>
        <Focusable id="library-sort" group="library" order={8}
          scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
          onPress={() => setSortMode(sortMode === 'recent' ? 'name' : 'recent')}>
          <TouchableOpacity focusable={false} style={styles.sortButton}
            onPress={() => setSortMode(sortMode === 'recent' ? 'name' : 'recent')}>
            <Text style={styles.sortText}>
              {sortMode === 'recent' ? 'Atividade recente' : 'Nome (A–Z)'} ▾
            </Text>
          </TouchableOpacity>
        </Focusable>
      </View>

      {(filter === null || filter === 'playlists') && (
        <View style={styles.actionsRow}>
          <Focusable id="library-new-playlist" group="library" order={10}
            scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
            onPress={() => { setImportOpen(false); setShowCreateInput(!showCreateInput); }}>
            <TouchableOpacity focusable={false}
              onPress={() => { setImportOpen(false); setShowCreateInput(!showCreateInput); }}>
              <Text style={styles.addButton}>+ Nova playlist</Text>
            </TouchableOpacity>
          </Focusable>
          <Focusable id="library-import-playlist" group="library" order={11}
            scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
            onPress={() => { setShowCreateInput(false); setImportOpen(true); }}>
            <TouchableOpacity accessibilityRole="button" focusable={false}
              onPress={() => { setShowCreateInput(false); setImportOpen(true); }}>
              <Text style={styles.addButton}>Importar playlist</Text>
            </TouchableOpacity>
          </Focusable>
        </View>
      )}

      {importOpen && (
        <PlaylistImporter onDone={imported} onClose={closeImport}
          scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} />
      )}

      {showCreateInput && (
        <View style={styles.createInputContainer}>
          <Focusable id="library-playlist-input" group="library" order={12}
            scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
            onPress={() => playlistInputRef.current?.focus()}>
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
          <Focusable id="library-create-btn" group="library" order={13}
            scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
            onPress={handleCreatePlaylist}>
            <TouchableOpacity style={styles.createButton}
              onPress={handleCreatePlaylist} focusable={false}>
              <Text style={styles.createButtonText}>Criar</Text>
            </TouchableOpacity>
          </Focusable>
        </View>
      )}

      {filter === 'songs' ? (
        songs.length > 0 ? (sortMode === 'name'
          ? [...songs].sort((a, b) => String(a.title || '')
            .localeCompare(String(b.title || ''), 'pt-BR'))
          : songs).slice(0, 100).map((item, index) => (
          <Focusable key={item.videoId || item.id || `library-song-${index}`}
            id={`library-song-${index}`} group="library" order={20 + index}
            scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
            onPress={() => playTrack(item)}>
            <TouchableOpacity focusable={false} style={styles.songRow}
              onPress={() => playTrack(item)}>
              <View style={styles.songArtwork}>
                <TrackArtwork uri={item.artworkUrl || item.thumbnail}
                  style={styles.cardImage} placeholderText="♫" />
              </View>
              <View style={styles.songInfo}>
                <Text style={styles.songTitle} numberOfLines={1}>{item.title}</Text>
                <Text style={styles.songArtist} numberOfLines={1}>{item.artist}</Text>
              </View>
            </TouchableOpacity>
          </Focusable>
        )) : (
          <Text style={styles.emptyText}>Suas músicas tocadas aparecerão aqui.</Text>
        )
      ) : gridCards.length > 0 ? (
        <View style={styles.grid}>
          {gridCards.map((card, index) => {
            const round = card.kind === 'artist' || card.kind === 'profile';
            return (
              <View key={card.id} style={[styles.cardSlot, { width: cardWidth }]}>
                <Focusable id={`library-card-${index}`} group="library"
                  order={20 + index}
                  scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
                  onPress={() => openCard(card)}>
                  <TouchableOpacity focusable={false} style={styles.card}
                    onPress={() => openCard(card)} activeOpacity={0.7}>
                    <View style={[styles.cardArtwork, round && styles.cardArtworkRound]}>
                      <TrackArtwork uri={card.artworkUrl}
                        style={styles.cardImage}
                        placeholderText={card.kind === 'artist' ? '♪' : '♫'} />
                    </View>
                    <Text style={styles.cardTitle} numberOfLines={2}>{card.title}</Text>
                    <Text style={styles.cardSubtitle} numberOfLines={2}>{card.subtitle}</Text>
                  </TouchableOpacity>
                </Focusable>
              </View>
            );
          })}
        </View>
      ) : (
        <Text style={styles.emptyText}>
          {emptyByFilter[filter] || 'Nada por aqui ainda.'}
        </Text>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#121212' },
  content: {
    padding: 20, paddingBottom: 46, width: '100%',
    maxWidth: 1500, alignSelf: 'center',
  },
  loadingContainer: {
    flex: 1, justifyContent: 'center', alignItems: 'center',
    backgroundColor: '#121212',
  },
  topTabs: {
    flexDirection: 'row', gap: 28, marginBottom: 18,
    borderBottomWidth: 1, borderBottomColor: '#282828',
  },
  topTab: { paddingBottom: 10 },
  topTabActive: { borderBottomWidth: 2, borderBottomColor: '#fff' },
  topTabText: {
    color: '#b3b3b3', fontSize: 15, fontWeight: '700', letterSpacing: 0.5,
  },
  topTabTextActive: { color: '#fff' },
  chipsRow: {
    flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 18,
  },
  chipsContent: { flexDirection: 'row', gap: 8, paddingRight: 8 },
  chip: {
    backgroundColor: '#2a2a2a', borderRadius: 8,
    paddingHorizontal: 16, paddingVertical: 9,
  },
  chipSelected: { backgroundColor: '#fff' },
  chipText: { color: '#fff', fontSize: 14, fontWeight: '600' },
  chipTextSelected: { color: '#000' },
  sortButton: {
    backgroundColor: '#2a2a2a', borderRadius: 999,
    paddingHorizontal: 16, paddingVertical: 9,
  },
  sortText: { color: '#fff', fontSize: 14, fontWeight: '600' },
  actionsRow: {
    flexDirection: 'row', flexWrap: 'wrap', gap: 18, marginBottom: 16,
  },
  addButton: { color: '#1DB954', fontSize: 16, fontWeight: '600' },
  createInputContainer: {
    flexDirection: 'row', alignItems: 'stretch', marginBottom: 15, gap: 10,
  },
  createInput: {
    flex: 1, backgroundColor: '#282828', borderRadius: 8,
    padding: 12, color: '#fff', fontSize: 16,
  },
  createButton: {
    backgroundColor: '#1DB954', borderRadius: 8,
    paddingHorizontal: 20, justifyContent: 'center',
  },
  createButtonText: { color: '#fff', fontWeight: '600', fontSize: 16 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 14 },
  cardSlot: { marginBottom: 8 },
  card: { width: '100%' },
  cardArtwork: {
    width: '100%', aspectRatio: 1, borderRadius: 8, overflow: 'hidden',
    backgroundColor: '#282828', marginBottom: 10,
  },
  cardArtworkRound: { borderRadius: 999 },
  cardImage: { width: '100%', height: '100%' },
  cardTitle: { color: '#fff', fontSize: 15, fontWeight: '600', marginBottom: 2 },
  cardSubtitle: { color: '#b3b3b3', fontSize: 13 },
  songRow: {
    flexDirection: 'row', alignItems: 'center', paddingVertical: 8,
    borderBottomWidth: 1, borderBottomColor: '#282828',
  },
  songArtwork: {
    width: 52, height: 52, borderRadius: 6, overflow: 'hidden',
    marginRight: 12, backgroundColor: '#282828',
  },
  songInfo: { flex: 1 },
  songTitle: { color: '#fff', fontSize: 16, marginBottom: 2 },
  songArtist: { color: '#727272', fontSize: 14 },
  emptyText: { color: '#727272', fontSize: 14, fontStyle: 'italic' },
});
