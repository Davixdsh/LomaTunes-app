/**
 * Tela de busca com pesquisa incremental compatível com teclado/D-pad.
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View, Text, TextInput, FlatList, TouchableOpacity, StyleSheet,
  ActivityIndicator, Image,
} from 'react-native';
import { searchTracks } from '../services/searchService';
import Focusable from '../components/Focusable';

export default function SearchScreen({ navigation }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [searched, setSearched] = useState(false);
  const searchTimeoutRef = useRef(null);
  const inputRef = useRef(null);
  const requestIdRef = useRef(0);

  const handleSearch = useCallback(async searchQuery => {
    const trimmed = searchQuery?.trim() || '';
    if (!trimmed) {
      setResults([]);
      setSearched(false);
      setLoading(false);
      return;
    }

    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError('');
    try {
      const result = await searchTracks(trimmed, { maxResults: 20 });
      if (requestId !== requestIdRef.current) return;
      if (result.error) {
        setError(result.error);
        setResults([]);
      } else {
        setResults(result.tracks || []);
        setSearched(true);
      }
    } catch (err) {
      if (requestId !== requestIdRef.current) return;
      console.error('Erro na busca:', err);
      setError(err.message || 'Falha ao realizar busca');
      setResults([]);
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, []);

  const handleQueryChange = text => {
    setQuery(text);
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    searchTimeoutRef.current = setTimeout(() => handleSearch(text), 500);
  };

  const handlePlayTrack = track => navigation.navigate('Player', { track });

  useEffect(() => () => {
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    requestIdRef.current += 1;
  }, []);

  const renderTrackItem = ({ item, index }) => (
    <Focusable
      id={`search-result-${index}`}
      group="search"
      order={index}
      onPress={() => handlePlayTrack(item)}
    >
      <TouchableOpacity style={styles.trackItem} onPress={() => handlePlayTrack(item)} activeOpacity={0.7}>
        {item.artworkUrl ? <Image source={{ uri: item.artworkUrl }} style={styles.trackImage} /> : (
          <View style={styles.trackImagePlaceholder}><Text style={styles.trackImagePlaceholderText}>🎵</Text></View>
        )}
        <View style={styles.trackInfo}>
          <Text style={styles.trackTitle} numberOfLines={1}>{item.title}</Text>
          <Text style={styles.trackArtist} numberOfLines={1}>{item.artist}</Text>
          {item.duration ? <Text style={styles.trackDuration}>{item.duration}</Text> : null}
        </View>
        <View style={styles.playButton}><Text style={styles.playButtonText}>▶</Text></View>
      </TouchableOpacity>
    </Focusable>
  );

  const renderEmptyState = () => {
    if (loading) return <View style={styles.emptyContainer}><ActivityIndicator size="large" color="#1DB954" /><Text style={styles.emptyText}>Buscando...</Text></View>;
    if (error) return (
      <View style={styles.emptyContainer}>
        <Text style={styles.errorEmoji}>⚠️</Text><Text style={styles.errorText}>{error}</Text>
        <Focusable id="search-retry" group="search" order={0} onPress={() => handleSearch(query)}>
          <TouchableOpacity style={styles.retryButton} onPress={() => handleSearch(query)}><Text style={styles.retryButtonText}>Tentar novamente</Text></TouchableOpacity>
        </Focusable>
      </View>
    );
    if (searched && results.length === 0) return <View style={styles.emptyContainer}><Text style={styles.emptyEmoji}>🔍</Text><Text style={styles.emptyText}>Nenhum resultado encontrado</Text><Text style={styles.emptySubtext}>Tente buscar com outros termos</Text></View>;
    return <View style={styles.emptyContainer}><Text style={styles.emptyEmoji}>🎵</Text><Text style={styles.emptyText}>Busque por músicas</Text><Text style={styles.emptySubtext}>Digite o nome de uma música ou artista</Text></View>;
  };

  return (
    <View style={styles.container}>
      <View style={styles.header}><Text style={styles.headerTitle}>Buscar</Text></View>
      <View style={styles.searchContainer}>
        <Focusable id="search-input" group="search" order={-1} onPress={() => inputRef.current?.focus()}>
          <View style={styles.searchInputContainer}>
            <Text style={styles.searchIcon}>🔍</Text>
            <TextInput
              ref={inputRef}
              style={styles.searchInput}
              placeholder="Buscar músicas..."
              placeholderTextColor="#727272"
              value={query}
              onChangeText={handleQueryChange}
              autoCorrect={false}
              autoCapitalize="none"
              returnKeyType="search"
              onSubmitEditing={() => handleSearch(query)}
            />
            {query.length > 0 ? (
              <TouchableOpacity style={styles.clearButton} onPress={() => { setQuery(''); setResults([]); setSearched(false); }}>
                <Text style={styles.clearButtonText}>✕</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        </Focusable>
      </View>
      <FlatList
        data={results}
        renderItem={renderTrackItem}
        keyExtractor={(item, index) => item.id || item.uri || String(index)}
        ListEmptyComponent={renderEmptyState}
        contentContainerStyle={results.length === 0 ? styles.emptyList : styles.listContent}
        showsVerticalScrollIndicator={false}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#121212' },
  header: { paddingHorizontal: 20, paddingBottom: 8, backgroundColor: '#121212' },
  headerTitle: { fontSize: 28, fontWeight: 'bold', color: '#FFFFFF' },
  searchContainer: { paddingHorizontal: 20, paddingBottom: 15 },
  searchInputContainer: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#282828', borderRadius: 12, paddingHorizontal: 15, minHeight: 54 },
  searchIcon: { fontSize: 18, marginRight: 10 },
  searchInput: { flex: 1, fontSize: 16, color: '#FFFFFF', minHeight: 54 },
  clearButton: { padding: 8 },
  clearButtonText: { fontSize: 16, color: '#727272' },
  listContent: { paddingHorizontal: 20 },
  emptyList: { flex: 1 },
  trackItem: { flexDirection: 'row', alignItems: 'center', paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#282828' },
  trackImage: { width: 56, height: 56, borderRadius: 8 },
  trackImagePlaceholder: { width: 56, height: 56, borderRadius: 8, backgroundColor: '#282828', justifyContent: 'center', alignItems: 'center' },
  trackImagePlaceholderText: { fontSize: 24 },
  trackInfo: { flex: 1, marginLeft: 12 },
  trackTitle: { fontSize: 16, fontWeight: '600', color: '#FFFFFF', marginBottom: 4 },
  trackArtist: { fontSize: 14, color: '#B3B3B3' },
  trackDuration: { fontSize: 12, color: '#727272', marginTop: 4 },
  playButton: { width: 44, height: 44, borderRadius: 22, backgroundColor: '#1DB954', justifyContent: 'center', alignItems: 'center' },
  playButtonText: { fontSize: 16, color: '#FFFFFF', marginLeft: 2 },
  emptyContainer: { flex: 1, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 40 },
  emptyEmoji: { fontSize: 48, marginBottom: 16 },
  emptyText: { fontSize: 18, fontWeight: '600', color: '#FFFFFF', marginBottom: 8, textAlign: 'center' },
  emptySubtext: { fontSize: 14, color: '#727272', textAlign: 'center' },
  errorEmoji: { fontSize: 48, marginBottom: 16 },
  errorText: { fontSize: 16, color: '#FF6B6B', textAlign: 'center', marginBottom: 16 },
  retryButton: { paddingHorizontal: 24, paddingVertical: 12, backgroundColor: '#1DB954', borderRadius: 24 },
  retryButtonText: { fontSize: 14, fontWeight: '600', color: '#FFFFFF' },
});
