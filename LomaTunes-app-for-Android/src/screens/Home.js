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
import { getAdaptiveLayout } from '../utils/adaptiveLayout';
import useMeasuredDimensions from '../components/useMeasuredDimensions';
import { youtubeHome, youtubeRadio } from '../native/YtDlpBridge';
import { onYouTubeAccountChange, getYouTubeAccountStatus } from '../services/youtubeAccountService';
import { localRecommendationSeed, filterRadioTracks } from '../services/recommendationService';
import { logEvent } from '../services/diagnosticsService';
import useHomeScroll from '../utils/homeScroll';

// Recommendations shelf freshness: returning to Home (focus) reuses a
// non-empty shelf younger than this instead of refetching the account
// home / radio on every focus toggle (Player open/close, tab switches).
// Pull-to-refresh and account changes always force a reload, and an
// empty/failed shelf is never cached, so the next focus retries it.
const HOME_RECS_TTL_MS = 5 * 60 * 1000;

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
  // Whole Home shelves as delivered (titles/order are the server's);
  // empty means the single local/starter shelf below is shown.
  const [accountShelves, setAccountShelves] = useState([]);
  const [recMeta, setRecMeta] = useState({title: 'Para começar', subtitle: '', notice: '', loading: true});
  const recGenerationRef = useRef(0);
  // Last non-empty shelf applied + when; in-flight load and a forced
  // reload queued behind it (account change during a focus load must
  // not be dropped, nor run as a second parallel fetch).
  const recCacheRef = useRef({ at: 0, hasTracks: false });
  const recInFlightRef = useRef(false);
  const recPendingForceRef = useRef(false);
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
  // Windows mouse-wheel routing for this page and its shelves
  // (no-op on Android; see utils/homeScroll). Shelf ids mirror the
  // sections rendered below so stale shelves never receive ticks.
  const homeScroll = useHomeScroll({
    navigation,
    pageRef: pageScrollRef,
    pageOffsetRef,
    activeShelfIds: [
      ...(accountShelves.length > 0
        ? accountShelves.map((_, index) => `account-shelf-${index}`)
        : ['account-recs']),
      'most-played',
      'my-mix',
    ],
  });
  const onHomePageLayout = useCallback((event) => {
    onHomeLayout(event);
    homeScroll.pageLayout(event);
  }, [onHomeLayout, homeScroll]);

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

  // Recommendations for entering music straight from Home, always
  // present and personal: web-session account home first, then the
  // official-code account, then this device's local taste (anonymous
  // radio seeded by what the person hears here — no YouTube account
  // needed), and for a brand-new person an anonymous starter shelf
  // that becomes personal as they listen. Never one identical list
  // presented as personal, and never a silently vanished section.
  const loadAccountRecs = useCallback(async (options = {}) => {
    if (recInFlightRef.current) {
      if (options.force) recPendingForceRef.current = true;
      return;
    }
    if (!options.force && recCacheRef.current.hasTracks
        && Date.now() - recCacheRef.current.at < HOME_RECS_TTL_MS) {
      return;
    }
    recInFlightRef.current = true;
    const generation = ++recGenerationRef.current;
    const stale = () => generation !== recGenerationRef.current;
    const normalize = (tracks) => (tracks || [])
      .filter(t => t?.videoId || t?.id)
      .map(t => ({
        ...t,
        id: t.videoId || t.id,
        artworkUrl: t.artworkUrl || t.thumbnail || null,
        uri: t.uri || `https://www.youtube.com/watch?v=${t.videoId || t.id}`,
      }));
    const apply = (tracks, meta, diagnostics, shelves = []) => {
      if (stale()) return;
      // Only a non-empty shelf starts the TTL: an empty/failed result
      // must be retried on the next focus, never served from cache.
      const normalized = normalize(tracks);
      const normalizedShelves = (shelves || [])
        .map((shelf) => ({
          title: shelf.title,
          items: (shelf.items || []).map((item) => (
            item.kind === 'song' || !item.kind
              ? normalize([item])[0]
              : item)).filter(Boolean),
        }))
        .filter((shelf) => shelf.title && shelf.items.length);
      recCacheRef.current = {
        at: normalized.length || normalizedShelves.length ? Date.now() : 0,
        hasTracks: normalized.length > 0 || normalizedShelves.length > 0,
      };
      setAccountRecs(normalized);
      setAccountShelves(normalizedShelves);
      setRecMeta({loading: false, notice: '', ...meta});
      try {
        logEvent('INNERTUBE', 'Home: recomendações carregadas', {detail: {
          source: diagnostics?.source || meta.source || 'none',
          state: diagnostics?.state || 'ok',
          kept: tracks?.length || 0,
          shelf: diagnostics?.shelf || '',
          shelfCount: diagnostics?.shelfCount || normalizedShelves.length,
          attempts: (diagnostics?.attempts || []).map(a => ({
            source: a.source, state: a.state, httpStatus: a.httpStatus,
            received: a.received, kept: a.kept, code: a.code,
            shelf: a.shelf || '',
          })),
        }});
      } catch (_) {}
    };
    try {
      const status = await getYouTubeAccountStatus().catch(() => null);
      if (stale()) return;
      const webSigned = status?.web?.signedIn === true;
      const oauthSigned = status?.oauth?.signedIn === true;
      // Only a connected/expired WEB session counts as "tried the
      // account" for the YouTube Music home. The official-code
      // (OAuth TV) login alone never promised that home: when it
      // returns nothing personal, fall through to local taste
      // instead of presenting the anonymous regional shelf as if
      // it were this person's taste (0.4.2 showed generic popular
      // songs under a "your account failed" notice).
      let accountNotice = '';
      if (webSigned || oauthSigned || status?.web?.state === 'expired') {
        const result = await youtubeHome(30).catch(() => null);
        if (stale()) return;
        const diagnostics = result?.diagnostics || {};
        const accountSource = diagnostics.source === 'web-music' || diagnostics.source === 'oauth-tv';
        const expired = diagnostics.accountState === 'expired' ||
          status?.web?.state === 'expired';
        if (accountSource && ((result?.tracks || []).length
            || (result?.shelves || []).length)) {
          apply(result.tracks, {
            title: 'Recomendado para você',
            subtitle: diagnostics.source === 'web-music'
              ? 'Da sua conta do YouTube Music — toque para ouvir, sem pesquisar.'
              : 'Da sua conta oficial do YouTube — toque para ouvir, sem pesquisar.',
            source: diagnostics.source,
          }, diagnostics, result.shelves || []);
          return;
        }
        if (expired) {
          accountNotice = 'Sua sessão web expirou. Entre de novo na tela de login para voltar às recomendações da sua conta.';
        } else if (webSigned) {
          accountNotice = 'Não consegui carregar as recomendações da sua conta agora; mostrando o que você ouve neste aparelho.';
        }
        // No personal account shelf: local taste / starter below,
        // honestly labelled. The anonymous tracks in `result` are
        // deliberately not shown as personal recommendations.
      }
      const seed = await localRecommendationSeed().catch(() => null);
      if (stale()) return;
      if (seed?.videoId) {
        const radio = await youtubeRadio(seed.videoId, 30, true).catch(() => null);
        if (stale()) return;
        const tracks = await filterRadioTracks(radio?.tracks || [], {
          seedVideoId: seed.videoId, preserveOrder: false,
        }).catch(() => radio?.tracks || []);
        if (tracks.length) {
          apply(tracks, {
            title: 'Recomendado para você',
            subtitle: 'Baseado no que você ouve neste aparelho — sem precisar de conta do YouTube.',
            notice: accountNotice,
            source: radio?.diagnostics?.source || 'anonymous-radio',
          }, radio?.diagnostics);
          return;
        }
      }
      const starter = await youtubeHome(30).catch(() => null);
      if (stale()) return;
      apply(starter?.tracks || [], {
        title: seed?.videoId ? 'Recomendado para você' : 'Para começar',
        subtitle: seed?.videoId
          ? 'Músicas populares para entrar direto, sem pesquisar.'
          : 'Músicas populares para entrar direto, sem pesquisar e sem conta. Conforme você ouvir, esta tela fica com a sua cara.',
        notice: accountNotice || ((starter?.tracks || []).length ? '' :
          'Não consegui carregar músicas agora. Verifique a conexão e puxe para atualizar.'),
        source: starter?.diagnostics?.source || 'anonymous',
      }, starter?.diagnostics, starter?.shelves || []);
    } catch (_) {
      if (!stale()) {
        setRecMeta(previous => ({...previous, loading: false,
          notice: 'Não consegui carregar recomendações agora. Puxe para atualizar.'}));
      }
    } finally {
      recInFlightRef.current = false;
      if (recPendingForceRef.current) {
        recPendingForceRef.current = false;
        loadAccountRecs({ force: true });
      }
    }
  }, []);
  useEffect(() => {
    loadAccountRecs();
    // Account changes always reload: the cached shelf belongs to the
    // previous account state.
    const unsubscribeAccount = onYouTubeAccountChange(() => {
      // Never keep the previous account's shelves on screen.
      setAccountShelves([]);
      setAccountRecs([]);
      recCacheRef.current = { at: 0, hasTracks: false };
      loadAccountRecs({ force: true });
    });
    // Home stays mounted under the login/player screens: returning to
    // it re-reads the recommendations instead of keeping whatever
    // (possibly empty) result mount produced — but a non-empty shelf
    // younger than HOME_RECS_TTL_MS is reused, so focus toggles
    // (Player open/close, tab switches) do not refetch every time.
    const unsubscribeFocus = navigation?.addListener?.('focus', () => loadAccountRecs());
    return () => { unsubscribeAccount(); unsubscribeFocus?.(); };
  }, [loadAccountRecs, navigation]);

  // Pull-to-refresh
  const onRefresh = useCallback(() => {
    setRefreshing(true);
    loadData();
    loadAccountRecs({ force: true });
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

  // Shelf items: songs play, album/playlist/mix cards open that
  // playlist, artist cards open artist search.
  const openShelfItem = useCallback((item) => {
    if (item.kind === 'playlist' && item.playlistId) {
      navigation.navigate('PlaylistDetail', {
        playlist: {
          id: item.playlistId,
          youtubePlaylistId: item.playlistId,
          name: item.title,
          artworkUrl: item.artworkUrl || item.thumbnail || null,
        },
      });
    } else if (item.kind === 'artist') {
      navigation.navigate('Search', { query: item.title });
    } else {
      playTrack(item);
    }
  }, [navigation, playTrack]);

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
      onLayout={onHomePageLayout}
      onContentSizeChange={homeScroll.pageContentSize}
      style={styles.container}
      contentContainerStyle={[styles.contentContainer, { paddingHorizontal: adaptiveLayout.pagePadding }, isTVLayout && styles.contentContainerTV]}
      onScroll={(event) => { pageOffsetRef.current = event.nativeEvent.contentOffset.y; }}
      scrollEventThrottle={16}
      nestedScrollEnabled
      scrollEnabled
      showsVerticalScrollIndicator
      persistentScrollbar
      keyboardShouldPersistTaps="handled"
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

      {/* Recommendations: whole Home shelves as delivered, or the
          single local/starter shelf when there are no shelves */}
      {accountShelves.length > 0 ? (
        <>
          {!!recMeta.notice && (
            <View style={styles.section}>
              <Text style={styles.emptyText}>{recMeta.notice}</Text>
            </View>
          )}
          {accountShelves.map((shelf, shelfIndex) => {
            // One artwork proportion per shelf, as delivered: a shelf
            // of video thumbnails (Favoritos antigos) is 16:9, album /
            // playlist / mix shelves stay square. Majority decides so
            // one odd card never breaks the row height.
            const wideCount = shelf.items.filter(
              (item) => Number(item.artworkAspect) > 1.3).length;
            const shelfAspect = wideCount * 2 > shelf.items.length
              ? 16 / 9 : 1;
            const shelfScroll = homeScroll.shelfProps(`account-shelf-${shelfIndex}`);
            return (
            <View key={`${shelfIndex}-${shelf.title}`} style={styles.section} {...shelfScroll.sectionProps}>
              <Text style={styles.sectionTitle}>{shelf.title}</Text>
              {shelfIndex === 0 && !!recMeta.subtitle && (
                <Text style={styles.emptyText}>{recMeta.subtitle}</Text>
              )}
              <FlatList
                {...shelfScroll.listProps}
                data={shelf.items}
                keyExtractor={(item, index) => `${item.kind || 'song'}-${item.id}-${index}`}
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
                    id={`home-shelf-${shelfIndex}-${index}`}
                    group="home"
                    order={5 + shelfIndex * 40 + index}
                    scrollRefs={[{ ref: pageScrollRef, offsetRef: pageOffsetRef, direction: 'vertical' }]}
                    onPress={() => openShelfItem(item)}
                  >
                    <MusicCard track={item} onPress={() => openShelfItem(item)} variant="compact" artworkAspect={shelfAspect} />
                  </Focusable>
                )}
              />
            </View>
            );
          })}
        </>
      ) : (
        <View style={styles.section} {...homeScroll.shelfProps('account-recs').sectionProps}>
          <Text style={styles.sectionTitle}>{recMeta.title}</Text>
          {!!recMeta.subtitle && <Text style={styles.emptyText}>{recMeta.subtitle}</Text>}
          {!!recMeta.notice && <Text style={styles.emptyText}>{recMeta.notice}</Text>}
          {accountRecs.length === 0 && (
            <Text style={styles.emptyText}>
              {recMeta.loading ? 'Carregando músicas para você…' : 'Nenhuma música aqui por enquanto.'}
            </Text>
          )}
          <FlatList
            {...homeScroll.shelfProps('account-recs').listProps}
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
      <View style={styles.section} {...homeScroll.shelfProps('most-played', {ref: mostPlayedRef, offsetRef: mostPlayedOffsetRef}).sectionProps}>
        <Text style={styles.sectionTitle}>Suas Mais Tocadas</Text>
        {mostPlayed.length > 0 ? (
          <FlatList
            {...homeScroll.shelfProps('most-played', {ref: mostPlayedRef, offsetRef: mostPlayedOffsetRef}).listProps}
            data={mostPlayed}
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
                id={`most-played-${index}`}
                group="home"
                order={1000 + index}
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
      <View style={styles.section} {...homeScroll.shelfProps('my-mix', {ref: myMixRef, offsetRef: myMixOffsetRef}).sectionProps}>
        <Text style={styles.sectionTitle}>Meu Mix</Text>
        {myMix.length > 0 ? (
          <FlatList
            {...homeScroll.shelfProps('my-mix', {ref: myMixRef, offsetRef: myMixOffsetRef}).listProps}
            data={myMix}
            keyExtractor={(item) => item.artist}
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
                id={`my-mix-${index}`}
                group="home"
                order={2000 + index}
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
