import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Animated,
  Easing,
  Platform,
} from 'react-native';
import styles from './player/Player.styles';
import usePlayerControls from './player/usePlayerControls';
import usePlayerQueue from './player/usePlayerQueue';
import usePlayerPlayback from './player/usePlayerPlayback';
import PlayerVideoView from './player/PlayerVideoView';
import PlayerAudioView from './player/PlayerAudioView';
import PlayerQueueList from './player/PlayerQueueList';
import PlayerLyricsPanel from './player/PlayerLyricsPanel';

import PlaybackReadiness from '../components/PlaybackReadiness';
import MusicPreferencesModal from '../components/MusicPreferencesModal';
import { getPlayerPreferences, onMusicPreferencesChange } from '../services/musicPreferencesService';
import Focusable from '../components/Focusable';
import {
  trackIdentityKey,
} from '../services/recommendationService';
import { fetchLyricsForTrack } from '../services/lyricsService';
import { getOfflineEntry, fileUriForPath, onOfflineChange } from '../services/offlineService';
import {
  isMiniPlayerAvailable,
  onMiniPlayerAction,
  showMiniPlayer,
  updateMiniPlayer,
  updateMiniPlayerPosition,
  hideMiniPlayer,
  isMiniPlayerVisible,
  onMiniPlayerVisibilityChange,
  registerPlayerSession,
  detachPlayerSession,
} from '../services/miniPlayerService';
import { buildMiniPlayerState } from '../utils/miniPlayerState';
import * as cacheMaintenance from '../services/cacheMaintenanceService';
import { getUserId } from '../services/userService';
import {
  setupAudioMode,
  onPlaybackStatusChange,
  getPlaybackStatus,
  getCurrentTrack,
  getActiveAudioSource,
} from '../services/mediaService';
import { logEvent, monotonicNowMs } from '../services/diagnosticsService';
import { interpolatedPosition, reanchorPosition, smoothDisplayPosition } from '../utils/playbackClock';
import { getAdaptiveLayout } from '../utils/adaptiveLayout';
import { translateSegmentPosition, showMediaToggle as clipToggleVisible } from '../utils/counterpartSync';
import { hasKnownNoOfficialVideo, getCachedVideoSource, probeClipAvailability } from '../services/audioSourceService';
import { getPrefetchState, onPrefetchChange } from '../services/prefetchService';
import useMeasuredDimensions from '../components/useMeasuredDimensions';
import { sameTrack, cleanArtistName } from '../services/artistService';
import { restorePlayerQueueSession, savePlayerQueueSession } from '../services/playerQueueSession';
import { getActiveProfileId } from '../services/profileService';
import {
  formatStreamDebug,
} from '../utils/errors';

// Minimum step and granularity of the progress bar when using the D-pad.


/** Stable track key (video/URI) used by the lyrics. */
function trackKeyOf(track) {
  if (!track) return null;
  return trackIdentityKey(track) || track.uri || (track.title ? `t:${String(track.title)}` : null);
}

/**
 * Progress bar fill animated on the native driver (scaleX, linear,
 * over the remaining duration), re-anchored on every position
 * publish/seek/pause from the shared playback clock. The previous
 * JS rAF loop wrote the Animated value from JS ~11-16x/s, and every
 * write was a Fabric shadow-tree commit + composition invalidation
 * over the full-screen blurred backdrop while playing (Davi's
 * 0.6.3 test: 40-50% CPU playing, 0-0.7% paused). Native-driver
 * transform runs on the compositor: zero JS/commit work per frame,
 * same per-frame smoothness. Pausing freezes at the real sample; a
 * seek preview wins over playback.
 */
function SmoothProgressBar({
  position,
  duration,
  isPlaying,
  seekPreviewMs,
  formatTime,
  scrollProps,
  onPressBar,
  onDirection,
  onFocus,
  onBlur,
  onTouchSeek,
  seekBarWidthRef,
  playbackClockRef,
}) {
  const localAnchorRef = useRef({ pos: position || 0, at: monotonicNowMs() });
  const anchorRef = playbackClockRef || localAnchorRef;
  const displayMsRef = useRef(position || 0);
  const fillValue = useRef(new Animated.Value(0)).current;
  // Only the elapsed-time TEXT is React state, and it changes once a
  // second. The fill is an Animated transform scaleX (origin left)
  // driven natively; JS only re-anchors it on publish/seek/pause.
  const [shownSecondMs, setShownSecondMs] = useState(position || 0);
  const shownSecondRef = useRef(Math.floor((position || 0) / 1000));

  const showSecond = useCallback((ms) => {
    // Guard BEFORE setState: an updater call per tick still
    // schedules a render of this subtree even when the second has
    // not changed (playing-only CPU).
    const second = Math.floor(ms / 1000);
    if (second !== shownSecondRef.current) {
      shownSecondRef.current = second;
      setShownSecondMs(ms);
    }
  }, []);

  useEffect(() => {
    const now = monotonicNowMs();
    if (!playbackClockRef) {
      anchorRef.current = reanchorPosition(anchorRef.current, position || 0, now, isPlaying, duration);
    }
    if (seekPreviewMs != null) {
      displayMsRef.current = seekPreviewMs;
      fillValue.stopAnimation();
      if (duration > 0) fillValue.setValue(Math.min(1, Math.max(0, seekPreviewMs / duration)));
      showSecond(seekPreviewMs);
      return undefined;
    }
    if (!isPlaying) {
      displayMsRef.current = position || 0;
      fillValue.stopAnimation();
      if (duration > 0) fillValue.setValue(Math.min(1, Math.max(0, (position || 0) / duration)));
      showSecond(position || 0);
      return undefined;
    }
    if (!(duration > 0)) return undefined;
    // Re-anchor on every publish (1x/s) without stepping backwards
    // when the sample is slightly behind what interpolation already
    // painted, then let the compositor run the fill to the end.
    const displayMs = smoothDisplayPosition(displayMsRef.current, anchorRef.current, now, true, duration);
    displayMsRef.current = displayMs;
    fillValue.stopAnimation();
    fillValue.setValue(Math.min(1, Math.max(0, displayMs / duration)));
    showSecond(displayMs);
    const animation = Animated.timing(fillValue, {
      toValue: 1,
      duration: Math.max(0, duration - displayMs),
      easing: Easing.linear,
      useNativeDriver: true,
      isInteraction: false,
    });
    animation.start();
    // Elapsed-time text: check 5x/s, render only when the second
    // actually changes. No rAF loop anywhere in the Player now.
    const timer = setInterval(() => {
      showSecond(smoothDisplayPosition(
        displayMsRef.current, anchorRef.current, monotonicNowMs(), true, duration,
      ));
    }, 200);
    return () => {
      animation.stop();
      clearInterval(timer);
    };
  }, [position, isPlaying, duration, seekPreviewMs, fillValue, showSecond, playbackClockRef, anchorRef]);

  const shownMs = seekPreviewMs != null ? seekPreviewMs : shownSecondMs;
  return (
    <View style={styles.progressContainer}>
      <Text style={styles.time}>{formatTime(shownMs)}</Text>
      <Focusable
        id="player-seek-bar"
        group="player"
        order={5}
        style={styles.seekFocusable}
        {...scrollProps}
        focusStyle={styles.seekFocusStyle}
        onPress={onPressBar}
        onDirection={onDirection}
        onFocus={onFocus}
        onBlur={onBlur}
      >
        <TouchableOpacity
          focusable={false}
          style={styles.progressTouch}
          activeOpacity={0.9}
          disabled={!(duration > 0)}
          onPress={onTouchSeek}
          onLayout={(event) => {
            seekBarWidthRef.current = event.nativeEvent.layout.width;
          }}
        >
          <View style={styles.progressBar}>
            <Animated.View style={[styles.progressFill, { transform: [{ scaleX: fillValue }] }]} />
          </View>
        </TouchableOpacity>
      </Focusable>
      <Text style={styles.time}>{formatTime(duration)}</Text>
    </View>
  );
}

export default function PlayerScreen({ route, navigation }) {
  // Measured container, not useWindowDimensions: on Windows the latter
  // kept reporting the maximized size while Davi narrowed the window,
  // so the wide layout never stacked (0.3.1 recording).
  const { width: screenWidth, height: screenHeight, onLayout: onPlayerLayout } = useMeasuredDimensions();
  const [artworkRatio, setArtworkRatio] = useState(1);
  // Adaptive breakpoints shared with Home/Playlist: side-by-side only on a
  // genuinely wide window. Narrowing Windows (or Android portrait) stacks
  // the player with lyrics on top and cover/title/artist at the bottom,
  // instead of squeezing the lyrics beside a fixed large cover.
  const adaptiveLayout = getAdaptiveLayout(screenWidth, screenHeight, {platformOS: Platform.OS});
  const isTVLayout = adaptiveLayout.playerSideBySide;
  const artworkSize = adaptiveLayout.artworkSize;
  // Maximum height of the control panel over the video: anchored at the
  // bottom, the panel never exceeds the visible area (the queue scrolls/
  // shrinks before the controls leave the screen).
  const videoHudMaxHeight = Math.max(240, screenHeight - 56);

  const artworkWidth = artworkSize;
  // Narrow/small Player (Davi's screenshot): the cover frame is
  // square and the artwork fills it (cover crop in the views). The
  // ratio-adapted height left black bands above/below a square
  // cover inside the rounded container. Wide layout keeps the
  // approved ratio-adapted frame.
  const narrowArtwork = screenWidth < 900;
  const artworkDisplayWidth = narrowArtwork
    ? artworkWidth
    : Math.min(artworkWidth, screenHeight * 0.62 * Math.max(0.4, artworkRatio));
  const artworkBounds = {
    width: artworkDisplayWidth,
    height: narrowArtwork ? artworkDisplayWidth : artworkDisplayWidth / Math.max(0.4, artworkRatio),
    flexShrink: 0,
  };

  const initialQueue = Array.isArray(route.params?.queue) ? route.params.queue.filter(Boolean) : [];
  const isPlaylistQueue = Array.isArray(route.params?.queue);
  // Playlist page: start at the chosen track; the next songs are the
  // next playlist tracks (and previous keeps working), no recommendations.
  const initialIndex = initialQueue.length
    ? Math.min(Math.max(0, Number(route.params?.initialIndex) || 0), initialQueue.length - 1)
    : 0;
  const initialTrack = route.params?.track || initialQueue[initialIndex] || null;
  const initialMediaType = route.params?.initialMediaType === 'video' ? 'video' : 'audio';
  // Returning via the now-playing brand: navigation reuses this route,
  // so the OLD params (the track that started the session) are still
  // here. When that track is the one already playing, this mount is a
  // reattach, not a new play -- reloading it showed 0:00 with an empty
  // green disc and then jumped to the real position (0.3.1 recording).
  const ongoingTrack = getCurrentTrack();
  const ongoingStatus = getPlaybackStatus();
  const reattaching = !!(ongoingTrack && ongoingStatus?.isLoaded &&
    (!initialTrack || sameTrack(initialTrack, ongoingTrack) ||
      // Brand click after the queue advanced past the seed track: the
      // param names the ongoing track explicitly, so a later click on
      // a different song (params merge) never reattaches by mistake.
      (route.params?.reattachTrackUri &&
        ongoingTrack.uri === route.params.reattachTrackUri)));

  const [videoSource, setVideoSource] = useState(null);
  const videoRef = useRef(null);
  const videoRefreshLoggedRef = useRef(null);
  // Media URL used in VIDEO mode (may differ from track.uri); invalidated on 403.
  const videoStreamMediaUrlRef = useRef(null);
  const [currentTrack, setCurrentTrack] = useState(reattaching ? ongoingTrack : initialTrack);
  // A previous track's rectangular ratio must not size this cover.
  useEffect(() => { setArtworkRatio(1); }, [currentTrack?.uri, currentTrack?.videoId, currentTrack?.id]);
  const [isPlaying, setIsPlaying] = useState(reattaching ? ongoingStatus.isPlaying === true : false);
  const [position, setPosition] = useState(reattaching ? ongoingStatus.position || 0 : 0);
  const [duration, setDuration] = useState(reattaching ? ongoingStatus.duration || 0 : 0);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [errorDiagnostic, setErrorDiagnostic] = useState(null);
  const [mediaType, setMediaType] = useState(initialMediaType);
  // Synchronized lyrics (LRCLIB): { status, key, data }.
  const [lyrics, setLyrics] = useState(null);
  // Hi-res LRC.RED cover delivered early, before the lyrics resolve.
  const [earlyCover, setEarlyCover] = useState(null);
  // Local cover of an offline download: shown in the Player and the
  // miniplayer (which receives displayTrack) with no internet.
  const [offlineCover, setOfflineCover] = useState(null);
  const [offlineCoverTick, setOfflineCoverTick] = useState(0);
  useEffect(() => onOfflineChange(() => setOfflineCoverTick(t => t + 1)), []);
  useEffect(() => {
    let alive = true;
    const track = currentTrack;
    if (!track) { setOfflineCover(null); return undefined; }
    getOfflineEntry(track).then(entry => {
      if (!alive) return;
      setOfflineCover(entry?.artworkPath
        ? { key: trackKeyOf(track), url: fileUriForPath(entry.artworkPath) }
        : null);
    }).catch(() => { if (alive) setOfflineCover(null); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentTrack?.uri, currentTrack?.videoId, currentTrack?.id, offlineCoverTick]);
  const [lyricsDisplay, setLyricsDisplay] = useState({ fontScale: 1, contrast: 'normal' });
  // Seek preview (position chosen with ← → before OK).
  const [seekPreviewMs, setSeekPreviewMs] = useState(null);
  // Windows-only floating miniplayer (always-on-top native window).
  const [miniPlayerVisible, setMiniPlayerVisible] = useState(() => isMiniPlayerVisible());
  const miniPlayerVisibleRef = useRef(isMiniPlayerVisible());
  useEffect(() => onMiniPlayerVisibilityChange((visible) => {
    miniPlayerVisibleRef.current = visible;
    setMiniPlayerVisible(visible);
  }), []);
  const toggleMiniPlayerRef = useRef(null);
  const mediaTypeChangeRef = useRef(null);

  const mediaTypeRef = useRef(initialMediaType);
  const seekPreviewRef = useRef(null);
  const seekBarWidthRef = useRef(0);
  // IDs already played in this Player session (to never re-recommend).
  const isPlayingRef = useRef(reattaching ? ongoingStatus.isPlaying === true : false);
  const positionRef = useRef(reattaching ? ongoingStatus.position || 0 : 0);
  // Shared real-position anchor: status samples (~4x/s) update this ref
  // directly, without React state, so karaoke/progress interpolate from
  // fresh samples instead of the 500ms-throttled position prop (the
  // reference updates --p/--fill every frame from the media clock).
  const playbackClockRef = useRef({ pos: positionRef.current, at: monotonicNowMs() });
  const currentTrackRef = useRef(reattaching ? ongoingTrack : initialTrack);
  const isLoadingRef = useRef(false);
  const loadGenerationRef = useRef(0);
  const hasRetriedRef = useRef(false);
  const pendingVideoLoadRef = useRef(null);
  // Lyrics request identifier: late responses from a previous song
  // never replace the current song's lyrics.
  const lyricsReqIdRef = useRef(0);
  const lyricsQuerySigRef = useRef('');
  const lyricsViewRef = useRef(null);
  // Queue scrolling inside the video HUD (the area can shrink/scroll so the
  // controls never leave the visible area).
  const videoQueueRef = useRef(null);
  const videoQueueOffsetRef = useRef(0);
  // Target position (ms) for synchronization when the user switches between
  // AUDIO ↔ VIDEO. Captured before the switch and applied as soon as the new
  // media is ready. Null = no pending seek (normal loading).
  const modeSwitchSeekRef = useRef(null);
  // Protection against concurrent switches: while a switch is in progress,
  // new requests are ignored until the current switch finishes.
  const modeSwitchingRef = useRef(false);
  // Background artist identification (one per selected track).
  const identifyCancelRef = useRef(null);
  const identifyKeyRef = useRef(null);
  // Automatic queue metadata (artist that originated the queue).
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);
  const diagnosticScrollRef = useRef(null);
  const diagnosticOffsetRef = useRef(0);
  const diagnosticContentHeightRef = useRef(0);
  const diagnosticViewportHeightRef = useRef(0);
  const [diagnosticScrollInfo, setDiagnosticScrollInfo] = useState({
    offset: 0,
    contentHeight: 0,
    viewportHeight: 0,
  });

  const {
    controlsVisible,
    setControlsVisible,
    controlsVisibleRef,
    hudOpacity,
    showAddToPlaylist,
    showMusicPreferences,
    lyricsVisible,
    setLyricsVisible,
    lyricsVisibleRef,
    clearControlsTimer,
    restartControlsTimer,
    showControls,
    touchVisibleControls,
    openAddToPlaylist,
    closeAddToPlaylist,
    openMusicPreferences,
    closeMusicPreferences,
    requestBack,
  } = usePlayerControls({ isLoadingRef, mediaTypeRef, currentTrackRef, isPlayingRef, isPlaying });

  // Ref to playQueueTrack (defined below): the queue hook uses it in
  // renderQueueItem without creating a circular dependency with loadAndPlay.
  const playQueueTrackRef = useRef(null);
  const {
    queue,
    queueSource,
    setQueueSource,
    setQueue,
    queueIndex,
    setQueueIndex,
    queueRef,
    queueIndexRef,
    playlistQueueRef,
    queueMetaRef,
    userIdRef,
    videoFilePathRef,
    markTrackPlayed,
    rebuildQueueAround,
    maybeExtendQueue,
    scheduleQueuePrefetch,
    renderQueueItem,
    onQueueScroll,
    preferencesChanged,
  } = usePlayerQueue({
    initialQueue,
    initialTrack,
    initialIndex,
    isPlaylistQueue,
    playQueueTrackRef,
    touchVisibleControls,
    pageScrollRef,
    pageOffsetRef,
    isLoadingRef,
    isPlayingRef,
    mediaTypeRef,
    mediaType,
    isLoading,
    isPlaying,
    recommendationColumns: adaptiveLayout.recommendationColumns,
    // The queue build learned the current slot's official
    // counterpart from the next response: attach it to the playing
    // track so flip/lyrics use it without a search.
    onSeedCounterpart: (videoId, counterpart, absentAuthoritative) => {
      setCurrentTrack((prev) => {
        if (!prev || (prev.videoId || prev.id) !== videoId) return prev;
        if (!counterpart && !absentAuthoritative) return prev;
        if (counterpart && prev.counterpart) return prev;
        const merged = counterpart
          ? { ...prev, counterpart }
          : { ...prev, counterpartAbsentAuthoritative: true };
        currentTrackRef.current = merged;
        return merged;
      });
    },
  });

  useEffect(() => {
    isPlayingRef.current = isPlaying;
    mediaTypeRef.current = mediaType;
  }, [isPlaying, mediaType]);







  // ---------------------------------------------------------------------------

  // Hide the controls immediately (no animation): used when entering Lyrics
  // mode to free up space and release focus to the lyrics elements.
  // ---------------------------------------------------------------------------
  // Lyrics Mode (LRCLIB): opens over the Player without interrupting playback.
  // ---------------------------------------------------------------------------

  // Fetch (with LRCLIB cache) the track lyrics in the background. Late
  // responses from a previous song are discarded by request number.
  const requestLyrics = useCallback(async (track, options = {}) => {
    if (!track || (!track.title && !track.uri)) return;
    const key = trackKeyOf(track);
    if (!key) return;
    const artist = track?.artist && track.artist !== 'Desconhecido' ? cleanArtistName(track.artist) : '';
    const sig = `${key}::${artist}::${String(track.title || '').trim()}`;
    if (!options.force && lyricsQuerySigRef.current === sig) return;
    lyricsQuerySigRef.current = sig;
    const requestId = ++lyricsReqIdRef.current;

    // Only change the shown state when the track is still the Player's current one.
    const displayedTrack = currentTrackRef.current;
    const displayed = !!displayedTrack && key === trackKeyOf(displayedTrack);
    if (displayed) {
      setLyrics((previous) => {
        if (previous && previous.key === key &&
            (previous.status === 'loading' || previous.status === 'ready')) return previous;
        return { status: 'loading', key, data: null };
      });
    }

    // Offline snapshot first: a downloaded song shows its saved
    // lyrics immediately with no internet; a fresher online result
    // below may still replace it, a failure never erases it.
    let offlineLyrics = null;
    try {
      const { getOfflineEntry } = await import('../services/offlineService');
      const entry = await getOfflineEntry(track);
      if (entry?.lyrics && lyricsReqIdRef.current === requestId && displayed) {
        offlineLyrics = entry.lyrics;
        setLyrics({ status: 'ready', key, data: entry.lyrics });
      }
    } catch (_) {}

    const result = await fetchLyricsForTrack(track, {
      force: options.force === true,
      onCover: (cover) => {
        if (lyricsReqIdRef.current === requestId && cover?.url) {
          setEarlyCover({ key, url: cover.url });
        }
      },
    });
    // Response from an old request/song change: never apply.
    if (lyricsReqIdRef.current !== requestId || !displayed) return;
    if (result.ok) { setLyrics({ status: 'ready', key, data: result.data }); return; }
    if (offlineLyrics) return; // saved lyrics already on screen
    if (result.status === 'unavailable') setLyrics({ status: 'unavailable', key, data: null });
    else setLyrics({ status: 'error', key, data: null });
  }, []);

  // When the song changes — or when identification (MusicBrainz/parse)
  // updates the artist/title — (re)fetch the lyrics in the background. Never
  // blocks the start of playback.
  useEffect(() => {
    if (currentTrack) requestLyrics(currentTrack);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentTrack, requestLyrics]);


  // ---------------------------------------------------------------------------
  // Automatic artist identification (without blocking playback)
  // ---------------------------------------------------------------------------









  // Light periodic cleanup while the Player is open (the app in use downloads
  // media only from here). Never interrupts playback.

  // Every queue/position/type change — and also when the current track
  // finishes loading (isLoading false) — recalculates the preload window (next
  // 3), extends the queue when needed and checks the cache in the
  // background, always without blocking anything.


  useEffect(() => onMusicPreferencesChange(event => {
    if (event.displayChanged) getPlayerPreferences({ cloud: false }).then(settings => setLyricsDisplay(settings.lyricsDisplay)).catch(error => logEvent('LYRICS', 'Aparência indisponível', { level: 'warn', detail: { error: error.message } }));
    if (event.lyricsChanged && currentTrackRef.current) requestLyrics(currentTrackRef.current, { force: true });
  }), [requestLyrics]);

  // The limit follows the available space in portrait, landscape and TV. The
  // diagnostics stay complete; only their viewport is limited.
  const diagnosticMaxHeight = Math.max(1, Math.floor(screenHeight * 0.38));



  const loadUserId = async () => {
    userIdRef.current = await getUserId();
    const preferences = await getPlayerPreferences();
    setLyricsDisplay(preferences.lyricsDisplay || { fontScale: 1, contrast: 'normal' });
  };

  const statusHandlerRef = useRef(() => {});

  const {
    loadAndPlay,
    togglePlayPause,
    next,
    previous,
    handleMediaTypeChange,
    playQueueTrack,
    formatTime,
    commitSeek,
    handleSeekDirection,
    clearSeekPreview,
    handleBarTouchSeek,
    beginIdentification,
    handleDiagnosticDirection,
  } = usePlayerPlayback({
    videoSource,
    setVideoSource,
    setCurrentTrack,
    currentTrackRef,
    setIsPlaying,
    isPlayingRef,
    setPosition,
    positionRef,
    playbackClockRef,
    setDuration,
    duration,
    setIsLoading,
    isLoadingRef,
    setError,
    setErrorDiagnostic,
    error,
    errorDiagnostic,
    mediaType,
    setMediaType,
    mediaTypeRef,
    setSeekPreviewMs,
    seekPreviewRef,
    videoRef,
    videoRefreshLoggedRef,
    videoStreamMediaUrlRef,
    seekBarWidthRef,
    loadGenerationRef,
    hasRetriedRef,
    pendingVideoLoadRef,
    modeSwitchSeekRef,
    modeSwitchingRef,
    identifyCancelRef,
    identifyKeyRef,
    statusHandlerRef,
    diagnosticScrollRef,
    diagnosticOffsetRef,
    diagnosticContentHeightRef,
    diagnosticViewportHeightRef,
    setDiagnosticScrollInfo,
    diagnosticMaxHeight,
    setQueue,
    setQueueIndex,
    queueRef,
    queueIndexRef,
    playlistQueueRef,
    queueMetaRef,
    videoFilePathRef,
    userIdRef,
    controlsVisibleRef,
    lyricsVisibleRef,
    markTrackPlayed,
    rebuildQueueAround,
    maybeExtendQueue,
    scheduleQueuePrefetch,
    showControls,
    restartControlsTimer,
    clearControlsTimer,
    touchVisibleControls,
    hudOpacity,
    setControlsVisible,
    setLyricsVisible,
    onTrackSelected: requestLyrics,
  });
  playQueueTrackRef.current = playQueueTrack;
  mediaTypeChangeRef.current = handleMediaTypeChange;






  // Status handler (global audio and local video). Normalizes both formats
  // and applies the bounded recovery on HTTP 403.
  useEffect(() => {
    global.__playerControls = {
      togglePlayPause,
      next,
      previous,
      revealControls: showControls,
      touchControls: touchVisibleControls,
      isControlsVisible: () => controlsVisibleRef.current,
      // Consumed on BACK when an internal Player window is open.
      requestBack,
    };
    return () => {
      delete global.__playerControls;
    };
  }, [togglePlayPause, next, previous, showControls, touchVisibleControls, requestBack]);


  // Floating miniplayer (Windows only): native window actions drive the
  // same queue controls as the on-screen buttons; state is pushed below.
  const miniPlayerActionsRef = useRef({});
  miniPlayerActionsRef.current = { togglePlayPause, next, previous, commitSeek };
  useEffect(() => {
    // Also on Android: the bottom now-playing bar sends its transport
    // actions through this same channel while the Player is mounted.
    return onMiniPlayerAction(({ action, positionMs }) => {
      const controls = miniPlayerActionsRef.current;
      if (action === 'toggle') controls.togglePlayPause?.();
      else if (action === 'next') controls.next?.();
      else if (action === 'previous') controls.previous?.();
      else if (action === 'seek') controls.commitSeek?.(positionMs);
      else if (action === 'close') {
        miniPlayerVisibleRef.current = false;
        setMiniPlayerVisible(false);
      }
      // 'open' only brings the main window forward natively.
    });
  }, []);

  useEffect(() => {
    setupAudioMode();
    loadUserId();

    // Reattach to the ongoing global playback (continuity when returning).
    const existingTrack = getCurrentTrack();
    const existingStatus = getPlaybackStatus();

    // Global audio uses { position, duration, error }; the handler expects the
    // expo-av format. Normalize here.
    const unsubscribe = onPlaybackStatusChange((status) => {
      if (pendingVideoLoadRef.current) return;
      statusHandlerRef.current({
        isLoaded: status.isLoaded,
        isPlaying: status.isPlaying,
        positionMillis: status.position || 0,
        durationMillis: status.duration || 0,
        didJustFinish: status.didJustFinish,
        error: status.error,
        diagnostic: status.diagnostic,
      });
    });

    if (reattaching) {
      // Restore the UI around the ongoing playback WITHOUT reloading
      // the track: position/playing were seeded in the initial state,
      // so the first frame already shows the real time and pause icon.
      currentTrackRef.current = existingTrack;
      setCurrentTrack(existingTrack);
      setMediaType('audio');
      mediaTypeRef.current = 'audio';
      setIsPlaying(existingStatus.isPlaying);
      isPlayingRef.current = existingStatus.isPlaying;
      setPosition(existingStatus.position || 0);
      positionRef.current = existingStatus.position || 0;
      setDuration(existingStatus.duration || 0);
      // Restore the exact queue the session was playing from: leaving
      // and returning must never change the recommendations. The
      // saved session wins over the stale route params; only when
      // there is no saved queue for this track/profile do we fall
      // back to the route queue or rebuild around the track.
      const saved = restorePlayerQueueSession({
        profileId: getActiveProfileId(),
        trackUri: existingTrack.uri,
      });
      const savedAt = saved
        ? saved.queue.findIndex((item) => sameTrack(item, existingTrack))
        : -1;
      const queueAt = savedAt >= 0
        ? savedAt
        : initialQueue.findIndex((item) => sameTrack(item, existingTrack));
      const seedQueue = savedAt >= 0
        ? saved.queue
        : (queueAt >= 0 ? initialQueue : [existingTrack]);
      const seedIndex = savedAt >= 0 ? savedAt : (queueAt >= 0 ? queueAt : 0);
      setQueue(seedQueue);
      setQueueIndex(seedIndex);
      queueRef.current = seedQueue;
      queueIndexRef.current = seedIndex;
      playlistQueueRef.current = savedAt >= 0 ? saved.isPlaylistQueue : isPlaylistQueue;
      queueMetaRef.current.seedKey = (savedAt >= 0 && saved.seedKey)
        || trackIdentityKey(existingTrack) || existingTrack.uri || null;
      queueMetaRef.current.seedTrack = (savedAt >= 0 && saved.seedTrack) || existingTrack;
      queueMetaRef.current.radioSource = (savedAt >= 0 && saved.radioSource) || '';
      setQueueSource(queueMetaRef.current.radioSource);
      queueMetaRef.current.generation += 1;
      beginIdentification(existingTrack);
      if (savedAt < 0 && queueAt < 0 && !isPlaylistQueue) rebuildQueueAround(existingTrack, 1);
      scheduleQueuePrefetch();
      restartControlsTimer();
    } else if (initialTrack) {
      // When navigation came from a playlist, preserve its order in full
      // and play every track; do not build an automatic queue.
      const seedQueue = initialQueue.length ? initialQueue : [initialTrack];
      setQueue(seedQueue);
      setQueueIndex(initialIndex);
      queueRef.current = seedQueue;
      queueIndexRef.current = initialIndex;
      const kickOff = async () => {
        const queueBuild = initialQueue.length ? Promise.resolve() : rebuildQueueAround(initialTrack, 1);
        await loadAndPlay(initialTrack, initialMediaType, { directVideo: initialMediaType === 'video' });
        await queueBuild;
        scheduleQueuePrefetch();
      };
      kickOff();
    } else if (existingTrack && existingStatus.isLoaded) {
      // Restore the UI with the ongoing playback state.
      currentTrackRef.current = existingTrack;
      setCurrentTrack(existingTrack);
      setMediaType('audio');
      mediaTypeRef.current = 'audio';
      setIsPlaying(existingStatus.isPlaying);
      isPlayingRef.current = existingStatus.isPlaying;
      setPosition(existingStatus.position || 0);
      setDuration(existingStatus.duration || 0);
      setQueue([existingTrack]);
      setQueueIndex(0);
      queueRef.current = [existingTrack];
      queueIndexRef.current = 0;
      queueMetaRef.current.seedKey = trackIdentityKey(existingTrack) || existingTrack.uri || null;
      queueMetaRef.current.seedTrack = existingTrack;
      queueMetaRef.current.generation += 1;
      beginIdentification(existingTrack);
      restartControlsTimer();
    }

    return () => {
      unsubscribe();
      // Leaving the Player (Home/menus) keeps the miniplayer open
      // and the queue alive: the session detaches to the controller
      // (miniplayer actions/tick + natural-end autoplay outside the
      // Player). It closes only from its own X/button, app close,
      // or profile switch. Generations/prefetch/identification are
      // NOT cancelled -- the detached session still uses them; a
      // new Player registration supersedes this session.
      detachPlayerSession();
      clearControlsTimer();
      lyricsVisibleRef.current = false;
      if (mediaTypeRef.current === 'video') {
        // Video is tied to this screen; return to aligned audio so
        // the miniplayer/autoplay keep a live engine outside.
        mediaTypeChangeRef.current?.('audio');
      } else if (videoRef.current) {
        videoRef.current.unloadAsync().catch(() => {});
        videoRef.current = null;
      }
      if (videoFilePathRef.current) {
        cacheMaintenance.releaseInUse({ filePath: videoFilePathRef.current }).catch(() => {});
        videoFilePathRef.current = null;
      }
    };
    // The route mounts once per track; callbacks use refs for the rest.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (currentTrack && isPlaying) restartControlsTimer();
    else clearControlsTimer();
    return clearControlsTimer;
  }, [currentTrack, isPlaying, restartControlsTimer, clearControlsTimer]);





  // ---------------------------------------------------------------------------
  // Interactive progress bar (audio and video)
  // ---------------------------------------------------------------------------

  // Apply a seek to the currently playing media.

  // ← → on the focused bar adjust the position; OK (onPress) confirms the seek.


  // Tap on a bar position: convert the X coordinate to time and apply.

  const scrollProps = {
    scrollRef: pageScrollRef,
    scrollOffsetRef: pageOffsetRef,
  };

  // The bar stays in the tree (and focusable) even while loading;
  // it only seeks when the duration is already known. SmoothProgressBar
  // interpolates per frame from the real position samples.
  const progressBar = (
    <SmoothProgressBar
      position={position}
      duration={duration}
      isPlaying={isPlaying}
      seekPreviewMs={seekPreviewMs}
      formatTime={formatTime}
      scrollProps={scrollProps}
      onPressBar={() => {
        // OK confirms the position previewed with ← →.
        const target = seekPreviewRef.current != null ? seekPreviewRef.current : positionRef.current;
        if (duration > 0) commitSeek(target);
      }}
      onDirection={handleSeekDirection}
      onFocus={clearSeekPreview}
      onBlur={clearSeekPreview}
      onTouchSeek={handleBarTouchSeek}
      seekBarWidthRef={seekBarWidthRef}
      playbackClockRef={playbackClockRef}
    />
  );

  // "Adicionar à playlist" button (replaces the old mute button). Opens a
  // 100% internal LomaTunes window, keeping the song playing.
  const addToPlaylistControl = (
    <>
    <Focusable
      id="player-add-playlist"
      group="player"
      order={5}
      {...scrollProps}
      onPress={openAddToPlaylist}
    >
      <TouchableOpacity
        focusable={false}
        onPress={openAddToPlaylist}
        style={styles.muteButton}
        accessibilityLabel="Adicionar à playlist"
      >
        <Text style={styles.muteButtonText}>＋</Text>
      </TouchableOpacity>
    </Focusable>
    {isMiniPlayerAvailable() && (
      <Focusable
        id="player-miniplayer"
        group="player"
        order={5}
        {...scrollProps}
        onPress={() => toggleMiniPlayerRef.current?.()}
      >
        <TouchableOpacity
          focusable={false}
          onPress={() => toggleMiniPlayerRef.current?.()}
          style={styles.muteButton}
          accessibilityLabel="Miniplayer flutuante"
        >
          <Text style={[styles.miniPlayerButtonText, miniPlayerVisible && styles.miniPlayerButtonTextActive]}>⧉</Text>
        </TouchableOpacity>
      </Focusable>
    )}
    </>
  );

  // "LETRAS" button: opens synchronized lyrics mode over the Player (the
  // song keeps playing normally). Works by touch and D-pad/OK.
  const musicPreferencesControl = (
    <Focusable id="player-music-preferences" group="player" order={8} {...scrollProps} onPress={openMusicPreferences}>
      <TouchableOpacity focusable={false} style={styles.lyricsButton} onPress={openMusicPreferences}>
        <Text style={styles.lyricsButtonText}>VERSÕES / GOSTOS</Text>
      </TouchableOpacity>
    </Focusable>
  );
  const readiness = <PlaybackReadiness track={currentTrack} mediaType={mediaType} loading={isLoading} />;
  const preferencesModal = <MusicPreferencesModal visible={showMusicPreferences} track={currentTrack} playingAudioSource={getActiveAudioSource(currentTrack)} onClose={closeMusicPreferences} onChanged={preferencesChanged} />;


  // Automatically generated next-songs list (part of the Player).
  const upcomingQueue = useMemo(
    () => queue.slice(queueIndex + 1), [queue, queueIndex]);
  const queueContent = (
    <PlayerQueueList
      variant="audio"
      upcomingQueue={upcomingQueue}
      queueIndex={queueIndex}
      seedArtist={isPlaylistQueue ? null : queueMetaRef.current.seedTrack?.artist}
      queueSource={queueSource}
      playlistName={isPlaylistQueue ? route.params?.playlistName : null}
      renderQueueItem={renderQueueItem}
    />
  );
  const videoQueueList = (
    <PlayerQueueList
      variant="video"
      upcomingQueue={upcomingQueue}
      queueIndex={queueIndex}
      renderQueueItem={renderQueueItem}
      videoQueueRef={videoQueueRef}
      videoQueueOffsetRef={videoQueueOffsetRef}
      onQueueScroll={onQueueScroll}
    />
  );
  const audioLyricsMode = lyricsVisible && !controlsVisible && mediaType !== 'video';

  // The queue's own scrolling inside the video HUD: when the screen is short,
  // the list shrinks and scrolls internally so the controls never fall
  // outside the visible area (focus and scrolling stay in sync via FocusManager).

  const hasDiagnosticScroll = diagnosticScrollInfo.contentHeight > diagnosticScrollInfo.viewportHeight + 2;
  const canScrollDiagnosticDown = diagnosticScrollInfo.offset < Math.max(
    0,
    diagnosticScrollInfo.contentHeight - diagnosticScrollInfo.viewportHeight - 2,
  );

  const playbackErrorPanel = (errorDiagnostic || error) ? (
    <Focusable
      id="player-diagnostic"
      group="player"
      order={6}
      {...scrollProps}
      onFocus={touchVisibleControls}
      onDirection={handleDiagnosticDirection}
      focusStyle={styles.diagnosticFocusStyle}
      style={styles.diagnosticFocusTarget}
    >
      <View style={styles.errorContainer}>
        <ScrollView
          ref={diagnosticScrollRef}
          style={[styles.debugErrorScroll, { maxHeight: diagnosticMaxHeight }]}
          contentContainerStyle={styles.debugErrorContent}
          nestedScrollEnabled
          focusable={false}
          showsVerticalScrollIndicator
          persistentScrollbar
          scrollEventThrottle={16}
          onLayout={(event) => {
            const viewportHeight = event.nativeEvent.layout.height;
            diagnosticViewportHeightRef.current = viewportHeight;
            setDiagnosticScrollInfo((previous) => ({
              ...previous,
              viewportHeight,
            }));
          }}
          onContentSizeChange={(...dimensions) => {
            const contentHeight = dimensions[1];
            diagnosticContentHeightRef.current = contentHeight;
            setDiagnosticScrollInfo((previous) => ({
              ...previous,
              contentHeight,
            }));
          }}
          onScroll={(event) => {
            const offset = Math.max(0, event.nativeEvent.contentOffset.y);
            diagnosticOffsetRef.current = offset;
            setDiagnosticScrollInfo((previous) => ({
              ...previous,
              offset,
            }));
          }}
        >
          <Text style={styles.errorText}>{errorDiagnostic?.message || error}</Text>
          {__DEV__ && errorDiagnostic && (
            <Text selectable style={styles.debugErrorText}>{formatStreamDebug(errorDiagnostic)}</Text>
          )}
        </ScrollView>
        {hasDiagnosticScroll && (
          <Text style={styles.diagnosticScrollIndicator} accessibilityLabel="Indicador de rolagem">
            {canScrollDiagnosticDown ? '▼' : '▲'}
          </Text>
        )}
      </View>
    </Focusable>
  ) : null;

  // ---------------------------------------------------------------------------
  // Lyrics Mode — blocks reused in the audio layout and over the video
  // ---------------------------------------------------------------------------

  // Shown lyrics belong to the CURRENT song (avoids flashing previous lyrics).
  const lyricsKeyNow = trackKeyOf(currentTrack);
  const lyricsReadyForCurrent = !!(lyrics && lyricsKeyNow && lyrics.key === lyricsKeyNow);
  const lyricsStatusNow = lyricsReadyForCurrent
    ? lyrics.status
    : (lyricsKeyNow ? 'loading' : 'unavailable');
  const lyricsDataNow = lyricsReadyForCurrent ? lyrics.data : null;
  // LRC.RED album cover (webp?size=2000) wins over the YouTube thumbnail
  // whenever the lyrics lookup resolved the recording ID; the original
  // artwork stays as fallback if the cover fails to load. Without an ID
  // (no LRC.RED lyrics) the YouTube artwork is used unchanged.
  const earlyCoverUrl = earlyCover && earlyCover.key === lyricsKeyNow ? earlyCover.url : null;
  // Cover is YouTube's only for now (see YOUTUBE_COVER_ONLY): the
  // track's own YouTube artwork is always what shows.
  const hiResCoverUrl = null;
  const offlineCoverUrl = offlineCover && offlineCover.key === lyricsKeyNow
    ? offlineCover.url : null;
  const displayTrack = currentTrack && (offlineCoverUrl || hiResCoverUrl)
    ? {
      ...currentTrack,
      artworkUrl: offlineCoverUrl || hiResCoverUrl,
      artworkFallbackUrl: currentTrack.artworkUrl,
    }
    : currentTrack;


  // Keep the floating miniplayer in sync: full state on track/lyrics/
  // play-state changes, lightweight position ticks in between (the native
  // window interpolates progress and the active lyric line itself).
  useEffect(() => {
    if (!miniPlayerVisible) return;
    updateMiniPlayer(buildMiniPlayerState({
      track: displayTrack,
      isPlaying,
      positionMs: positionRef.current,
      durationMs: duration,
      lyricsData: lyricsDataNow,
      lyricsStatus: lyricsStatusNow,
    })).then((visible) => {
      if (!visible && miniPlayerVisibleRef.current) {
        miniPlayerVisibleRef.current = false;
        setMiniPlayerVisible(false);
      }
    });
    // displayTrack is rebuilt per render when a hi-res cover exists; its
    // identity fields are the real dependencies.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [miniPlayerVisible, lyricsKeyNow, hiResCoverUrl, offlineCoverUrl, currentTrack?.title,
    currentTrack?.artist, currentTrack?.artworkUrl, isPlaying, duration,
    lyricsDataNow, lyricsStatusNow]);

  // Steady tick while the miniplayer floats: drains queued native actions
  // (play/next/previous/seek) and re-anchors its clock. Send the shared
  // playback clock's interpolated position — anchored on every 50ms
  // native sample, same configuration as this Player — not the raw
  // sample: the raw sample was already stale on arrival and the
  // miniplayer fill stepped backwards on every 400ms tick.
  const miniTickRef = useRef({ duration, isPlaying });
  miniTickRef.current = { duration, isPlaying };
  useEffect(() => {
    if (!miniPlayerVisible) return undefined;
    const timer = setInterval(() => {
      updateMiniPlayerPosition(
        interpolatedPosition(
          playbackClockRef.current,
          monotonicNowMs(),
          miniTickRef.current.isPlaying,
          miniTickRef.current.duration,
        ),
        miniTickRef.current.duration,
        miniTickRef.current.isPlaying,
      );
    }, 100);
    return () => clearInterval(timer);
  }, [miniPlayerVisible]);

  // Register the live session with the controller: while mounted it
  // only records refs; detached (outside Player) it drives the
  // miniplayer tick/state, its actions, status/autoplay and queue
  // saving (setState effects of an unmounted Player never run).
  const detachedMiniKeyRef = useRef(null);
  useEffect(() => {
    registerPlayerSession({
      onAction: ({ action, positionMs }) => {
        const controls = miniPlayerActionsRef.current;
        if (action === 'toggle') controls.togglePlayPause?.();
        else if (action === 'next') controls.next?.();
        else if (action === 'previous') controls.previous?.();
        else if (action === 'seek') controls.commitSeek?.(positionMs);
      },
      onStatus: (status) => statusHandlerRef.current(status),
      saveQueue: () => {
        if (queueRef.current.length) {
          savePlayerQueueSession({
            profileId: getActiveProfileId(),
            queue: queueRef.current,
            queueIndex: queueIndexRef.current,
            seedKey: queueMetaRef.current.seedKey,
            seedTrack: queueMetaRef.current.seedTrack,
            isPlaylistQueue: playlistQueueRef.current,
            radioSource: queueMetaRef.current.radioSource || '',
          });
        }
      },
      tick: () => {
        const status = getPlaybackStatus();
        const track = getCurrentTrack() || currentTrackRef.current;
        updateMiniPlayerPosition(
          interpolatedPosition(
            playbackClockRef.current, monotonicNowMs(),
            status.isPlaying === true, status.duration || 0,
          ),
          status.duration || 0,
          status.isPlaying === true,
        );
        const key = trackKeyOf(track);
        if (track && key && detachedMiniKeyRef.current !== key) {
          detachedMiniKeyRef.current = key;
          fetchLyricsForTrack(track).then((result) => {
            updateMiniPlayer(buildMiniPlayerState({
              track,
              isPlaying: getPlaybackStatus().isPlaying === true,
              positionMs: getPlaybackStatus().position || 0,
              durationMs: getPlaybackStatus().duration || 0,
              lyricsData: result?.ok ? result.data : null,
              lyricsStatus: result?.ok ? 'ready' : 'unavailable',
            }));
          }).catch(() => {});
        }
      },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleMiniPlayer = useCallback(async () => {
    if (miniPlayerVisibleRef.current) {
      await hideMiniPlayer();
      miniPlayerVisibleRef.current = false;
      setMiniPlayerVisible(false);
      return;
    }
    const visible = await showMiniPlayer(buildMiniPlayerState({
      track: displayTrack,
      isPlaying,
      positionMs: positionRef.current,
      durationMs: duration,
      lyricsData: lyricsDataNow,
      lyricsStatus: lyricsStatusNow,
    }));
    miniPlayerVisibleRef.current = visible;
    setMiniPlayerVisible(visible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lyricsKeyNow, hiResCoverUrl, currentTrack?.title, currentTrack?.artist,
    currentTrack?.artworkUrl, isPlaying, duration, lyricsDataNow, lyricsStatusNow]);
  toggleMiniPlayerRef.current = toggleMiniPlayer;

  // Lyrics are timed to the studio audio. While the official
  // counterpart clip plays, translate the clip position back to the
  // audio timeline with the segmentMap (intro/extra scene/outro
  // hold the lyric at the shared-music boundary) on a separate
  // clock anchor, so the progress bar keeps showing clip time.
  // Audio mode and search-fallback clips keep the shared clock.
  const lyricsSegmentMap = mediaType === 'video'
    ? (videoSource?.segmentMap || null) : null;
  const lyricsTranslation = lyricsSegmentMap
    ? translateSegmentPosition(position, lyricsSegmentMap, 'counterpart')
    : null;
  const lyricsTranslatedMs = lyricsTranslation
    ? lyricsTranslation.positionMs : null;
  // Intro/extra scene/outro: the shared music is not advancing, so
  // the lyric holds at the boundary instead of interpolating ahead.
  const lyricsIsPlaying = isPlaying
    && (!lyricsTranslation || lyricsTranslation.region === 'inside');
  const lyricsPositionMs = lyricsTranslatedMs !== null
    ? lyricsTranslatedMs : position;
  const lyricsClockAnchorRef = useRef({ pos: 0, at: monotonicNowMs() });
  useEffect(() => {
    if (lyricsTranslatedMs === null) return;
    lyricsClockAnchorRef.current = reanchorPosition(
      lyricsClockAnchorRef.current, lyricsTranslatedMs,
      monotonicNowMs(), isPlaying);
  }, [lyricsTranslatedMs, isPlaying]);
  const lyricsClockRef = lyricsTranslatedMs !== null
    ? lyricsClockAnchorRef : playbackClockRef;

  // Videoclip availability for the flip button: counterpart known
  // -> show; authoritative absence (proven account queue slot
  // without counterpart, or a completed search/prefetch that found
  // no official clip) -> hide; unknown (no session/playlist/search)
  // -> show and let the search fallback resolve on click.
  const [, setPrefetchTick] = useState(0);
  useEffect(() => onPrefetchChange(
    () => setPrefetchTick((value) => value + 1)), []);
  const clipSearchUnavailable = hasKnownNoOfficialVideo(currentTrack)
    || getPrefetchState(currentTrack, 'video')?.unavailableReason
      === 'no-official-video';
  // The prefetch window only identifies the NEXT tracks, so a
  // current track from search/Home/playlist (or without session)
  // stayed 'unknown' until the click -- and the click then failed
  // with "not found" on songs that simply have no clip. Probe the
  // current track's clip identity in the background (search only:
  // no extraction, download or remux) shortly after it starts, so
  // a conclusive "no official clip" hides the button before any
  // click. Authoritative counterpart absence already hides it and
  // needs no probe; an inconclusive probe keeps the button and
  // may retry when the track is entered again.
  const clipProbeKeyRef = useRef(null);
  const clipProbeTrackKey = currentTrack
    ? String(currentTrack.videoId || currentTrack.id
      || currentTrack.uri || '') : '';
  useEffect(() => {
    if (mediaType !== 'audio' || !currentTrack || !clipProbeTrackKey) {
      return undefined;
    }
    if (currentTrack.counterpartAbsentAuthoritative === true) {
      return undefined;
    }
    if (hasKnownNoOfficialVideo(currentTrack)
        || getCachedVideoSource(currentTrack)) return undefined;
    if (clipProbeKeyRef.current === clipProbeTrackKey) return undefined;
    clipProbeKeyRef.current = clipProbeTrackKey;
    const trackSnapshot = currentTrack;
    let cancelled = false;
    const timer = setTimeout(() => {
      probeClipAvailability(trackSnapshot)
        .then((availability) => {
          if (cancelled) return;
          if (availability === 'unknown'
              && clipProbeKeyRef.current === clipProbeTrackKey) {
            clipProbeKeyRef.current = null;
          }
          setPrefetchTick((value) => value + 1);
        })
        .catch(() => {
          if (!cancelled
              && clipProbeKeyRef.current === clipProbeTrackKey) {
            clipProbeKeyRef.current = null;
          }
        });
    }, 2000);
    return () => { cancelled = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clipProbeTrackKey, mediaType]);
  const showMediaToggle = clipToggleVisible(currentTrack, mediaType, {
    searchUnavailable: clipSearchUnavailable,
    resolvedVideo: Boolean(getCachedVideoSource(currentTrack)),
  });

  const autoLyrics = (
    <PlayerLyricsPanel
      height={adaptiveLayout.lyricsHeight}
      lyricsKey={lyricsKeyNow}
      lyricsData={lyricsDataNow}
      lyricsStatus={lyricsStatusNow}
      positionMs={lyricsPositionMs}
      playbackClockRef={lyricsClockRef}
      isPlaying={lyricsIsPlaying}
      lyricsDisplay={lyricsDisplay}
      lyricsViewRef={lyricsViewRef}
      onRetry={() => requestLyrics(currentTrack, { force: true })}
      onFocus={touchVisibleControls}
    />
  );


  // Stacked lyrics mode: the cover shrinks into the bottom identity row
  // (cover + title + artist under the lyrics). Side-by-side keeps the
  // large left cover. Rectangular artwork keeps its aspect either way.
  const stackedLyrics = lyricsVisible && !controlsVisible && adaptiveLayout.playerStacked;
  const effectiveArtworkWidth = stackedLyrics
    ? (narrowArtwork
      ? adaptiveLayout.lyricsArtworkSize
      : Math.min(adaptiveLayout.lyricsArtworkSize, screenHeight * 0.40 * Math.max(0.4, artworkRatio)))
    : artworkDisplayWidth;
  const effectiveArtworkBounds = {
    width: effectiveArtworkWidth,
    height: narrowArtwork ? effectiveArtworkWidth : effectiveArtworkWidth / Math.max(0.4, artworkRatio),
    flexShrink: 0,
  };

  if (isLoading && !currentTrack) {
    return (
      <View style={styles.loadingContainer} onLayout={onPlayerLayout}>
        <ActivityIndicator size="large" color="#1DB954" />
        <Text style={styles.loadingText}>Carregando...</Text>
      </View>
    );
  }

  if (mediaType === 'video' && videoSource) {
    return (
      <View style={styles.measuredRoot} onLayout={onPlayerLayout}>
      <PlayerVideoView
        videoSource={videoSource}
        videoRef={videoRef}
        pendingVideoLoadRef={pendingVideoLoadRef}
        loadGenerationRef={loadGenerationRef}
        statusHandlerRef={statusHandlerRef}
        controlsVisible={controlsVisible}
        controlsVisibleRef={controlsVisibleRef}
        showControls={showControls}
        hudOpacity={hudOpacity}
        videoHudMaxHeight={videoHudMaxHeight}
        screenHeight={screenHeight}
        currentTrack={displayTrack}
        playbackErrorPanel={playbackErrorPanel}
        upcomingQueue={upcomingQueue}
        videoQueueList={videoQueueList}
        readiness={readiness}
        progressBar={progressBar}
        isPlaying={isPlaying}
        togglePlayPause={togglePlayPause}
        next={next}
        previous={previous}
        handleMediaTypeChange={handleMediaTypeChange}
        showMediaToggle={showMediaToggle}
        mediaType={mediaType}
        isLoading={isLoading}
        touchVisibleControls={touchVisibleControls}
        addToPlaylistControl={addToPlaylistControl}
        musicPreferencesControl={musicPreferencesControl}
        preferencesModal={preferencesModal}
        showAddToPlaylist={showAddToPlaylist}
        closeAddToPlaylist={closeAddToPlaylist}
        autoLyrics={autoLyrics}
        navigation={navigation}
      />
      </View>
    );
  }

  return (
    <View style={styles.measuredRoot} onLayout={onPlayerLayout}>
    <PlayerAudioView
      currentTrack={displayTrack}
      artworkBounds={effectiveArtworkBounds}
      artworkDisplayWidth={effectiveArtworkWidth}
      adaptiveLayout={adaptiveLayout}
      isTVLayout={isTVLayout}
      screenHeight={screenHeight}
      audioLyricsMode={audioLyricsMode}
      lyricsVisible={lyricsVisible}
      controlsVisible={controlsVisible}
      controlsVisibleRef={controlsVisibleRef}
      showControls={showControls}
      hudOpacity={hudOpacity}
      pageScrollRef={pageScrollRef}
      pageOffsetRef={pageOffsetRef}
      onQueueScroll={onQueueScroll}
      setArtworkRatio={setArtworkRatio}
      readiness={readiness}
      progressBar={progressBar}
      isPlaying={isPlaying}
      togglePlayPause={togglePlayPause}
      next={next}
      previous={previous}
      handleMediaTypeChange={handleMediaTypeChange}
      showMediaToggle={showMediaToggle}
      mediaType={mediaType}
      isLoading={isLoading}
      touchVisibleControls={touchVisibleControls}
      scrollProps={scrollProps}
      addToPlaylistControl={addToPlaylistControl}
      musicPreferencesControl={musicPreferencesControl}
      queueContent={queueContent}
      playbackErrorPanel={playbackErrorPanel}
      preferencesModal={preferencesModal}
      showAddToPlaylist={showAddToPlaylist}
      closeAddToPlaylist={closeAddToPlaylist}
      autoLyrics={autoLyrics}
      navigation={navigation}
    />
    </View>
  );
}

