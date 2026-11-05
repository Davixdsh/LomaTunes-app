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

import { searchTracks } from '../services/searchService';
import { onIdentified, sameTrack } from '../services/artistService';
import {
  logEvent,
  startOperation,
  monotonicNowMs,
  elapsedSince,
} from '../services/diagnosticsService';
import Focusable from '../components/Focusable';
import TrackArtwork from '../components/TrackArtwork';

export default function SearchScreen({ navigation }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [searched, setSearched] = useState(false);
  const { width } = useWindowDimensions();
  const isTVLayout = width >= 800;
  const listRef = useRef(null);
  const listOffsetRef = useRef(0);
  // Debounce timer - usar ref para evitar memory leak
  const searchTimeoutRef = useRef(null);
  const searchInputRef = useRef(null);
  const searchRequestRef = useRef(0);
  const mountedRef = useRef(true);
  // Último resultado efetivamente recebido + consulta correspondente. Usado
  // para reaplicar a lista quando a tela volta ao foco (a resposta pode ter
  // chegado com a tela congelada em segundo plano).
  const latestResultRef = useRef(null);
  const queryRef = useRef('');

  /**
   * Realiza uma busca sem permitir que uma resposta antiga sobrescreva a nova.
   */
  const handleSearch = useCallback(async (searchQuery) => {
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

    const startedAt = monotonicNowMs();
    const operation = startOperation('UI', `Busca: "${trimmedQuery}"`);
    setLoading(true);
    setError('');
    // Não fecha o teclado (o debounce pode disparar durante a digitação) e
    // NÃO apaga os resultados anteriores: a lista é substituída assim que a
    // resposta chega, sem piscar vazia no meio da busca.

    try {
      const result = await searchTracks(trimmedQuery, { maxResults: 20 });
      if (!mountedRef.current || requestId !== searchRequestRef.current) return;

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
        const tracks = result.tracks || [];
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
        logEvent('UI', `Resultados exibidos: ${tracks.length}`, {
          level: 'success',
          durationMs: elapsedSince(startedAt),
          detail: {
            fonte: result.source || 'local',
            fromCache: result.fromCache === true,
          },
        });
        operation.success(`${tracks.length} resultado(s)`, {
          fonte: result.source || 'local',
        });
      }
    } catch (err) {
      if (!mountedRef.current || requestId !== searchRequestRef.current) return;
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

  // Reaplica o último resultado recebido sempre que a tela recupera o foco.
  // Corrige o caso clássico de "os resultados só aparecem ao sair e voltar":
  // a atualização de estado chegou enquanto a tela estava congelada/fora de
  // foco. Não remonta a tela, não refaz a busca e não sobrescreve uma busca
  // mais nova (requestId diferente).
  useFocusEffect(
    useCallback(() => {
      const latest = latestResultRef.current;
      if (!latest || latest.query !== queryRef.current) return;
      if (latest.requestId !== searchRequestRef.current) return;
      setResults(latest.tracks);
      setError(latest.error);
      setSearched(latest.searched);
      setLoading(false);
    }, [])
  );

  /**
   * Handler de mudança no campo de busca com debounce
   */
  const handleQueryChange = (text) => {
    setQuery(text);
    queryRef.current = text.trim();

    // Debounce de 500ms
    if (searchTimeoutRef.current) {
      clearTimeout(searchTimeoutRef.current);
    }

    searchTimeoutRef.current = setTimeout(() => {
      handleSearch(text);
    }, 450);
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
          {item.duration && (
            <Text style={styles.trackDuration}>{item.duration}</Text>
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
        <Text style={styles.emptySubtext}>Digite o nome de uma música ou artista</Text>
      </View>
    );
  };

  // Cleanup do timeout
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      searchRequestRef.current += 1;
      if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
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
                Keyboard.dismiss();
                handleSearch(query);
              }}
              autoCorrect={false}
              returnKeyType="search"
              />
            </View>
          </Focusable>
          {query.length > 0 && (
            <Focusable
              id="search-clear"
              group="search"
              order={0}
              onPress={() => {
                if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
                searchRequestRef.current += 1;
                setQuery('');
                setResults([]);
                setError('');
                setSearched(false);
                setLoading(false);
              }}
            >
              <TouchableOpacity
                style={styles.clearButton}
                focusable={false}
                onPress={() => {
                  if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
                  searchRequestRef.current += 1;
                  setQuery('');
                  setResults([]);
                  setError('');
                  setSearched(false);
                  setLoading(false);
                }}
              >
                <Text style={styles.clearButtonText}>✕</Text>
              </TouchableOpacity>
            </Focusable>
          )}
        </View>
      </View>

      {/* Lista de resultados */}
      <FlatList
        ref={listRef}
        data={results}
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
