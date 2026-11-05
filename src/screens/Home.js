/**
 * Home Screen - LomaTunes Mobile
 * 
 * Tela principal do aplicativo.
 * Exibe saudação horária, músicas mais tocadas e "Meu Mix".
 * 
 * Funcionalidades:
 * - Saudação personalizada (Bom dia/Boa tarde/Boa noite)
 * - Lista de "Most Played" (músicas com 3+ plays)
 * - Lista de "Meu Mix" (artistas aleatórios)
 * - Busca rápida
 * - Suporte a navegação por foco (controle remoto Bluetooth)
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  RefreshControl,
  ActivityIndicator,
  FlatList,
  useWindowDimensions,
} from 'react-native';

import MusicCard from '../components/MusicCard';
import TrackArtwork from '../components/TrackArtwork';
import Focusable from '../components/Focusable';
import { getCurrentUser } from '../services/userService';
import { getMostPlayed, getMyMix } from '../services/musicService';
import { startOperation } from '../services/diagnosticsService';
import { onIdentified, sameTrack } from '../services/artistService';

// Saudação baseada no horário
function getGreeting() {
  const hour = new Date().getHours();
  
  if (hour >= 0 && hour < 5.5) {
    return 'Boa madrugada';
  } else if (hour >= 5.5 && hour < 12) {
    return 'Bom dia';
  } else if (hour >= 12 && hour < 17.5) {
    return 'Boa tarde';
  } else {
    return 'Boa noite';
  }
}

export default function HomeScreen({ navigation }) {
  const [user, setUser] = useState(null);
  const [mostPlayed, setMostPlayed] = useState([]);
  const [myMix, setMyMix] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);
  const { width } = useWindowDimensions();
  const isTVLayout = width >= 800;
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);
  const mostPlayedRef = useRef(null);
  const mostPlayedOffsetRef = useRef(0);
  const myMixRef = useRef(null);
  const myMixOffsetRef = useRef(0);

  // Carregar dados do usuário e músicas
  const homeRefreshRef = useRef(null);
  const loadData = useCallback(async () => {
    const operation = startOperation('REFRESH', 'Home: carregamento iniciado', { detail: { type: 'home', source: 'firestore' } });
    try {
      setError(null);
      
      // Obter usuário
      const currentUser = await getCurrentUser();
      setUser(currentUser);

      // Carregar dados em paralelo
      const [mostPlayedResult, myMixResult] = await Promise.all([
        getMostPlayed(currentUser.uid),
        getMyMix(currentUser.uid),
      ]);

      if (mostPlayedResult.error || myMixResult.error) throw new Error(mostPlayedResult.error || myMixResult.error);
      operation.info('Home: resposta recebida e processada', { tracks: mostPlayedResult.count, artists: myMixResult.count });
      homeRefreshRef.current = { operation, tracks: mostPlayedResult.tracks, artists: myMixResult.artists };
      setMostPlayed(mostPlayedResult.tracks);
      setMyMix(myMixResult.artists);
    } catch (err) {
      operation.fail('Home: atualização falhou', { error: err.message });
      console.error('Erro ao carregar dados:', err);
      setError(err.message);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (homeRefreshRef.current?.tracks === mostPlayed && homeRefreshRef.current?.artists === myMix) {
      homeRefreshRef.current.operation.success('Home: conteúdo aplicado à interface', { tracks: mostPlayed.length, artists: myMix.length });
      homeRefreshRef.current = null;
    }
  }, [mostPlayed, myMix]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Artista confirmado em segundo plano (MusicBrainz) reflete na lista das
  // mais tocadas sem recarregar a tela inteira.
  useEffect(() => {
    return onIdentified((enrichedTrack) => {
      if (!enrichedTrack?.uri) return;
      setMostPlayed((previous) => previous.map((track) =>
        sameTrack(track, enrichedTrack) ? { ...track, ...enrichedTrack } : track
      ));
    });
  }, []);

  // Pull-to-refresh
  const onRefresh = useCallback(() => {
    setRefreshing(true);
    loadData();
  }, [loadData]);

  // Navegar para o player com uma música
  const playTrack = useCallback((track) => {
    navigation.navigate('Player', {
      track: {
        id: track.id,
        title: track.title,
        artist: track.artist,
        artworkUrl: track.artworkUrl,
        uri: track.uri || `https://www.youtube.com/watch?v=${track.id}`,
      },
    });
  }, [navigation]);

  // Navegar para busca de artista
  const searchArtist = useCallback((artist) => {
    navigation.navigate('Player', {
      searchQuery: artist.artist,
    });
  }, [navigation]);

  if (loading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color="#1DB954" />
        <Text style={styles.loadingText}>Carregando...</Text>
      </View>
    );
  }

  return (
    <ScrollView
      ref={pageScrollRef}
      style={styles.container}
      contentContainerStyle={[styles.contentContainer, isTVLayout && styles.contentContainerTV]}
      onScroll={(event) => { pageOffsetRef.current = event.nativeEvent.contentOffset.y; }}
      scrollEventThrottle={16}
      nestedScrollEnabled
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
      }
    >
      {/* Saudação */}
      <View style={styles.greetingSection}>
        <Text style={styles.greeting}>
          {getGreeting()}<Text style={styles.dot}>.</Text>
        </Text>
        <Text style={styles.subtitle}>Descubra sua música.</Text>
      </View>

      {/* Erro */}
      {error && (
        <View style={styles.errorContainer}>
          <Text style={styles.errorText}>{error}</Text>
          <Focusable id="home-retry" group="home" order={0} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={loadData}>
            <TouchableOpacity focusable={false} onPress={loadData} style={styles.retryButton}>
              <Text style={styles.retryText}>Tentar novamente</Text>
            </TouchableOpacity>
          </Focusable>
        </View>
      )}

      {/* Most Played */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Suas Mais Tocadas</Text>
        {mostPlayed.length > 0 ? (
          <FlatList
            ref={mostPlayedRef}
            data={mostPlayed}
            keyExtractor={(item) => item.id}
            horizontal
            showsHorizontalScrollIndicator={false}
            nestedScrollEnabled
            removeClippedSubviews={false}
            initialNumToRender={30}
            maxToRenderPerBatch={30}
            windowSize={21}
            onScroll={(event) => { mostPlayedOffsetRef.current = event.nativeEvent.contentOffset.x; }}
            scrollEventThrottle={16}
            contentContainerStyle={styles.horizontalList}
            renderItem={({ item, index }) => (
              <Focusable
                id={`most-played-${index}`}
                group="home"
                order={10 + index}
                scrollRef={mostPlayedRef}
                scrollOffsetRef={mostPlayedOffsetRef}
                scrollDirection="horizontal"
                scrollRefs={[{ ref: pageScrollRef, offsetRef: pageOffsetRef, direction: 'vertical' }]}
                onPress={() => playTrack(item)}
              >
                <MusicCard
                  track={item}
                  onPress={() => playTrack(item)}
                  variant="compact"
                />
              </Focusable>
            )}
          />
        ) : (
          <Text style={styles.emptyText}>
            Toque algumas músicas para ver suas mais tocadas aqui.
          </Text>
        )}
      </View>

      {/* Meu Mix */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Meu Mix</Text>
        {myMix.length > 0 ? (
          <FlatList
            ref={myMixRef}
            data={myMix}
            keyExtractor={(item) => item.artist}
            horizontal
            showsHorizontalScrollIndicator={false}
            nestedScrollEnabled
            removeClippedSubviews={false}
            initialNumToRender={30}
            maxToRenderPerBatch={30}
            windowSize={21}
            onScroll={(event) => { myMixOffsetRef.current = event.nativeEvent.contentOffset.x; }}
            scrollEventThrottle={16}
            contentContainerStyle={styles.horizontalList}
            renderItem={({ item, index }) => (
              <Focusable
                id={`my-mix-${index}`}
                group="home"
                order={20 + index}
                scrollRef={myMixRef}
                scrollOffsetRef={myMixOffsetRef}
                scrollDirection="horizontal"
                scrollRefs={[{ ref: pageScrollRef, offsetRef: pageOffsetRef, direction: 'vertical' }]}
                onPress={() => searchArtist(item)}
              >
                <TouchableOpacity
                  focusable={false}
                  style={styles.mixCard}
                  onPress={() => searchArtist(item)}
                >
                  <View style={styles.mixImage}>
                    <TrackArtwork
                      uri={item.artworkUrl}
                      style={styles.mixImage}
                      placeholderText="♪"
                    />
                  </View>
                  <Text style={styles.mixArtist} numberOfLines={1}>
                    {item.artist}
                  </Text>
                  <Text style={styles.mixInfo}>
                    {item.trackCount} música(s) · {item.totalPlays} plays
                  </Text>
                </TouchableOpacity>
              </Focusable>
            )}
          />
        ) : (
          <Text style={styles.emptyText}>
            Toque músicas de vários artistas para criar seu Mix.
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
  contentContainer: {
    padding: 20,
    paddingBottom: 30,
  },
  contentContainerTV: {
    paddingHorizontal: 34,
    paddingTop: 28,
    paddingBottom: 46,
    width: '100%',
    maxWidth: 1600,
    alignSelf: 'center',
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#121212',
  },
  loadingText: {
    color: '#fff',
    marginTop: 10,
    fontSize: 16,
  },
  greetingSection: {
    marginBottom: 30,
  },
  greeting: {
    fontSize: 32,
    fontWeight: 'bold',
    color: '#fff',
  },
  dot: {
    color: '#1DB954',
  },
  subtitle: {
    fontSize: 18,
    color: '#b3b3b3',
    marginTop: 5,
  },
  section: {
    marginBottom: 30,
  },
  sectionTitle: {
    fontSize: 22,
    fontWeight: 'bold',
    color: '#fff',
    marginBottom: 15,
  },
  horizontalList: {
    paddingRight: 20,
  },
  emptyText: {
    color: '#b3b3b3',
    fontSize: 14,
    fontStyle: 'italic',
  },
  mixCard: {
    width: 150,
    marginRight: 15,
  },
  mixImage: {
    width: 150,
    height: 150,
    borderRadius: 8,
    backgroundColor: '#282828',
    justifyContent: 'center',
    alignItems: 'center',
  },
  mixPlaceholder: {
    fontSize: 40,
    color: '#b3b3b3',
  },
  mixArtist: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '600',
    marginTop: 8,
  },
  mixInfo: {
    color: '#b3b3b3',
    fontSize: 12,
    marginTop: 2,
  },
  errorContainer: {
    backgroundColor: '#3d1f1f',
    padding: 15,
    borderRadius: 8,
    marginBottom: 20,
  },
  errorText: {
    color: '#ff6b6b',
    marginBottom: 10,
  },
  retryButton: {
    backgroundColor: '#1DB954',
    padding: 10,
    borderRadius: 5,
    alignItems: 'center',
  },
  retryText: {
    color: '#fff',
    fontWeight: '600',
  },
});
