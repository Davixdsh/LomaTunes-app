/**
 * Search.js - LomaTunes Search Screen
 * 
 * Features:
 * - Search field with debounce
 * - Results shown in a list
 * - Playback when tapping a result
 * - Add to playlist
 * - Loading indicator
 * - Error messages
 * - Focus navigation support (Bluetooth remote control)
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  TextInput,
  FlatList,
  TouchableOpacity,
  ActivityIndicator,
  Keyboard,
  useWindowDimensions,
} from 'react-native';
import styles from './Search.styles';

import { useFocusEffect } from '@react-navigation/native';

import { searchTracks } from '../services/searchService';
import { youtubeArtist } from '../native/YtDlpBridge';
import { normalizeName } from '../services/artistService';
import { recordRecommendationSignal } from '../services/recommendationProfileService';
import { prefetchLyricsForTrack } from '../services/lyricsService';
import { initialMediaTypeForTrack } from '../utils/playbackMode';
import {
  logEvent,
  startOperation,
} from '../services/diagnosticsService';
import Focusable from '../components/Focusable';
import FocusManager from '../native/FocusManager';
import TrackArtwork from '../components/TrackArtwork';

// Short debounce: internal-API search answers fast, typing should feel live.
const SEARCH_DEBOUNCE_MS = 350;

export default function SearchScreen({ navigation, route }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  // Official artist matching the query, shown as the first option
  // in Músicas search (Davi 2026-12-26); opens the artist page.
  const [artistResult, setArtistResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [searched, setSearched] = useState(false);
  // 'music' = YouTube Music catalog (songs only); 'video' = regular YouTube clips.
  const [searchMode, setSearchMode] = useState('music');
  // Which source actually answered the music search: the account
  // ranking, plain anonymous, or the labelled anonymous fallback
  // after a failed/expired web session. Never masked.
  const [searchSource, setSearchSource] = useState('');
  const { width } = useWindowDimensions();
  const isTVLayout = width >= 800;
  const listRef = useRef(null);
  const listOffsetRef = useRef(0);
  // Debounce timer - use a ref to avoid a memory leak
  const searchTimeoutRef = useRef(null);
  const searchInputRef = useRef(null);
  const searchRequestRef = useRef(0);
  const mountedRef = useRef(true);
  // Last result actually received + matching query. Used
  // to reapply the list when the screen regains focus (the response may have
  // arrived while the screen was frozen in the background).
  const latestResultRef = useRef(null);
  const queryRef = useRef('');
  const searchModeRef = useRef('music');
  const focusedRef = useRef(false);
  const pendingPresentationRef = useRef(null);

  /**
   * Run a search without letting an old response overwrite the new one.
   */
  const handleSearch = useCallback(async (searchQuery, options = {}) => {
    const requestId = ++searchRequestRef.current;
    const trimmedQuery = searchQuery?.trim() || '';
    const mode = options.mode === 'video' || options.mode === 'music' ? options.mode : searchModeRef.current;
    queryRef.current = trimmedQuery;

    if (!trimmedQuery) {
      latestResultRef.current = null;
      setResults([]);
      setArtistResult(null);
      setError('');
      setSearched(false);
      setLoading(false);
      return;
    }

    const operation = startOperation(options.refresh ? 'REFRESH' : 'UI', `Busca: "${trimmedQuery}"`);
    setArtistResult(null);
    setLoading(true);
    setError('');
    // Do not close the keyboard (debounce may fire while typing) and
    // do NOT clear the previous results: the list is replaced as soon as the
    // response arrives, without flashing empty mid-search.

    try {
      // Clips come from regular YouTube through the local bridge,
      // unchanged. Músicas is the one user-facing search that opts
      // in to the web session (personalized): same YouTube Music
      // Songs/ATV catalog, ranked by the account when connected.
      const artistPromise = mode === 'music'
        ? youtubeArtist(trimmedQuery, '', { summary: true })
          .catch(() => null)
        : Promise.resolve(null);
      const result = await searchTracks(trimmedQuery, {
        maxResults: 20, useCache: !options.refresh, refresh: options.refresh, operationId: operation.id,
        ...(mode === 'video' ? { type: 'video', forceLocal: true } : { personalized: true }),
      });
      if (!mountedRef.current || requestId !== searchRequestRef.current) {
        operation.warn('Resposta descartada', { reason: mountedRef.current ? 'superseded' : 'unmounted', requestId });
        return;
      }

      if (!result.success || result.error) {
        const message = result.error || 'Não foi possível concluir a busca.';
        latestResultRef.current = {
          query: trimmedQuery,
          mode,
          tracks: [],
          error: message,
          searched: true,
          requestId,
          source: '',
        };
        setSearchSource('');
        setError(message);
        setResults([]);
        setSearched(true);
        operation.fail(message);
      } else {
        const tracks = (result.tracks || []).map(track => ({ ...track }));
        if (tracks.length && trimmedQuery.length >= 3) recordRecommendationSignal({ type: 'search', query: trimmedQuery });
        // Keep the applicable result: if the screen is frozen when the
        // response arrives (react-native-screens), it is reapplied when focus
        // returns — without leaving and re-entering the tab.
        latestResultRef.current = {
          query: trimmedQuery,
          mode,
          tracks,
          error: '',
          searched: true,
          requestId,
          source: result.source || '',
        };
        setSearchSource(result.source || '');
        setResults(tracks);
        artistPromise.then((artistData) => {
          if (!mountedRef.current
            || requestId !== searchRequestRef.current) return;
          const found = artistData?.artist;
          const wanted = normalizeName(trimmedQuery);
          const foundName = normalizeName(found?.name || '');
          const matches = foundName === wanted
            || (wanted.length >= 3
              && foundName.startsWith(`${wanted} `));
          setArtistResult(found?.browseId && matches ? found : null);
          if (latestResultRef.current?.requestId === requestId) {
            latestResultRef.current.artist = matches ? found : null;
          }
        });
        setSearched(true);
        pendingPresentationRef.current = { operation, requestId, count: tracks.length };
        operation.info('Estado da lista atualizado', { count: tracks.length, focused: focusedRef.current, fromCache: result.fromCache });
      }
    } catch (err) {
      if (!mountedRef.current || requestId !== searchRequestRef.current) {
        operation.warn('Resposta descartada', { reason: mountedRef.current ? 'superseded' : 'unmounted', requestId });
        return;
      }
      console.error('[SearchScreen] Erro na busca:', err);
      const message = err.message || 'Falha ao realizar busca.';
      latestResultRef.current = {
        query: trimmedQuery,
        mode,
        tracks: [],
        error: message,
        searched: true,
        requestId,
      };
      setError(message);
      setResults([]);
      setSearched(true);
      operation.fail(message);
    } finally {
      if (mountedRef.current && requestId === searchRequestRef.current) {
        setLoading(false);
      }
    }
  }, []);

  const suggestedQuery = route?.params?.query;
  useEffect(() => {
    if (!suggestedQuery) return;
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    // A suggested query (e.g. an artist from Home) searches songs.
    searchModeRef.current = 'music';
    setSearchMode('music');
    setQuery(suggestedQuery);
    handleSearch(suggestedQuery);
    navigation.setParams?.({ query: undefined });
  }, [suggestedQuery, handleSearch, navigation]);

  // Reapply the last received result whenever the screen regains focus.
  // Fixes the classic "results only appear after leaving and coming back":
  // the state update arrived while the screen was frozen/out of
  // focus. Does not remount the screen, redo the search, or overwrite a newer
  // search (different requestId).
  useFocusEffect(
    useCallback(() => {
      focusedRef.current = true;
      logEvent('UI', 'Busca em foco');
      const latest = latestResultRef.current;
      const cleanup = () => { focusedRef.current = false; logEvent('UI', 'Busca fora de foco'); };
      if (!latest || latest.query !== queryRef.current || latest.mode !== searchModeRef.current) return cleanup;
      if (latest.requestId !== searchRequestRef.current) return cleanup;
      setResults(latest.tracks);
      setArtistResult(latest.artist || null);
      setSearchSource(latest.source || '');
      setError(latest.error);
      setSearched(latest.searched);
      setLoading(false);
      return cleanup;
    }, [])
  );

  /**
   * Search field change handler with debounce
   */
  const handleQueryChange = (text) => {
    searchRequestRef.current += 1;
    pendingPresentationRef.current = null;
    setQuery(text);
    queryRef.current = text.trim();

    if (searchTimeoutRef.current) {
      clearTimeout(searchTimeoutRef.current);
      searchTimeoutRef.current = null;
    }

    if (!queryRef.current) {
      handleSearch('');
      return;
    }

    searchTimeoutRef.current = setTimeout(() => {
      searchTimeoutRef.current = null;
      handleSearch(text);
    }, SEARCH_DEBOUNCE_MS);
  };

  const clearSearch = () => {
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    searchRequestRef.current += 1;
    pendingPresentationRef.current = null;
    queryRef.current = '';
    latestResultRef.current = null;
    setQuery('');
    setResults([]);
    setArtistResult(null);
    setSearchSource('');
    setError('');
    setSearched(false);
    setLoading(false);
  };

  const handleModeChange = (mode) => {
    if (mode === searchModeRef.current) return;
    searchModeRef.current = mode;
    setSearchMode(mode);
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    // Results of the other mode must never be shown (or opened) under this
    // tab: clear them, then re-run the current query in the new mode.
    latestResultRef.current = null;
    setResults([]);
    setArtistResult(null);
    setSearchSource('');
    setError('');
    setSearched(false);
    if (queryRef.current) handleSearch(queryRef.current, { mode });
    else { searchRequestRef.current += 1; setLoading(false); }
  };

  /**
   * Play a song (or, in clip mode, open the picked clip in video mode)
   */
  const handlePlayTrack = (track) => {
    // Lyrics + hi-res cover start at the click, in parallel with the
    // Player finding/extracting the audio or clip version.
    prefetchLyricsForTrack(track).catch(() => {});
    // Navigate to the Player that manages audio (avoids duplication with mediaService).
    // A picked clip opens straight in video mode, playing that exact video.
    navigation.navigate('Player', {
      track,
      initialMediaType: searchModeRef.current === 'video'
        ? 'video' : initialMediaTypeForTrack(track),
      queue: null, initialIndex: 0, reattachTrackUri: null,
    });
  };

  /**
   * Render a list item
   */
  const renderArtistHeader = () => {
    if (!artistResult || searchMode !== 'music') return null;
    const open = () => navigation.navigate('Artist', {
      artist: {
        name: artistResult.name, browseId: artistResult.browseId,
        artworkUrl: artistResult.avatar || artistResult.thumbnail || null,
        artworkIsArtist: true,
      },
    });
    return (
      <Focusable id="search-artist-result" group="search" order={0.5}
        scrollRef={listRef} scrollOffsetRef={listOffsetRef} onPress={open}>
        <TouchableOpacity style={styles.trackItem} onPress={open}
          focusable={false} activeOpacity={0.7}>
          <View style={styles.artistImageWrap}>
            <TrackArtwork
              uri={artistResult.avatar || artistResult.thumbnail}
              style={styles.artistImage} placeholderText="♪" />
          </View>
          <View style={styles.trackInfo}>
            <Text style={styles.trackTitle} numberOfLines={1}>
              {artistResult.name}
            </Text>
            <Text style={styles.trackArtist} numberOfLines={1}>
              {artistResult.subtitle || 'Artista'}
            </Text>
          </View>
          <Text style={styles.artistChevron}>›</Text>
        </TouchableOpacity>
      </Focusable>
    );
  };

  const renderTrackItem = ({ item, index }) => (
    <Focusable
      id={`search-result-${index}`}
      group="search"
      order={index + 1}
      scrollRef={listRef}
      scrollOffsetRef={listOffsetRef}
      onPress={() => handlePlayTrack(item)}
    >
      <TouchableOpacity
        style={styles.trackItem}
        onPress={() => handlePlayTrack(item)}
        focusable={false}
        activeOpacity={0.7}
      >
        <TrackArtwork
          uri={item.artworkUrl}
          videoId={item.id || item.videoId}
          style={searchMode === 'video' ? styles.clipImage : styles.trackImage}
          placeholderText="🎵"
        />

        <View style={styles.trackInfo}>
          <Text style={styles.trackTitle} numberOfLines={searchMode === 'video' ? 2 : 1}>
            {item.title}
          </Text>
          <Text style={styles.trackArtist} numberOfLines={1}>
            {searchMode === 'video' ? (item.channel || item.artist) : item.artist}
          </Text>
          {searchMode === 'video'
            ? (item.duration && item.duration !== '00:00' && (
              <Text style={styles.trackDuration} numberOfLines={1}>{item.duration}</Text>
            ))
            : ((item.album || (item.duration && item.duration !== '00:00')) && (
              <Text style={styles.trackDuration} numberOfLines={1}>
                {[item.album, item.duration !== '00:00' ? item.duration : null].filter(Boolean).join(' · ')}
              </Text>
            ))}
        </View>

        <View style={styles.playButton}>
          <Text style={styles.playButtonText}>▶</Text>
        </View>
      </TouchableOpacity>
    </Focusable>
  );

  /**
   * Render the empty state
   */
  const renderEmptyState = () => {
    if (loading) {
      return (
        <View style={styles.emptyContainer}>
          <ActivityIndicator size="large" color="#1DB954" />
          <Text style={styles.emptyText}>Buscando...</Text>
        </View>
      );
    }

    if (error) {
      return (
        <View style={styles.emptyContainer}>
          <Text style={styles.errorEmoji}>⚠️</Text>
          <Text style={styles.errorText}>{error}</Text>
          <Focusable id="search-retry" group="search" order={0} onPress={() => handleSearch(query)}>
            <TouchableOpacity
              style={styles.retryButton}
              focusable={false}
              onPress={() => handleSearch(query)}
            >
              <Text style={styles.retryButtonText}>Tentar novamente</Text>
            </TouchableOpacity>
          </Focusable>
        </View>
      );
    }

    if (searched && results.length === 0) {
      return (
        <View style={styles.emptyContainer}>
          <Text style={styles.emptyEmoji}>🔍</Text>
          <Text style={styles.emptyText}>Nenhum resultado encontrado</Text>
          <Text style={styles.emptySubtext}>Tente buscar com outros termos</Text>
        </View>
      );
    }

    return (
      <View style={styles.emptyContainer}>
        <Text style={styles.emptyEmoji}>🎵</Text>
        <Text style={styles.emptyText}>{searchMode === 'video' ? 'Busque por clipes' : 'Busque por músicas'}</Text>
        <Text style={styles.emptySubtext}>{searchMode === 'video' ? 'Digite o nome da faixa e escolha o videoclipe que quer assistir.' : 'Digite o nome da faixa e escolha a versão que quer ouvir.'}</Text>
      </View>
    );
  };

  // Timeout cleanup
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      searchRequestRef.current += 1;
      if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    };
  }, []);

  const onViewableItemsChanged = useRef(({ viewableItems }) => {
    const pending = pendingPresentationRef.current;
    if (!pending || pending.requestId !== searchRequestRef.current || !focusedRef.current || !viewableItems.length) return;
    pending.operation.success('Resultados visíveis na lista', { count: pending.count, visible: viewableItems.length });
    pendingPresentationRef.current = null;
  }).current;

  useEffect(() => {
    const pending = pendingPresentationRef.current;
    if (pending && pending.requestId === searchRequestRef.current && !loading && results.length === 0) {
      pending.operation.success('Lista vazia apresentada', { count: 0, focused: focusedRef.current });
      pendingPresentationRef.current = null;
    }
  }, [results, loading]);

  return (
    <View style={styles.container}>
      {/* Header */}
      <View style={[styles.header, isTVLayout && styles.headerTV]}>
        <Text style={[styles.headerTitle, isTVLayout && styles.headerTitleTV]}>Pesquisar</Text>
      </View>

      {/* Search field */}
      <View style={[styles.searchContainer, isTVLayout && styles.searchContainerTV]}>
        <View style={[styles.searchInputContainer, isTVLayout && styles.searchInputContainerTV]}>
          <Focusable id="search-input" group="search" order={-1} style={styles.searchFocusable} onPress={() => searchInputRef.current?.focus()}>
            <View style={[styles.searchField, isTVLayout && styles.searchFieldTV]}>
              <Text style={styles.searchIcon}>🔍</Text>
              <TextInput
                ref={searchInputRef}
                style={styles.searchInput}
              placeholder={searchMode === 'video' ? 'Buscar clipes...' : 'Buscar músicas...'}
              placeholderTextColor="#727272"
              value={query}
              onChangeText={handleQueryChange}
              onSubmitEditing={() => {
                if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
                Keyboard.dismiss();
                handleSearch(query);
              }}
              autoCorrect={false}
              returnKeyType="search"
              />
            </View>
          </Focusable>
          <View style={styles.searchClearOverlay}>
          {query.trim().length > 0 && (
            <Focusable id="search-refresh" group="search" order={-0.5} onPress={() => handleSearch(query, { refresh: true })}>
              <TouchableOpacity accessibilityLabel="Atualizar busca" focusable={false} onPress={() => handleSearch(query, { refresh: true })} style={styles.clearButton}>
                <Text style={styles.clearButtonText}>↻</Text>
              </TouchableOpacity>
            </Focusable>
          )}
          {query.length > 0 && (
            <Focusable
              id="search-clear"
              group="search"
              order={0}
              onPress={clearSearch}
            >
              <TouchableOpacity
                style={styles.clearButton}
                focusable={false}
                onPress={clearSearch}
              >
                <Text style={styles.clearButtonText}>✕</Text>
              </TouchableOpacity>
            </Focusable>
          )}
          </View>
        </View>
      </View>

      {/* Mode toggle: songs (music catalog) or clips (regular YouTube) */}
      <View style={[styles.modeContainer, isTVLayout && styles.modeContainerTV]}>
        {[{ mode: 'music', label: 'Músicas' }, { mode: 'video', label: 'Clipes' }].map(({ mode, label }, index) => (
          <Focusable
            key={`search-mode-${mode}`}
            id={`search-mode-${mode}`}
            group="search"
            order={-0.4 + index * 0.05}
            onPress={() => handleModeChange(mode)}
          >
            <TouchableOpacity
              style={[styles.modeButton, searchMode === mode && styles.modeButtonActive]}
              focusable={false}
              activeOpacity={0.75}
              accessibilityLabel={label}
              onPress={() => handleModeChange(mode)}
            >
              <Text style={[styles.modeButtonText, searchMode === mode && styles.modeButtonTextActive]}>{label}</Text>
            </TouchableOpacity>
          </Focusable>
        ))}
      </View>

      {searchMode === 'music' && searchSource === 'youtube-music-account' && (
        <Text style={styles.searchSourceText}>Resultados da sua conta do YouTube Music</Text>
      )}
      {searchMode === 'music' && searchSource === 'youtube-music-anonymous-fallback' && (
        <Text style={styles.searchSourceText}>Sessão web indisponível ou expirada — mostrando resultados sem a sua conta</Text>
      )}

      {/* Results list */}
      <FlatList
        ref={listRef}
        data={results}
        refreshing={loading}
        onRefresh={() => handleSearch(query, { refresh: true })}
        onViewableItemsChanged={onViewableItemsChanged}
        renderItem={renderTrackItem}
        keyExtractor={(item, index) => `${item.id || item.uri || 'track'}-${index}`}
        onScroll={(event) => FocusManager.trackScroll(listRef, listOffsetRef, event)}
        scrollEventThrottle={16}
        nestedScrollEnabled
        removeClippedSubviews={false}
        initialNumToRender={30}
        maxToRenderPerBatch={30}
        windowSize={21}
        ListHeaderComponent={renderArtistHeader()}
        ListEmptyComponent={renderEmptyState}
        contentContainerStyle={
          results.length === 0 ? styles.emptyList : styles.listContent
        }
        showsVerticalScrollIndicator
        persistentScrollbar
        scrollEnabled
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="none"
      />
    </View>
  );
}
