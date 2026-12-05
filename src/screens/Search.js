/**
 * Search.js - Tela de Busca do LomaTunes
 * 
 * Funcionalidades:
 * - Campo de busca com debounce
 * - Exibição de resultados em lista
 * - Reprodução ao tocar em um resultado
 * - Adicionar à playlist
 * - Indicador de carregamento
 * - Mensagens de erro
 * - Suporte a navegação por foco (controle remoto Bluetooth)
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  TextInput,
  FlatList,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  Keyboard,
  useWindowDimensions,
} from 'react-native';

import { useFocusEffect } from '@react-navigation/native';

import { searchTracks, getSearchSuggestions } from '../services/searchService';
import { onIdentified, sameTrack } from '../services/artistService';
import {
  logEvent,
  startOperation,
} from '../services/diagnosticsService';
import Focusable from '../components/Focusable';
import TrackArtwork from '../components/TrackArtwork';

const SEARCH_DEBOUNCE_MS = 600;
const SUGGESTION_DEBOUNCE_MS = 180;

export default function SearchScreen({ navigation, route }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [suggestions, setSuggestions] = useState([]);
  const [suggestionsVisible, setSuggestionsVisible] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [searched, setSearched] = useState(false);
  const { width } = useWindowDimensions();
  const isTVLayout = width >= 800;
  const listRef = useRef(null);
  const listOffsetRef = useRef(0);
  // Debounce timer - usar ref para evitar memory leak
  const searchTimeoutRef = useRef(null);
  const suggestionTimeoutRef = useRef(null);
  const suggestionRequestRef = useRef(0);
  const searchInputRef = useRef(null);
  const searchRequestRef = useRef(0);
  const mountedRef = useRef(true);
  // Último resultado efetivamente recebido + consulta correspondente. Usado
  // para reaplicar a lista quando a tela volta ao foco (a resposta pode ter
  // chegado com a tela congelada em segundo plano).
  const latestResultRef = useRef(null);
  const queryRef = useRef('');
  const focusedRef = useRef(false);
  const pendingPresentationRef = useRef(null);

  /**
   * Realiza uma busca sem permitir que uma resposta antiga sobrescreva a nova.
   */
  const handleSearch = useCallback(async (searchQuery, options = {}) => {
    const requestId = ++searchRequestRef.current;
    const trimmedQuery = searchQuery?.trim() || '';
    queryRef.current = trimmedQuery;

    if (!trimmedQuery) {
      latestResultRef.current = null;
      setResults([]);
      setError('');
      setSearched(false);
      setLoading(false);
      return;
    }

    const operation = startOperation(options.refresh ? 'REFRESH' : 'UI', `Busca: "${trimmedQuery}"`);
    setLoading(true);
    setError('');
    // Não fecha o teclado (o debounce pode disparar durante a digitação) e
    // NÃO apaga os resultados anteriores: a lista é substituída assim que a
    // resposta chega, sem piscar vazia no meio da busca.

    try {
      const result = await searchTracks(trimmedQuery, { maxResults: 20, useCache: !options.refresh, refresh: options.refresh, operationId: operation.id });
      if (!mountedRef.current || requestId !== searchRequestRef.current) {
        operation.warn('Resposta descartada', { reason: mountedRef.current ? 'superseded' : 'unmounted', requestId });
        return;
      }

      if (!result.success || result.error) {
        const message = result.error || 'Não foi possível concluir a busca.';
        latestResultRef.current = {
          query: trimmedQuery,
          tracks: [],
          error: message,
          searched: true,
          requestId,
        };
        setError(message);
        setResults([]);
        setSearched(true);
        operation.fail(message);
      } else {
        const tracks = (result.tracks || []).map(track => ({ ...track }));
        // Guarda o resultado aplicável: se a tela estiver congelada quando a
        // resposta chega (react-native-screens), ele é reaplicado ao voltar o
        // foco — sem precisar sair e entrar na aba.
        latestResultRef.current = {
          query: trimmedQuery,
          tracks,
          error: '',
          searched: true,
          requestId,
        };
        setResults(tracks);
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
    if (suggestionTimeoutRef.current) clearTimeout(suggestionTimeoutRef.current);
    suggestionRequestRef.current += 1;
    setSuggestions([]);
    setSuggestionsVisible(false);
    setQuery(suggestedQuery);
    handleSearch(suggestedQuery);
    navigation.setParams?.({ query: undefined });
  }, [suggestedQuery, handleSearch, navigation]);

  // Reaplica o último resultado recebido sempre que a tela recupera o foco.
  // Corrige o caso clássico de "os resultados só aparecem ao sair e voltar":
  // a atualização de estado chegou enquanto a tela estava congelada/fora de
  // foco. Não remonta a tela, não refaz a busca e não sobrescreve uma busca
  // mais nova (requestId diferente).
  useFocusEffect(
    useCallback(() => {
      focusedRef.current = true;
      logEvent('UI', 'Busca em foco');
      const latest = latestResultRef.current;
      const cleanup = () => { focusedRef.current = false; logEvent('UI', 'Busca fora de foco'); };
      if (!latest || latest.query !== queryRef.current) return cleanup;
      if (latest.requestId !== searchRequestRef.current) return cleanup;
      setResults(latest.tracks);
      setError(latest.error);
      setSearched(latest.searched);
      setLoading(false);
      return cleanup;
    }, [])
  );

  /**
   * Handler de mudança no campo de busca com debounce
   */
  const handleQueryChange = (text) => {
    searchRequestRef.current += 1;
    pendingPresentationRef.current = null;
    setQuery(text);
    queryRef.current = text.trim();
    setSuggestionsVisible(true);
    setSuggestions([]);

    if (searchTimeoutRef.current) {
      clearTimeout(searchTimeoutRef.current);
      searchTimeoutRef.current = null;
    }
    if (suggestionTimeoutRef.current) {
      clearTimeout(suggestionTimeoutRef.current);
      suggestionTimeoutRef.current = null;
    }
    const suggestionRequestId = ++suggestionRequestRef.current;

    if (!queryRef.current) {
      setSuggestionsVisible(false);
      handleSearch('');
      return;
    }

    if (queryRef.current.length >= 2) {
      suggestionTimeoutRef.current = setTimeout(async () => {
        suggestionTimeoutRef.current = null;
        try {
          const nextSuggestions = await getSearchSuggestions(queryRef.current);
          if (
            mountedRef.current &&
            suggestionRequestId === suggestionRequestRef.current &&
            queryRef.current === text.trim()
          ) {
            setSuggestions(nextSuggestions.slice(0, 6));
          }
        } catch (_) {
          // Sugestões são complementares: falhas não interrompem a busca normal.
        }
      }, SUGGESTION_DEBOUNCE_MS);
    }

    searchTimeoutRef.current = setTimeout(() => {
      searchTimeoutRef.current = null;
      handleSearch(text);
    }, SEARCH_DEBOUNCE_MS);
  };

  const handleSuggestionSelect = (suggestion) => {
    if (!suggestion) return;
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    if (suggestionTimeoutRef.current) clearTimeout(suggestionTimeoutRef.current);
    suggestionRequestRef.current += 1;
    setSuggestions([]);
    setSuggestionsVisible(false);
    setQuery(suggestion);
    queryRef.current = suggestion.trim();
    Keyboard.dismiss();
    handleSearch(suggestion);
  };

  const clearSearch = () => {
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    if (suggestionTimeoutRef.current) clearTimeout(suggestionTimeoutRef.current);
    suggestionRequestRef.current += 1;
    searchRequestRef.current += 1;
    pendingPresentationRef.current = null;
    queryRef.current = '';
    latestResultRef.current = null;
    setQuery('');
    setSuggestions([]);
    setSuggestionsVisible(false);
    setResults([]);
    setError('');
    setSearched(false);
    setLoading(false);
  };

  /**
   * Reproduz uma música
   */
  const handlePlayTrack = (track) => {
    // Navegar para Player que gerencia o áudio (evita duplicação com mediaService)
    navigation.navigate('Player', { track });
  };

  /**
   * Renderiza um item da lista
   */
  const renderTrackItem = ({ item, index }) => (
    <Focusable
      id={`search-result-${index}`}
      group="search"
      order={index}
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
          style={styles.trackImage}
          placeholderText="🎵"
        />
        
        <View style={styles.trackInfo}>
          <Text style={styles.trackTitle} numberOfLines={1}>
            {item.title}
          </Text>
          <Text style={styles.trackArtist} numberOfLines={1}>
            {item.artist}
          </Text>
          {(item.album || (item.duration && item.duration !== '00:00')) && (
            <Text style={styles.trackDuration} numberOfLines={1}>
              {[item.album, item.duration !== '00:00' ? item.duration : null].filter(Boolean).join(' · ')}
            </Text>
          )}
        </View>

        <View style={styles.playButton}>
          <Text style={styles.playButtonText}>▶</Text>
        </View>
      </TouchableOpacity>
    </Focusable>
  );

  /**
   * Renderiza o estado vazio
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
        <Text style={styles.emptyText}>Busque por músicas</Text>
        <Text style={styles.emptySubtext}>Digite o nome da faixa e escolha a versão que quer ouvir.</Text>
      </View>
    );
  };

  // Cleanup do timeout
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      searchRequestRef.current += 1;
      suggestionRequestRef.current += 1;
      if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
      if (suggestionTimeoutRef.current) clearTimeout(suggestionTimeoutRef.current);
    };
  }, []);

  // Artista confirmado em segundo plano (MusicBrainz) atualiza a linha do
  // resultado correspondente na lista de busca, sem nova consulta ao servidor.
  useEffect(() => {
    return onIdentified((enrichedTrack) => {
      if (!enrichedTrack?.uri) return;
      setResults((previous) => previous.map((track) =>
        sameTrack(track, enrichedTrack) ? { ...track, ...enrichedTrack } : track
      ));
    });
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

      {/* Campo de busca */}
      <View style={[styles.searchContainer, isTVLayout && styles.searchContainerTV]}>
        <View style={[styles.searchInputContainer, isTVLayout && styles.searchInputContainerTV]}>
          <Focusable id="search-input" group="search" order={-1} style={styles.searchFocusable} onPress={() => searchInputRef.current?.focus()}>
            <View style={styles.searchField}>
              <Text style={styles.searchIcon}>🔍</Text>
              <TextInput
                ref={searchInputRef}
                style={styles.searchInput}
              placeholder="Buscar músicas..."
              placeholderTextColor="#727272"
              value={query}
              onChangeText={handleQueryChange}
              onSubmitEditing={() => {
                if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
                if (suggestionTimeoutRef.current) clearTimeout(suggestionTimeoutRef.current);
                suggestionRequestRef.current += 1;
                setSuggestions([]);
                setSuggestionsVisible(false);
                Keyboard.dismiss();
                handleSearch(query);
              }}
              autoCorrect={false}
              returnKeyType="search"
              />
            </View>
          </Focusable>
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

      {suggestionsVisible && suggestions.length > 0 && (
        <View style={[styles.suggestionsContainer, isTVLayout && styles.suggestionsContainerTV]}>
          {suggestions.map((suggestion, index) => (
            <Focusable
              key={`search-suggestion-${index}-${suggestion}`}
              id={`search-suggestion-${index}`}
              group="search"
              order={index + 1}
              onPress={() => handleSuggestionSelect(suggestion)}
            >
              <TouchableOpacity
                style={styles.suggestionItem}
                focusable={false}
                activeOpacity={0.75}
                onPress={() => handleSuggestionSelect(suggestion)}
              >
                <Text style={styles.suggestionIcon}>↗</Text>
                <Text style={styles.suggestionText} numberOfLines={1}>{suggestion}</Text>
              </TouchableOpacity>
            </Focusable>
          ))}
        </View>
      )}

      {/* Lista de resultados */}
      <FlatList
        ref={listRef}
        data={results}
        refreshing={loading}
        onRefresh={() => handleSearch(query, { refresh: true })}
        onViewableItemsChanged={onViewableItemsChanged}
        renderItem={renderTrackItem}
        keyExtractor={(item, index) => `${item.id || item.uri || 'track'}-${index}`}
        onScroll={(event) => { listOffsetRef.current = event.nativeEvent.contentOffset.y; }}
        scrollEventThrottle={16}
        nestedScrollEnabled
        removeClippedSubviews={false}
        initialNumToRender={30}
        maxToRenderPerBatch={30}
        windowSize={21}
        ListEmptyComponent={renderEmptyState}
        contentContainerStyle={
          results.length === 0 ? styles.emptyList : styles.listContent
        }
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="none"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
  },
  header: {
    paddingHorizontal: 20,
    paddingBottom: 8,
    backgroundColor: '#121212',
  },
  headerTV: {
    paddingHorizontal: 34,
    paddingBottom: 14,
  },
  headerTitle: {
    fontSize: 28,
    fontWeight: 'bold',
    color: '#FFFFFF',
  },
  headerTitleTV: {
    fontSize: 36,
  },
  searchContainer: {
    paddingHorizontal: 20,
    paddingBottom: 15,
  },
  searchContainerTV: {
    paddingHorizontal: 34,
    paddingBottom: 22,
    alignItems: 'center',
  },
  searchInputContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#282828',
    borderRadius: 12,
    paddingHorizontal: 15,
    height: 50,
    width: '100%',
  },
  searchInputContainerTV: {
    maxWidth: 1200,
    height: 66,
    borderRadius: 16,
    paddingHorizontal: 22,
  },
  searchFocusable: {
    flex: 1,
  },
  suggestionsContainer: {
    marginHorizontal: 20,
    marginTop: -7,
    marginBottom: 12,
    paddingHorizontal: 12,
    paddingVertical: 4,
    backgroundColor: '#202020',
    borderRadius: 10,
    overflow: 'hidden',
  },
  suggestionsContainerTV: {
    width: '100%',
    maxWidth: 1200,
    alignSelf: 'center',
    marginHorizontal: 0,
    paddingHorizontal: 18,
  },
  suggestionItem: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 9,
    borderBottomWidth: 1,
    borderBottomColor: '#303030',
  },
  suggestionIcon: {
    width: 30,
    color: '#A7A7A7',
    fontSize: 17,
  },
  suggestionText: {
    flex: 1,
    color: '#EAEAEA',
    fontSize: 15,
  },
  searchField: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  searchIcon: {
    fontSize: 18,
    marginRight: 10,
  },
  searchInput: {
    flex: 1,
    fontSize: 16,
    color: '#FFFFFF',
  },
  clearButton: {
    padding: 5,
  },
  clearButtonText: {
    fontSize: 16,
    color: '#727272',
  },
  listContent: {
    paddingHorizontal: 20,
    paddingBottom: 20,
    width: '100%',
    maxWidth: 1400,
    alignSelf: 'center',
  },
  emptyList: {
    flex: 1,
  },
  trackItem: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#282828',
  },
  trackImage: {
    width: 56,
    height: 56,
    borderRadius: 8,
  },
  trackImagePlaceholder: {
    width: 56,
    height: 56,
    borderRadius: 8,
    backgroundColor: '#282828',
    justifyContent: 'center',
    alignItems: 'center',
  },
  trackImagePlaceholderText: {
    fontSize: 24,
  },
  trackInfo: {
    flex: 1,
    marginLeft: 12,
  },
  trackTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: '#FFFFFF',
    marginBottom: 4,
  },
  trackArtist: {
    fontSize: 14,
    color: '#B3B3B3',
  },
  trackDuration: {
    fontSize: 12,
    color: '#727272',
    marginTop: 4,
  },
  playButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#1DB954',
    justifyContent: 'center',
    alignItems: 'center',
  },
  playButtonText: {
    fontSize: 16,
    color: '#FFFFFF',
    marginLeft: 2,
  },
  emptyContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 40,
  },
  emptyEmoji: {
    fontSize: 48,
    marginBottom: 16,
  },
  emptyText: {
    fontSize: 18,
    fontWeight: '600',
    color: '#FFFFFF',
    marginBottom: 8,
    textAlign: 'center',
  },
  emptySubtext: {
    fontSize: 14,
    color: '#727272',
    textAlign: 'center',
  },
  errorEmoji: {
    fontSize: 48,
    marginBottom: 16,
  },
  errorText: {
    fontSize: 16,
    color: '#FF6B6B',
    textAlign: 'center',
    marginBottom: 16,
  },
  retryButton: {
    paddingHorizontal: 24,
    paddingVertical: 12,
    backgroundColor: '#1DB954',
    borderRadius: 24,
  },
  retryButtonText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#FFFFFF',
  },
});
