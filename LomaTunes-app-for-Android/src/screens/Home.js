/**
 * Home Screen - LomaTunes Mobile
 * 
 * The app's main screen.
 * Shows a time-based greeting, most played songs and "Meu Mix".
 * 
 * Features:
 * - Personalized greeting (Bom dia/Boa tarde/Boa noite)
 * - "Most Played" list (songs with 3+ plays)
 * - "Meu Mix" list (random artists)
 * - Quick search
 * - Focus navigation support (Bluetooth remote control)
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
} from 'react-native';

import MusicCard from '../components/MusicCard';
import TrackArtwork from '../components/TrackArtwork';
import Focusable from '../components/Focusable';
import { getCurrentUser } from '../services/userService';
import { prefetchLyricsForTrack } from '../services/lyricsService';
import { getMostPlayed, getMyMix } from '../services/musicService';
import { startOperation } from '../services/diagnosticsService';
import { onIdentified, sameTrack } from '../services/artistService';
import { getAdaptiveLayout } from '../utils/adaptiveLayout';
import useMeasuredDimensions from '../components/useMeasuredDimensions';
import { youtubeAuthStatus, youtubeHome } from '../native/YtDlpBridge';
import { onYouTubeAccountChange } from '../services/youtubeAccountService';

// Time-based greeting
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
  const [mostPlayed, setMostPlayed] = useState([]);
  const [accountRecs, setAccountRecs] = useState([]);
  const [myMix, setMyMix] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);
  const { width, height, onLayout: onHomeLayout } = useMeasuredDimensions();
  const adaptiveLayout = getAdaptiveLayout(width, height);
  const isTVLayout = adaptiveLayout.breakpoint === 'wide' || adaptiveLayout.breakpoint === 'expanded';
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);
  const mostPlayedRef = useRef(null);
  const mostPlayedOffsetRef = useRef(0);
  const myMixRef = useRef(null);
  const myMixOffsetRef = useRef(0);

  // Load user data and songs
  const homeRefreshRef = useRef(null);
  const loadData = useCallback(async () => {
    const operation = startOperation('REFRESH', 'Home: carregamento iniciado', { detail: { type: 'home', source: 'cloud-or-local' } });
    try {
      setError(null);
      
      // Get user
      const currentUser = await getCurrentUser();

      // Load data in parallel
      const [mostPlayedResult, myMixResult] = await Promise.all([
        getMostPlayed(currentUser.uid),
        getMyMix(currentUser.uid),
      ]);

      // Guest/offline reads degrade to local data inside musicService and
      // carry no error; a remaining error is already a friendly message.
      // Never throw it away with the data, and never replace content that
      // is already on screen with an empty failed refresh.
      const loadError = mostPlayedResult.error || myMixResult.error || null;
      operation.info('Home: resposta recebida e processada', {
        tracks: mostPlayedResult.count,
        artists: myMixResult.count,
        offline: Boolean(mostPlayedResult.offline || myMixResult.offline),
      });
      if (!loadError) {
        homeRefreshRef.current = { operation, tracks: mostPlayedResult.tracks, artists: myMixResult.artists };
      } else {
        operation.warn('Home: conteúdo local exibido; atualização pendente', { code: 'home-load-degraded' });
      }
      setMostPlayed((previous) =>
        mostPlayedResult.error && previous.length ? previous : mostPlayedResult.tracks);
      setMyMix((previous) =>
        myMixResult.error && previous.length ? previous : myMixResult.artists);
      setError(loadError);
    } catch (err) {
      // Unexpected failure: keep whatever is already on screen and show a
      // friendly message, never the technical error.
      operation.fail('Home: atualização falhou', { code: err.code || 'home-load-failed' });
      console.warn('Erro ao carregar dados da Home:', err.code || err.message);
      setError('Não foi possível carregar sua Home agora. Tente novamente.');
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

  // Signed in with the official YouTube account, recommendations are
  // the account's own (FEmusic_home with the OAuth token); signed out,
  // the local profile sections below are what shows.
  const loadAccountRecs = useCallback(async () => {
    try {
      const status = await youtubeAuthStatus().catch(() => null);
      if (!status?.signedIn) { setAccountRecs([]); return; }
      const result = await youtubeHome(30).catch(() => null);
      const tracks = (result?.tracks || []).filter(t => t?.videoId || t?.id);
      setAccountRecs(tracks.map(t => ({
        ...t,
        id: t.videoId || t.id,
        artworkUrl: t.artworkUrl || t.thumbnail || null,
        uri: t.uri || `https://www.youtube.com/watch?v=${t.videoId || t.id}`,
      })));
    } catch (_) { /* local sections remain */ }
  }, []);
  useEffect(() => {
    loadAccountRecs();
    const unsubscribeAccount = onYouTubeAccountChange(() => loadAccountRecs());
    // Home stays mounted under the login/player screens: returning to
    // it must re-read the connected account's recommendations instead
    // of keeping whatever (possibly empty) result mount produced.
    const unsubscribeFocus = navigation?.addListener?.('focus', () => loadAccountRecs());
    return () => { unsubscribeAccount(); unsubscribeFocus?.(); };
  }, [loadAccountRecs, navigation]);

  // An artist confirmed in the background (MusicBrainz) is reflected in the
  // most-played list without reloading the whole screen.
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
    loadAccountRecs();
  }, [loadData, loadAccountRecs]);

  // Navigate to the player with a song
  const playTrack = useCallback((track) => {
    prefetchLyricsForTrack(track).catch(() => {});
    navigation.navigate('Player', {
      track: {
        ...track,
        uri: track.uri || `https://www.youtube.com/watch?v=${track.id}`,
      },
    });
  }, [navigation]);

  // Navigate to artist search
  const searchArtist = useCallback((artist) => {
    navigation.navigate('Search', { query: artist.artist });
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
      onLayout={onHomeLayout}
      style={styles.container}
      contentContainerStyle={[styles.contentContainer, { paddingHorizontal: adaptiveLayout.pagePadding }, isTVLayout && styles.contentContainerTV]}
      onScroll={(event) => { pageOffsetRef.current = event.nativeEvent.contentOffset.y; }}
      scrollEventThrottle={16}
      nestedScrollEnabled
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
      }
    >
      {/* Greeting */}
      <View style={styles.greetingSection}>
        <Text style={[styles.greeting, { fontSize: adaptiveLayout.greetingFontSize }]}>
          {getGreeting()}<Text style={styles.dot}>.</Text>
        </Text>
        <Text style={styles.subtitle}>Descubra sua música.</Text>
      </View>

      {/* Error */}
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

      {/* Account recommendations (official YouTube login) */}
      {accountRecs.length > 0 && (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Recomendado para você</Text>
          <FlatList
            data={accountRecs}
            keyExtractor={(item) => item.id}
            horizontal
            showsHorizontalScrollIndicator={false}
            nestedScrollEnabled
            removeClippedSubviews={false}
            initialNumToRender={30}
            maxToRenderPerBatch={30}
            windowSize={21}
            contentContainerStyle={styles.horizontalList}
            renderItem={({ item, index }) => (
              <Focusable
                id={`account-rec-${index}`}
                group="home"
                order={5 + index}
                scrollRefs={[{ ref: pageScrollRef, offsetRef: pageOffsetRef, direction: 'vertical' }]}
                onPress={() => playTrack(item)}
              >
                <MusicCard track={item} onPress={() => playTrack(item)} variant="compact" />
              </Focusable>
            )}
          />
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
                  style={[styles.mixCard, { width: adaptiveLayout.cardSize }]}
                  onPress={() => searchArtist(item)}
                >
                  <View style={[styles.mixImage, { width: adaptiveLayout.cardSize, height: adaptiveLayout.cardSize }]}>
                    <TrackArtwork
                      uri={item.artworkUrl}
                      style={[styles.mixImage, { width: adaptiveLayout.cardSize, height: adaptiveLayout.cardSize }]}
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
    paddingHorizontal: 24,
    paddingTop: 20,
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
    width: 160,
    marginRight: 16,
  },
  mixImage: {
    width: 160,
    height: 160,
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
