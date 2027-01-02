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
  ScrollView,
  TouchableOpacity,
  RefreshControl,
  ActivityIndicator,
  FlatList,
  Platform,
} from 'react-native';
import styles from './Home.styles';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getActiveProfileId } from '../services/profileService';

import MusicCard from '../components/MusicCard';
import UpdatePrompt from '../components/UpdatePrompt';
import TrackArtwork from '../components/TrackArtwork';
import Focusable from '../components/Focusable';
import FocusManager from '../native/FocusManager';
import { getCurrentUser } from '../services/userService';
import { prefetchLyricsForTrack } from '../services/lyricsService';
import { initialMediaTypeForTrack } from '../utils/playbackMode';
import { getMostPlayed, getMyMix } from '../services/musicService';
import { startOperation } from '../services/diagnosticsService';
import { getAdaptiveLayout } from '../utils/adaptiveLayout';
import useMeasuredDimensions from '../components/useMeasuredDimensions';
import { youtubeHome, youtubeRadio } from '../native/YtDlpBridge';
import { onYouTubeAccountChange, getYouTubeAccountStatus } from '../services/youtubeAccountService';
import { localRecommendationSeed, filterRadioTracks } from '../services/recommendationService';
import { logEvent } from '../services/diagnosticsService';
import useHomeScroll from '../utils/homeScroll';
import {
  emptyHomeRecsCache,
  homeRecsCacheAfter,
  homeRecsFresh,
} from '../services/homeRecsPolicy.js';

// Recommendations shelf freshness lives in homeRecsPolicy.js:
// an account shelf is reused for the TTL on focus returns; a
// fallback after an account failure retries with exponential
// backoff instead of sticking for the TTL or refetching on
// every focus toggle. Pull-to-refresh and account changes
// always force a reload.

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
  const recCacheRef = useRef(emptyHomeRecsCache());
  const recInFlightRef = useRef(false);
  const recPendingForceRef = useRef(false);
  const [myMix, setMyMix] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);
  const { width, height, onLayout: onHomeLayout } = useMeasuredDimensions();
  const adaptiveLayout = getAdaptiveLayout(width, height, { isTV: Platform.isTV === true, platformOS: Platform.OS });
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
    const operation = startOperation('REFRESH', 'Home: carregamento iniciado', { detail: { type: 'home', source: 'local' } });
    try {
      setError(null);
      
      // Get user
      const currentUser = await getCurrentUser();

      // Load data in parallel
      const [mostPlayedResult, myMixResult] = await Promise.all([
        getMostPlayed(currentUser.uid),
        getMyMix(currentUser.uid),
      ]);

      // Local reads carry no error; a remaining error is already a
      // friendly message.
      // Never throw it away with the data, and never replace content that
      // is already on screen with an empty failed refresh.
      const loadError = mostPlayedResult.error || myMixResult.error || null;
      operation.info('Home: resposta recebida e processada', {
        tracks: mostPlayedResult.count,
        artists: myMixResult.count,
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
  // present: web-session account home first, then the official-code
  // account. When the account home does not answer but the same
  // browse carried anonymous YouTube Music shelves, those shelves
  // are shown as an honest starter ("Para começar") with the
  // account notice -- never labelled as the account's, and never
  // discarded for a local radio on an old profile. Without
  // shelves, this device's local taste (anonymous radio seeded by
  // what the person hears here) and then an anonymous starter
  // shelf follow. Never one identical list presented as personal,
  // and never a silently vanished section.
  const loadAccountRecs = useCallback(async (options = {}) => {
    if (recInFlightRef.current) {
      if (options.force) recPendingForceRef.current = true;
      return;
    }
    if (!options.force && homeRecsFresh(recCacheRef.current, Date.now())) {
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
    let accountAttempted = false;
    let accountDiagnostics = null;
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
      // Only an account result earns the full TTL. A fallback
      // (local radio / anonymous starter after the account
      // failed or the session expired) retries after a backoff
      // instead of sticking for the whole TTL window (Davi
      // 2026-12-26: recommendations never came back) or
      // refetching on every focus toggle.
      const accountResult = meta.source === 'web-music'
        || meta.source === 'oauth-tv' || !accountAttempted;
      recCacheRef.current = homeRecsCacheAfter(recCacheRef.current, {
        accountResult,
        hasTracks: normalized.length > 0 || normalizedShelves.length > 0,
        now: Date.now(),
      });
      setAccountRecs(normalized);
      setAccountShelves(normalizedShelves);
      setRecMeta({loading: false, notice: '', ...meta});
      // Persist the last good Home per profile: next app open
      // paints recommendations instantly from disk while the
      // network refresh runs behind it (Davi 2026-12-26: Home
      // recommendations took too long to load).
      const accountMeta = meta.source === 'web-music' || meta.source === 'oauth-tv';
      if ((normalized.length || normalizedShelves.length)
        && (accountMeta || !accountAttempted)) {
        AsyncStorage.setItem(
          `home-recs-cache:${getActiveProfileId()}`,
          JSON.stringify({at: Date.now(), tracks: normalized,
            shelves: normalizedShelves,
            meta: {title: meta.title, subtitle: meta.subtitle || '',
              source: meta.source || ''}}),
        ).catch(() => {});
      }
      try {
        const mapAttempts = (list) => (list || []).map(a => ({
          source: a.source, state: a.state, httpStatus: a.httpStatus,
          received: a.received, kept: a.kept, code: a.code,
          shelf: a.shelf || '', shelfCount: a.shelfCount || 0,
          shelfItemCount: a.shelfItemCount || 0,
          shelfSongCount: a.shelfSongCount || 0, pages: a.pages || 0,
        }));
        // The account attempts stay in the log even when the
        // content shown is a fallback (local radio / starter from
        // a second browse): otherwise the failure that caused the
        // fallback is invisible in diagnostics.
        const attempts = [
          ...(accountDiagnostics && diagnostics !== accountDiagnostics
            ? mapAttempts(accountDiagnostics.attempts) : []),
          ...mapAttempts(diagnostics?.attempts),
        ];
        const empty = !normalized.length && !normalizedShelves.length;
        logEvent('INNERTUBE',
          empty ? 'Home: recomendações vazias' : 'Home: recomendações carregadas',
          {level: empty ? 'warn' : 'info', detail: {
            source: diagnostics?.source || meta.source || 'none',
            accountSource: accountDiagnostics?.source || '',
            state: diagnostics?.state || (empty ? 'empty' : 'ok'),
            code: diagnostics?.code
              || attempts.find(a => a.code)?.code || '',
            kept: tracks?.length || 0,
            shelf: diagnostics?.shelf || '',
            shelfCount: diagnostics?.shelfCount || normalizedShelves.length,
            shelfItemCount: diagnostics?.shelfItemCount || 0,
            shelfSongCount: diagnostics?.shelfSongCount || 0,
            attempts,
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
      // The first youtubeHome already carries the anonymous fallback
      // in its result when no account home answered; the starter
      // shelf below reuses it instead of browsing a second time.
      let firstHome = null;
      if (webSigned || oauthSigned || status?.web?.state === 'expired') {
        // OAuth-only does not count as an account attempt (see
        // above): its empty answer must not preempt the
        // anonymous shelves / local taste, nor turn their result
        // into a backoff fallback.
        accountAttempted = webSigned || status?.web?.state === 'expired';
        const result = await youtubeHome(30).catch(() => null);
        firstHome = result;
        if (stale()) return;
        const diagnostics = result?.diagnostics || {};
        accountDiagnostics = diagnostics;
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
          accountAttempted = true;
          accountNotice = 'Sua sessão web expirou. Entre de novo na tela de login para voltar às recomendações da sua conta.';
        } else if (webSigned) {
          // Generic on purpose: what follows may be anonymous
          // shelves, local radio or starter tracks, and each is
          // labelled by its own title/subtitle below.
          accountNotice = 'Não consegui carregar as recomendações da sua conta agora.';
        }
        // No personal account shelf. Anonymous YouTube Music
        // shelves from this same browse are preferred below and
        // shown as an honest starter; anonymous flat tracks are
        // never shown as personal recommendations.
      }
      const anonymousShelves = firstHome?.diagnostics?.source === 'anonymous-music'
        && (firstHome.shelves || []).some(
          (shelf) => shelf?.title && (shelf.items || []).length);
      if (anonymousShelves) {
        apply(firstHome.tracks || [], {
          title: 'Para começar',
          subtitle: 'Músicas populares do YouTube Music para entrar direto, sem pesquisar.',
          notice: accountNotice,
          source: 'anonymous-music',
        }, firstHome.diagnostics, firstHome.shelves || []);
        return;
      }
      const currentUser = await getCurrentUser().catch(() => null);
      if (stale()) return;
      const seed = await localRecommendationSeed(currentUser?.uid || null)
        .catch(() => null);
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
      // Reuse the first browse only when it actually carried
      // something: an empty first answer (no tracks, no shelves)
      // is exactly the transient failure the old second browse
      // recovered from, so retry it once instead of presenting
      // the empty reuse as the starter shelf.
      const firstHomeEmpty = !!firstHome
        && !(firstHome.tracks || []).length
        && !(firstHome.shelves || []).length;
      const starter = (firstHome && !firstHomeEmpty)
        ? firstHome
        : await youtubeHome(30).catch(() => null);
      if (stale()) return;
      // Shelves alone are a working Home (the anonymous first page
      // can be playlist cards with songs only in continuation
      // shelves): the failure notice is only for a truly empty
      // answer, no tracks AND no shelves.
      const starterEmpty = !(starter?.tracks || []).length
        && !(starter?.shelves || []).length;
      apply(starter?.tracks || [], {
        // Starter content is never "recommended for you", even
        // on an old profile whose local radio came back empty.
        title: 'Para começar',
        subtitle: (seed?.videoId || accountNotice)
          ? 'Músicas populares para entrar direto, sem pesquisar.'
          : 'Músicas populares para entrar direto, sem pesquisar e sem conta. Conforme você ouvir, esta tela fica com a sua cara.',
        notice: accountNotice || (starterEmpty ?
          'Não consegui carregar músicas agora. Verifique a conexão e puxe para atualizar.' : ''),
        source: starter?.diagnostics?.source || 'anonymous',
      }, starter?.diagnostics, starter?.shelves || []);
    } catch (err) {
      if (!stale()) {
        // A thrown load backs off like a fallback result: the
        // next focus does not immediately hammer a dead
        // connection, and whatever is on screen stays.
        recCacheRef.current = homeRecsCacheAfter(recCacheRef.current, {
          accountResult: false,
          hasTracks: recCacheRef.current.hasTracks,
          now: Date.now(),
        });
        try {
          logEvent('INNERTUBE', 'Home: recomendações falharam', {
            level: 'warn',
            detail: {code: err?.code || 'home-recs-failed', attempts: []},
          });
        } catch (_) {}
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
    // Instant paint from the persisted Home, then refresh.
    AsyncStorage.getItem(`home-recs-cache:${getActiveProfileId()}`)
      .then(async (raw) => {
        if (!raw) return;
        const cached = JSON.parse(raw);
        if (!cached || !Array.isArray(cached.tracks)
          || !Array.isArray(cached.shelves)
          || Date.now() - (cached.at || 0) > 24 * 60 * 60 * 1000) return;
        // Account shelves only paint when that account is still
        // signed in; otherwise wait for the fresh load.
        const accountCached = cached.meta?.source === 'web-music'
          || cached.meta?.source === 'oauth-tv';
        const status = accountCached
          ? await getYouTubeAccountStatus().catch(() => null) : null;
        if (accountCached && !(status?.web?.signedIn || status?.oauth?.signedIn)) return;
        setAccountRecs((previous) => previous.length ? previous : cached.tracks);
        setAccountShelves((previous) => previous.length ? previous : cached.shelves);
        setRecMeta((previous) => previous.loading
          ? {loading: true, notice: '', ...(cached.meta || {})} : previous);
      }).catch(() => {});
    loadAccountRecs();
    // Account changes always reload: the cached shelf belongs to the
    // previous account state.
    const unsubscribeAccount = onYouTubeAccountChange(() => {
      // Never keep the previous account's shelves on screen.
      setAccountShelves([]);
      setAccountRecs([]);
      AsyncStorage.removeItem(
        `home-recs-cache:${getActiveProfileId()}`).catch(() => {});
      recCacheRef.current = emptyHomeRecsCache();
      loadAccountRecs({ force: true });
    });
    // Home stays mounted under the login/player screens: returning to
    // it re-reads the recommendations instead of keeping whatever
    // (possibly empty) result mount produced — subject to the
    // freshness/backoff policy, so focus toggles (Player
    // open/close, tab switches) do not refetch every time.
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
      initialMediaType: initialMediaTypeForTrack(track),
      queue: null, initialIndex: 0, reattachTrackUri: null,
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
      navigation.navigate('Artist', { artist: { name: item.title, browseId: /^UC[\w-]+$/.test(String(item.id || '')) ? item.id : '', artworkUrl: item.artworkUrl || item.thumbnail || null, artworkIsArtist: true } });
    } else {
      playTrack(item);
    }
  }, [navigation, playTrack]);

  // Navigate to artist search
  const searchArtist = useCallback((artist) => {
    navigation.navigate('Artist', { artist: { name: artist.artist } });
  }, [navigation]);

  // Only a real account source earns the account label/subtitle
  // placement; starter shelves get their own honest header.
  const accountShelvesLabel = recMeta.source === 'web-music'
    || recMeta.source === 'oauth-tv';

  if (loading) {
    // The update pop-up mounts even while Home loads: gating
    // it on shelves hid a published update behind a slow
    // Home (and its check never ran that opening).
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color="#1DB954" />
        <Text style={styles.loadingText}>Carregando...</Text>
        <UpdatePrompt />
      </View>
    );
  }

  return (
    <>
    <ScrollView
      ref={pageScrollRef}
      onLayout={onHomePageLayout}
      onContentSizeChange={homeScroll.pageContentSize}
      style={styles.container}
      contentContainerStyle={[styles.contentContainer, { paddingHorizontal: adaptiveLayout.pagePadding }, isTVLayout && styles.contentContainerTV]}
      onScroll={(event) => FocusManager.trackScroll(pageScrollRef, pageOffsetRef, event)}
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
          {!accountShelvesLabel ? (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>{recMeta.title}</Text>
              {!!recMeta.subtitle && (
                <Text style={styles.emptyText}>{recMeta.subtitle}</Text>
              )}
              {!!recMeta.notice && (
                <Text style={styles.emptyText}>{recMeta.notice}</Text>
              )}
            </View>
          ) : (!!recMeta.notice && (
            <View style={styles.section}>
              <Text style={styles.emptyText}>{recMeta.notice}</Text>
            </View>
          ))}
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
              {shelfIndex === 0 && accountShelvesLabel && !!recMeta.subtitle && (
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
    {/* Update pop-up inside the Home scene itself: mounted in
        the app frame (outside/inside NavigationContainer) it
        took every touch but painted under the navigation
        surface on RNW -- invisible modal, twice (Davi
        2026-12-30). Inside the scene it paints with Home. */}
    <UpdatePrompt />
    </>
  );
}
