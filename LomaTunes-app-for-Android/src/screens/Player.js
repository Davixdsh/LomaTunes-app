import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Animated,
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
import PlayerSettingsMenu from './player/PlayerSettingsMenu';

import PlaybackReadiness from '../components/PlaybackReadiness';
import { getPrefetchedStream } from '../services/prefetchService';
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
import { settledArtworkUrl } from '../utils/artworkUrl';
import { clipBreakerOpen, onClipBreakerChange } from '../utils/clipSessionBreaker';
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
import { cancelFrame, interpolatedPosition, reanchorPosition, requestFrame, smoothDisplayPosition } from '../utils/playbackClock';
import { getAdaptiveLayout } from '../utils/adaptiveLayout';
import { translateSegmentPosition, showMediaToggle as clipToggleVisible } from '../utils/counterpartSync';
import useMeasuredDimensions from '../components/useMeasuredDimensions';
import { sameTrack, cleanArtistName } from '../services/artistService';
import { restorePlayerQueueSession, savePlayerQueueSession } from '../services/playerQueueSession';
import {
  shouldShowPreparingUrl,
  initialMediaTypeForTrack, isDirectClipTrack, getStickyMediaType,
} from '../utils/playbackMode';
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
 * Progress bar painted every display frame, like the reference player Davi
 * recorded (fill updated ~every 16-17ms). Native status samples only arrive
 * a few times per second, so this component interpolates from the last real
 * sample with the shared playback clock. It is isolated on purpose: the
 * per-frame state lives here, so only the bar re-renders per frame — never
 * the whole Player (queue/lyrics/HUD), which was the old karaoke bottleneck.
 * Pausing freezes at the real sample; a seek preview wins over playback.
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
  const paintedRatioRef = useRef(-1);
  const fillValue = useRef(new Animated.Value(0)).current;
  // Only the elapsed-time TEXT is React state, and it changes once a
  // second. The fill is an Animated transform scaleX (origin left)
  // written imperatively per frame on the same rAF loop: animating
  // width forced layout every frame; scaleX is compositor-only.
  const [shownSecondMs, setShownSecondMs] = useState(position || 0);
  const shownSecondRef = useRef(Math.floor((position || 0) / 1000));

  const paint = useCallback((ms) => {
    displayMsRef.current = ms;
    if (duration > 0) {
      const target = Math.min(1, Math.max(0, ms / duration));
      if (Math.abs(paintedRatioRef.current - target) > 0.0005) {
        paintedRatioRef.current = target;
        fillValue.setValue(target);
      }
    }
    // Guard BEFORE setState: calling the updater every frame (60x/s)
    // still scheduled a render of this subtree each time, even when
    // the second had not changed (playing-only CPU).
    const second = Math.floor(ms / 1000);
    if (second !== shownSecondRef.current) {
      shownSecondRef.current = second;
      setShownSecondMs(ms);
    }
  }, [duration, fillValue]);

  // Re-anchor on every real sample without stepping backwards when the
  // sample is slightly behind what interpolation already painted.
  useEffect(() => {
    const now = monotonicNowMs();
    if (!playbackClockRef) anchorRef.current = reanchorPosition(anchorRef.current, position || 0, now, isPlaying, duration);
    if (!isPlaying && seekPreviewMs == null) paint(position || 0);
  }, [position, isPlaying, duration, seekPreviewMs, paint, playbackClockRef, anchorRef]);

  useEffect(() => {
    if (seekPreviewMs != null) {
      paint(seekPreviewMs);
      return undefined;
    }
    if (!isPlaying) return undefined;
    let frame;
    let lastPaintAt = 0;
    const loop = () => {
      const now = monotonicNowMs();
      if (now - lastPaintAt >= 8) {
        lastPaintAt = now;
        paint(smoothDisplayPosition(displayMsRef.current, anchorRef.current, now, true, duration));
      }
      frame = requestFrame(loop);
    };
    frame = requestFrame(loop);
    return () => cancelFrame(frame);
  }, [isPlaying, seekPreviewMs, duration, paint]);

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
  const adaptiveLayout = getAdaptiveLayout(screenWidth, screenHeight, {platformOS: Platform.OS, isTV: Platform.isTV === true});
  const isTVLayout = adaptiveLayout.playerSideBySide;
  const artworkSize = adaptiveLayout.artworkSize;
  // Maximum height of the control panel over the video: anchored at the
  // bottom, the panel never exceeds the visible area (the queue scrolls/
  // shrinks before the controls leave the screen).
  // No 240px floor: on a short/narrow Windows window the floor
  // made the HUD taller than the screen and its controls
  // unreachable. The HUD never exceeds the visible height
  // (bottom offset 26 + a top margin), however short it is.
  const videoHudMaxHeight = Math.max(0, screenHeight - 52);

  const artworkWidth = artworkSize;
  // Cover frame follows the artwork's real ratio in every layout
  // (Davi 0.1.6Testing: rectangular cover was center-cropped into a
  // square in the Player; Home was normal). Square art keeps a
  // square frame; rectangular art shows whole, never cropped.
  const narrowArtwork = screenWidth < 900;
  const artworkDisplayWidth = narrowArtwork
    ? artworkWidth
    : Math.min(artworkWidth, screenHeight * 0.62 * Math.max(0.4, artworkRatio));
  const artworkBounds = {
    width: artworkDisplayWidth,
    height: artworkDisplayWidth / Math.max(0.4, artworkRatio),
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
  // Explicit route mode, else the track's recorded/clip
  // identity (history clip, OMV playlist slot): never force
  // audio over a selected videoclip (audit items 1, 4-5).
  const initialMediaType = initialMediaTypeForTrack(
    initialTrack, route.params?.initialMediaType);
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
  // No reset to square on track change: resetting resized the
  // cover frame in the middle of the 900 ms LomaMix fade (wide
  // layout, rectangular art). The incoming cover reports its real
  // aspect -- from the preload layer's proof before paint when
  // available, else on load -- and until then the previous frame
  // holds still under the crossfade.
  const [isPlaying, setIsPlaying] = useState(reattaching ? ongoingStatus.isPlaying === true : false);
  const [position, setPosition] = useState(reattaching ? ongoingStatus.position || 0 : 0);
  const [duration, setDuration] = useState(reattaching ? ongoingStatus.duration || 0 : 0);
  const [isLoading, setIsLoading] = useState(false);
  const [queueAdvanceLoad, setQueueAdvanceLoad] = useState(null);
  const [error, setError] = useState(null);
  const [errorDiagnostic, setErrorDiagnostic] = useState(null);
  const [mediaType, setMediaType] = useState(initialMediaType);
  // Clip session breaker mirror for covers: converted tracks
  // settle in audio with the square cover (Davi, 2026-12-29).
  const [clipBreaker, setClipBreaker] = useState(clipBreakerOpen());
  useEffect(() => onClipBreakerChange(setClipBreaker), []);
  // Synchronized lyrics (LRCLIB): { status, key, data }.
  const [lyrics, setLyrics] = useState(null);
  const [nextLyrics, setNextLyrics] = useState(null);
  const nextLyricsRef = useRef(null);
  const [audioTransition, setAudioTransition] = useState(null);
  const nextLyricsClockRef = useRef({ pos: 0, at: monotonicNowMs() });
  const [nextLyricsPositionMs, setNextLyricsPositionMs] = useState(0);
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
  const [playerSettingsMenuVisible, setPlayerSettingsMenuVisible] = useState(false);
  // Mirrored for usePlayerControls: while the menu is open the HUD
  // must not auto-hide (that would turn the lyrics on behind the
  // menu -- Davi 2026-12-26: no lyrics while the menu is open).
  const playerSettingsMenuVisibleRef = useRef(false);
  const [playerLyricsPickerOpen, setPlayerLyricsPickerOpen] = useState(false);
  const playerLyricsPickerOpenRef = useRef(false);
  // Window position of the three-dot button, measured on press so
  // the settings dropdown anchors to it and flips side to stay
  // on screen (Davi 2026-12-26).
  const [playerSettingsAnchor, setPlayerSettingsAnchor] = useState(null);
  const playerSettingsButtonRef = useRef(null);
  // One token per open/remeasure attempt: a measureInWindow
  // callback that arrives after its attempt was superseded
  // (closed, reopened, resized again) must not move or reopen
  // the menu. The container size the anchor was measured at
  // is kept so a resize while open triggers a remeasure.
  const playerSettingsMenuAttemptRef = useRef(0);
  const playerSettingsAnchorDimsRef = useRef(null);
  const openPlayerSettingsMenu = () => {
    const attempt = ++playerSettingsMenuAttemptRef.current;
    playerSettingsMenuVisibleRef.current = true;
    const dims = { width: screenWidth, height: screenHeight };
    let opened = false;
    const open = (anchor) => {
      if (attempt !== playerSettingsMenuAttemptRef.current) return;
      playerSettingsAnchorDimsRef.current = dims;
      setPlayerSettingsAnchor(anchor);
      if (!opened) {
        opened = true;
        setPlayerSettingsMenuVisible(true);
      }
    };
    const node = playerSettingsButtonRef.current;
    if (node && node.measureInWindow) {
      // measureInWindow can simply never call back (unmounted
      // or unmeasured host): open unanchored (the menu's
      // bottom-right fallback) instead of never opening. A
      // late callback still anchors the open menu correctly.
      const timer = setTimeout(() => open(null), 400);
      node.measureInWindow((x, y, width, height) => {
        clearTimeout(timer);
        open([x, y, width, height].every(Number.isFinite) && width > 0
          ? { x, y, width, height } : null);
      });
    } else {
      open(null);
    }
  };
  const closePlayerSettingsMenu = () => {
    // Invalidate any measure still in flight so its callback
    // cannot reopen or re-anchor a closed menu.
    playerSettingsMenuAttemptRef.current += 1;
    // The lyrics picker submodal keeps the hold after the menu
    // itself closes, so auto-lyrics never turn on behind it.
    if (!playerLyricsPickerOpenRef.current) {
      playerSettingsMenuVisibleRef.current = false;
    }
    setPlayerSettingsMenuVisible(false);
  };
  // Resize/F11/rotation while the menu is open moves the
  // three-dot button, but the anchor is a rect measured at
  // open: remeasure it against the new container size (the
  // menu already remeasures its own overlay). If that measure
  // never answers, drop to the unanchored fallback rather
  // than positioning from the stale rect; a late callback
  // re-anchors.
  useEffect(() => {
    if (!playerSettingsMenuVisible) return undefined;
    const dims = playerSettingsAnchorDimsRef.current;
    if (dims && dims.width === screenWidth
      && dims.height === screenHeight) {
      return undefined;
    }
    const attempt = ++playerSettingsMenuAttemptRef.current;
    const timer = setTimeout(() => {
      if (attempt !== playerSettingsMenuAttemptRef.current) return;
      playerSettingsAnchorDimsRef.current = {
        width: screenWidth, height: screenHeight,
      };
      setPlayerSettingsAnchor(null);
    }, 400);
    const node = playerSettingsButtonRef.current;
    if (node && node.measureInWindow) {
      node.measureInWindow((x, y, width, height) => {
        clearTimeout(timer);
        if (attempt !== playerSettingsMenuAttemptRef.current) return;
        playerSettingsAnchorDimsRef.current = {
          width: screenWidth, height: screenHeight,
        };
        setPlayerSettingsAnchor(
          [x, y, width, height].every(Number.isFinite) && width > 0
            ? { x, y, width, height } : null);
      });
    }
    return () => clearTimeout(timer);
  }, [playerSettingsMenuVisible, screenWidth, screenHeight]);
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
  } = usePlayerControls({ isLoadingRef, mediaTypeRef, currentTrackRef, isPlayingRef, isPlaying, playerSettingsMenuVisibleRef });

  // Menu/picker open: only hold the HUD idle timer. Never force
  // the HUD on -- if lyrics mode was active it stays active
  // underneath (the panel is opacity-hidden below, layout
  // intact), and closing the menu reveals the lyrics again
  // immediately instead of after a fresh 3.5 s idle wait. When
  // the HUD was visible, closing re-arms its idle timer (the
  // click-outside that closes the menu fires
  // touchVisibleControls before onClose, and the guard, still
  // true then, blocks that re-arm, hence this).
  const playerSettingsMenuWasOpenRef = useRef(false);
  useEffect(() => {
    if (playerSettingsMenuVisible || playerLyricsPickerOpen) {
      playerSettingsMenuWasOpenRef.current = true;
      clearControlsTimer();
    } else if (playerSettingsMenuWasOpenRef.current) {
      playerSettingsMenuWasOpenRef.current = false;
      if (controlsVisibleRef.current) restartControlsTimer();
    }
  }, [playerSettingsMenuVisible, playerLyricsPickerOpen,
    clearControlsTimer, restartControlsTimer, controlsVisibleRef]);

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
    // Identity is rechecked at resolution time, not captured once:
    // after a crossfade promotion a late answer for the previous
    // track must never repaint its lyrics/cover over the new one.
    const stillDisplayed = () => key === trackKeyOf(currentTrackRef.current);
    const displayed = stillDisplayed();
    // Dedupe only a request that was for the displayed track: a
    // prior non-displayed (prefetch) request for this same track
    // must not swallow the completion-time request, or the new
    // track's lyrics would stay masked as loading.
    if (!options.force && displayed && lyricsQuerySigRef.current === sig) return;
    lyricsQuerySigRef.current = sig;
    const requestId = ++lyricsReqIdRef.current;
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
      if (entry?.lyrics && lyricsReqIdRef.current === requestId && stillDisplayed()) {
        offlineLyrics = entry.lyrics;
        setLyrics({ status: 'ready', key, data: entry.lyrics });
      }
    } catch (_) {}

    const result = await fetchLyricsForTrack(track, {
      force: options.force === true,
      onCover: (cover) => {
        if (lyricsReqIdRef.current === requestId && stillDisplayed() && cover?.url) {
          setEarlyCover({ key, url: cover.url });
        }
      },
    });
    // Response from an old request/song change: never apply.
    if (lyricsReqIdRef.current !== requestId || !stillDisplayed()) return;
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

  // Next track lyrics ready before the fade: fetch upcoming[0]
  // (cache/prefetch join) into separate state, never current.
  const upcomingTrack = queue?.[queueIndex + 1] || null;
  const upcomingKey = trackKeyOf(upcomingTrack);
  useEffect(() => {
    if (!upcomingTrack || !upcomingKey) return undefined;
    let alive = true;
    fetchLyricsForTrack(upcomingTrack).then((result) => {
      if (!alive) return;
      const value = result?.ok
        ? { status: 'ready', key: upcomingKey, data: result.data }
        : { status: 'unavailable', key: upcomingKey, data: null };
      nextLyricsRef.current = value; setNextLyrics(value);
    }).catch(() => {});
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [upcomingKey]);

  // Next lyrics clock during crossfade: entry + elapsed playing,
  // re-anchored so karaoke interpolation never caps/freezes.
  const transitionActive = audioTransition?.state === 'crossfading';
  useEffect(() => {
    if (!transitionActive) return undefined;
    const entryMs = Math.round((audioTransition.plan?.entrySeconds || 0) * 1000);
    const startedAt = audioTransition.startedAtMs || Date.now();
    let accumulated = Math.max(0, Date.now() - startedAt);
    let lastTick = Date.now();
    const publish = () => {
      const pos = entryMs + accumulated;
      nextLyricsClockRef.current = { pos, at: monotonicNowMs() };
      setNextLyricsPositionMs(pos);
    };
    publish();
    const timer = setInterval(() => {
      const now = Date.now();
      if (isPlayingRef.current) accumulated += now - lastTick;
      lastTick = now; publish();
    }, 250);
    return () => clearInterval(timer);
  }, [transitionActive, audioTransition?.startedAtMs, audioTransition?.plan?.entrySeconds]);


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
    if (event.displayChanged) getPlayerPreferences().then(settings => setLyricsDisplay(settings.lyricsDisplay)).catch(error => logEvent('LYRICS', 'Aparência indisponível', { level: 'warn', detail: { error: error.message } }));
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
    restartOrResumeCurrent,
    cancelPendingFlipForUnmount,
    getDesiredMediaType,
    setDesiredMediaType,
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
    reprepareAudioTransitionAfterSeek,
    instrumentalMode,
    toggleInstrumental,
    prepareInstrumentalWindow,
    isTransitionActive,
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
    setQueueAdvanceLoad,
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
    onTrackSelected: (track) => {
      const key = trackKeyOf(track);
      if (nextLyricsRef.current?.key === key && nextLyricsRef.current.status === 'ready') {
        setLyrics(nextLyricsRef.current);
      }
      return requestLyrics(track);
    },
    onAudioTransitionState: setAudioTransition,
  });
  // Instrumental version searched on Player entry (current
  // track always; next too while the mode is on), after the
  // load settles so it never cancels the playing extraction.
  useEffect(() => {
    if (!isLoading && currentTrack) prepareInstrumentalWindow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoading, currentTrack?.uri, upcomingKey, instrumentalMode]);

  playQueueTrackRef.current = playQueueTrack;
  mediaTypeChangeRef.current = handleMediaTypeChange;






  // Status handler (global audio and local video). Normalizes both formats
  // and applies the bounded recovery on HTTP 403.
  useEffect(() => {
    global.__playerControls = {
      togglePlayPause,
      next,
      previous,
      // Keyboard escape hatch (Windows V): flip audio<->clip
      // at any moment, even if the HUD failed to appear.
      flipMediaType: () => mediaTypeChangeRef.current?.(
        mediaTypeRef.current === 'video' ? 'audio' : 'video'),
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
        // Attribution must survive this normalization: dropping
        // mediaType/errorCode left an audio-engine sample
        // anonymous, so the shared handler could read it as the
        // current (video) mode's failure and reload the audio
        // in a loop (0.4.41). This channel is audio-only.
        errorCode: status.errorCode || null,
        mediaType: 'audio',
        diagnostic: status.diagnostic,
        transition: status.transition || null,
        transitionState: status.transitionState || null,
        transitionEvent: status.transitionEvent || null,
        isTransitioning: status.isTransitioning === true,
        transitionCompleted: status.transitionCompleted === true,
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
      // Sticky mode intent survives leaving/returning (item 73):
      // presentation is audio outside, intent may still be video.
      if (saved?.mediaType) setDesiredMediaType(saved.mediaType);
      queueMetaRef.current.generation += 1;
      beginIdentification(existingTrack);
      if (savedAt < 0 && queueAt < 0 && !isPlaylistQueue) rebuildQueueAround(existingTrack, 1, { preserveFuture: true });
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
      // The queue's declared source (artist/playlist/...) is
      // part of its identity: label and radio behaviour key
      // on it, so it must land in both meta and state.
      queueMetaRef.current.radioSource = route.params?.queueSource
        || (initialQueue.length ? 'playlist' : '');
      setQueueSource(queueMetaRef.current.radioSource);
      const kickOff = async () => {
        const queueBuild = initialQueue.length ? Promise.resolve() : rebuildQueueAround(initialTrack, 1, { preserveFuture: true });
        await loadAndPlay(initialTrack, initialMediaType, { directVideo: initialMediaType === 'video' && isDirectClipTrack(initialTrack), explicitMediaType: true });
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
      const savedElse = restorePlayerQueueSession({
        profileId: getActiveProfileId(), trackUri: existingTrack.uri });
      const savedElseAt = savedElse
        ? savedElse.queue.findIndex((item) => sameTrack(item, existingTrack)) : -1;
      const elseQueue = savedElseAt >= 0 ? savedElse.queue : [existingTrack];
      const elseIndex = savedElseAt >= 0 ? savedElseAt : 0;
      setQueue(elseQueue);
      setQueueIndex(elseIndex);
      queueRef.current = elseQueue;
      queueIndexRef.current = elseIndex;
      playlistQueueRef.current = savedElseAt >= 0
        ? savedElse.isPlaylistQueue : playlistQueueRef.current;
      if (savedElse?.mediaType) setDesiredMediaType(savedElse.mediaType);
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
      // Leaving mid-flip cancels the pending clip load instead
      // of letting it stop/restart audio detached (item 89).
      const flipCancelled = cancelPendingFlipForUnmount();
      if (!flipCancelled && mediaTypeRef.current === 'video') {
        // Video is tied to this screen; return to aligned audio so
        // the miniplayer/autoplay keep a live engine outside.
        // Intent stays video for the return/advance (item 73).
        mediaTypeChangeRef.current?.('audio', { preserveIntent: true });
      } else if (!flipCancelled && videoRef.current) {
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

  // Route params while Player already exists in the stack
  // (item 80): navigate() merges params into the mounted
  // screen instead of remounting, so a new selection must be
  // applied here or the old track keeps playing. Reattach
  // params (now-playing bar) and unchanged selections are
  // ignored; a different track/mode/queue loads explicitly.
  const handledRouteParamsRef = useRef(route.params);
  useEffect(() => {
    if (handledRouteParamsRef.current === route.params) return;
    handledRouteParamsRef.current = route.params;
    const params = route.params || {};
    const track = params.track || null;
    const current = currentTrackRef.current;
    // Reattach to the track that is actually current (now-playing
    // bar): never a new selection, even if merged params still
    // carry the stale seed track/queue from session start --
    // reloading that seed restarted the old song.
    if (params.reattachTrackUri && current?.uri === params.reattachTrackUri) return;
    if (!track) return;
    const mode = initialMediaTypeForTrack(track, params.initialMediaType);
    const queue = Array.isArray(params.queue)
      ? params.queue.filter(Boolean) : null;
    const sameSelection = current && sameTrack(track, current);
    if (sameSelection && params.reattachTrackUri
        && current.uri === params.reattachTrackUri) return;
    // Explicit re-selection of the track already current, in
    // the mode already presenting, with no new queue: restart
    // it if playing/ended, resume it if paused -- never a
    // silent no-op that leaves a paused/ended track dead.
    if (sameSelection && mode === mediaTypeRef.current && !queue) {
      void restartOrResumeCurrent();
      return;
    }
    const index = queue?.length
      ? Math.min(Math.max(0, Number(params.initialIndex) || 0),
        queue.length - 1)
      : 0;
    const seedQueue = queue?.length ? queue : [track];
    // Snapshot the session being replaced: a selection that
    // fails outright reverts queue/index/meta/identity to it
    // instead of persisting the failed track as current.
    const previous = {
      queue: queueRef.current,
      queueIndex: queueIndexRef.current,
      isPlaylistQueue: playlistQueueRef.current,
      seedKey: queueMetaRef.current.seedKey,
      seedTrack: queueMetaRef.current.seedTrack,
      radioSource: queueMetaRef.current.radioSource,
      queueSource: queueMetaRef.current.radioSource,
      track: current,
      mediaType: mediaTypeRef.current,
    };
    setQueue(seedQueue);
    setQueueIndex(index);
    queueRef.current = seedQueue;
    queueIndexRef.current = index;
    playlistQueueRef.current = Boolean(queue?.length);
    queueMetaRef.current.seedKey = trackIdentityKey(track) || track.uri || null;
    queueMetaRef.current.seedTrack = track;
    queueMetaRef.current.radioSource = params.queueSource
      || (queue?.length ? 'playlist' : '');
    setQueueSource(queueMetaRef.current.radioSource);
    queueMetaRef.current.generation += 1;
    currentTrackRef.current = track;
    setCurrentTrack(track);
    (async () => {
      const build = queue?.length
        ? Promise.resolve()
        : rebuildQueueAround(track, 1, { preserveFuture: true });
      const result = await loadAndPlay(track, mode, {
        directVideo: mode === 'video' && isDirectClipTrack(track),
        explicitMediaType: true,
        autoplay: true,
        newPlayInstance: true,
      });
      const failedOutright = result?.success === false
        && ['load-failed', 'video-and-audio-failed',
          'instrumental-and-original-failed'].includes(result.reason);
      if (failedOutright && previous.track
          && handledRouteParamsRef.current === params
          && currentTrackRef.current
          && sameTrack(currentTrackRef.current, track)) {
        setQueue(previous.queue);
        setQueueIndex(previous.queueIndex);
        queueRef.current = previous.queue;
        queueIndexRef.current = previous.queueIndex;
        playlistQueueRef.current = previous.isPlaylistQueue;
        queueMetaRef.current.seedKey = previous.seedKey;
        queueMetaRef.current.seedTrack = previous.seedTrack;
        queueMetaRef.current.radioSource = previous.radioSource;
        setQueueSource(previous.queueSource);
        queueMetaRef.current.generation += 1;
        currentTrackRef.current = previous.track;
        setCurrentTrack(previous.track);
        requestLyrics(previous.track);
        // Engine truth, as in loadQueueTrack's revert: only a
        // previous track still loaded keeps playing state.
        const engineTrack = getCurrentTrack();
        const engineStatus = getPlaybackStatus();
        const previousStillLoaded = engineStatus?.isLoaded === true
          && engineTrack?.uri
          && engineTrack.uri === previous.track.uri;
        setVideoSource(null);
        mediaTypeRef.current = 'audio';
        setMediaType('audio');
        if (previousStillLoaded) {
          isPlayingRef.current = engineStatus.isPlaying === true;
          setIsPlaying(engineStatus.isPlaying === true);
          positionRef.current = engineStatus.position || 0;
          setPosition(engineStatus.position || 0);
          if (engineStatus.duration > 0) {
            setDuration(engineStatus.duration);
          }
        } else {
          isPlayingRef.current = false;
          setIsPlaying(false);
          positionRef.current = 0;
          setPosition(0);
        }
        logEvent('PLAYER', 'Seleção falhou; sessão anterior revertida', {
          level: 'warn', detail: { reason: result.reason },
        });
        return;
      }
      await build;
      scheduleQueuePrefetch();
    })().catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.params]);

  // Sticky video intent + counterpart arriving late: the
  // advance fell back to audio only because no clip was known
  // yet; when the pair lands for the CURRENT slot, present
  // the clip (aligned flip) instead of stranding the intent
  // until the next track. Only on the absent -> present
  // transition for this slot: a counterpart that was already
  // there (and a flip already failed, or the user chose
  // audio) never re-flips in a loop.
  const counterpartSeenRef = useRef({ key: null, had: false });
  useEffect(() => {
    const slot = queue?.[queueIndex] || null;
    const track = currentTrackRef.current;
    if (!track) return;
    const key = `${queueIndex}:${track.videoId || track.id || track.uri}`;
    const hadCounterpart = Boolean(track.counterpart
      || (slot && sameTrack(slot, track) && slot.counterpart));
    const seen = counterpartSeenRef.current;
    if (seen.key !== key) {
      counterpartSeenRef.current = { key, had: hadCounterpart };
      return;
    }
    if (!hadCounterpart || seen.had) {
      seen.had = hadCounterpart;
      return;
    }
    // Transient blockers do not consume the arrival: the
    // effect re-runs when loading settles and flips then.
    if (isLoadingRef.current || modeSwitchingRef.current) return;
    seen.had = true;
    if (getDesiredMediaType() !== 'video'
        || mediaTypeRef.current !== 'audio'
        || instrumentalMode) return;
    // Attach the slot's pair to the playing copy first so the
    // flip resolves the counterpart without a search.
    if (!track.counterpart && slot?.counterpart) {
      const merged = { ...track, counterpart: slot.counterpart };
      currentTrackRef.current = merged;
      setCurrentTrack(merged);
    }
    void handleMediaTypeChange('video', { preserveIntent: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentTrack, queue, queueIndex, mediaType, isLoading,
    instrumentalMode]);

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

  // Add-to-playlist lives only in the three-dot menu (Davi
  // 2026-12-26); no standalone playlist button in the Player.
  const addToPlaylistControl = (
    <>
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
    {/* Vertical three-dot menu (like YouTube): player settings
        moved out of Profile -- lyrics, LomaMix lead, audio
        transition. Android D-pad focusable like its neighbors;
        Windows mouse/touch (no focus there). */}
    <Focusable
      id="player-settings-menu-button"
      group="player"
      order={5.5}
      {...scrollProps}
      onPress={openPlayerSettingsMenu}
    >
      <TouchableOpacity
        ref={playerSettingsButtonRef}
        focusable={false}
        onPress={openPlayerSettingsMenu}
        style={styles.muteButton}
        accessibilityLabel="Configurações do player"
      >
        <Text style={styles.muteButtonText}>⋮</Text>
      </TouchableOpacity>
    </Focusable>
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
  // "Preparando URL" only while the URL is really being extracted.
  // With a prefetched URL ready, isLoading is just the native player
  // opening the stream -- showing the preparing text then made Davi
  // read a ready advance as re-extraction (0.1.6Testing).
  const preparingUrl = shouldShowPreparingUrl({
    isLoading,
    prefetchedReady: !!getPrefetchedStream(
      currentTrack, mediaType === 'video' ? 'video' : 'audio'),
    queueAdvance: queueAdvanceLoad?.queueAdvance === true,
    transitionMode: queueAdvanceLoad?.transitionMode || null,
    mediaType,
  });
  const playerSettingsMenu = (
    <PlayerSettingsMenu
      visible={playerSettingsMenuVisible}
      anchor={playerSettingsAnchor}
      track={currentTrack}
      onClose={closePlayerSettingsMenu}
      onAddToPlaylist={openAddToPlaylist}
      instrumentalMode={instrumentalMode}
      onToggleInstrumental={toggleInstrumental}
      onLyricsPickerChange={(open) => {
        playerLyricsPickerOpenRef.current = open;
        playerSettingsMenuVisibleRef.current = open
          || playerSettingsMenuVisible;
        setPlayerLyricsPickerOpen(open);
      }}
    />
  );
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
      scrollEnabled={!playerSettingsMenuVisible && !playerLyricsPickerOpen && !showAddToPlaylist && !showMusicPreferences}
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
  // Cover follows the SETTLED mode (Davi, 2026-12-29): a clip
  // track that fell back to audio shows the square studio
  // cover, not the rectangular clip thumbnail it carried in.
  const settledCoverUrl = currentTrack
    ? settledArtworkUrl(currentTrack, mediaType) : null;
  const displayTrack = currentTrack && (offlineCoverUrl || hiResCoverUrl
      || (settledCoverUrl && settledCoverUrl !== currentTrack.artworkUrl))
    ? {
      ...currentTrack,
      artworkUrl: hiResCoverUrl || offlineCoverUrl || settledCoverUrl,
      artworkFallbackUrl: currentTrack.artworkUrl,
    }
    : currentTrack;
  // Next track preview cover: converted by the breaker it
  // settles in audio, so its cover is the square one too.
  const nextDisplayTrack = upcomingQueue[0]
    ? (clipBreaker
      ? {
        ...upcomingQueue[0],
        artworkUrl: settledArtworkUrl(upcomingQueue[0], 'audio')
          || upcomingQueue[0].artworkUrl,
        artworkFallbackUrl: upcomingQueue[0].artworkUrl,
      }
      : upcomingQueue[0])
    : null;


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
    currentTrack?.artist, currentTrack?.artworkUrl, displayTrack?.artworkUrl,
    mediaType, isPlaying, duration,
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
      insertQueueTrack: (track, position) => {
        const status = getPlaybackStatus();
        if (!track || !queueRef.current.length) return null;
        if (status.isLoaded !== true) return { error: 'not-loaded' };
        const queue = [...queueRef.current];
        // A sounding Crossfade already owns the next slot: never
        // cut it. The inserted track goes right after that pair.
        const deferred = position === 'next' && isTransitionActive();
        const at = position === 'next'
          ? Math.min(queueIndexRef.current + (deferred ? 2 : 1), queue.length)
          : queue.length;
        queue.splice(at, 0, track);
        queueRef.current = queue;
        setQueue(queue);
        scheduleQueuePrefetch();
        // Invalidate any pair prepared for the old next track and
        // prepare the inserted one; if its stream is not extracted
        // yet this cancels the stale pair and prefetch-change
        // re-prepares when ready. Crossfade curve untouched.
        if (at === queueIndexRef.current + 1) {
          void reprepareAudioTransitionAfterSeek().catch(() => {});
        }
        return { insertedAt: at, deferred };
      },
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
            mediaType: getStickyMediaType(),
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

  // Videoclip availability for the flip button (Davi's rule,
  // 2026-12-20): only the official counterpart YouTube Music
  // delivered with the slot shows the button. No counterpart --
  // no session, playlist, plain search -- means no button and no
  // background clip search/probe of any kind. The queue slot may
  // carry the counterpart before the playing track copy does, so
  // the button reads the slot too (same merge the flip performs).
  const queueSlot = queue?.[queueIndex];
  const toggleTrack = currentTrack && !currentTrack.counterpart
    && queueSlot?.counterpart && sameTrack(queueSlot, currentTrack)
    ? { ...currentTrack, counterpart: queueSlot.counterpart }
    : currentTrack;
  const showMediaToggle = clipToggleVisible(toggleTrack, mediaType);

  const showNextLyrics = transitionActive && nextLyrics?.status === 'ready'
    && nextLyrics.key === upcomingKey && nextLyrics.key !== lyricsKeyNow;
  // Lyrics hide behind the menu/picker by opacity only: the
  // panel stays mounted at its exact layout size, so opening
  // the menu never shifts the cover/panel (no layout flash,
  // karaoke scroll state kept) and closing it brings the
  // lyrics back in the same frame.
  const lyricsHiddenByMenu = playerSettingsMenuVisible
    || playerLyricsPickerOpen;
  const autoLyrics = (
    <View
      pointerEvents={lyricsHiddenByMenu ? 'none' : 'auto'}
      style={{opacity: lyricsHiddenByMenu ? 0 : 1}}>
    <PlayerLyricsPanel
      key={lyricsKeyNow || 'current'}
      height={showNextLyrics ? adaptiveLayout.lyricsHeight * 0.6 : adaptiveLayout.lyricsHeight}
      lyricsKey={lyricsKeyNow}
      lyricsData={lyricsDataNow}
      lyricsStatus={lyricsStatusNow}
      positionMs={lyricsPositionMs}
      playbackClockRef={lyricsClockRef}
      isPlaying={lyricsIsPlaying}
      lyricsDisplay={lyricsDisplay}
      lyricsViewRef={lyricsViewRef}
      onRetry={() => requestLyrics(currentTrack, { force: true })}
      onFocus={() => touchVisibleControls('focus')}
    />
    {showNextLyrics && (
      <PlayerLyricsPanel
        key={nextLyrics.key}
        interactive={false}
        height={adaptiveLayout.lyricsHeight * 0.36}
        lyricsKey={nextLyrics.key}
        lyricsData={nextLyrics.data}
        lyricsStatus="ready"
        positionMs={nextLyricsPositionMs}
        playbackClockRef={nextLyricsClockRef}
        isPlaying={isPlaying}
        lyricsDisplay={lyricsDisplay}
        lyricsViewRef={null}
        onRetry={null}
        onFocus={null}
      />
    )}
    </View>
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
    height: effectiveArtworkWidth / Math.max(0.4, artworkRatio),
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
        onTouchSeek={handleBarTouchSeek}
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
        playerSettingsMenu={playerSettingsMenu}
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
      nextTrack={nextDisplayTrack}
      transitionClockRef={playbackClockRef}
      transitionDurationMs={duration}
      transitionPlaying={isPlaying && mediaType === 'audio'}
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
      preparingUrl={preparingUrl}
      touchVisibleControls={touchVisibleControls}
      scrollProps={scrollProps}
      addToPlaylistControl={addToPlaylistControl}
      musicPreferencesControl={musicPreferencesControl}
      queueContent={queueContent}
      playbackErrorPanel={playbackErrorPanel}
      preferencesModal={preferencesModal}
      playerSettingsMenu={playerSettingsMenu}
      menuOpen={playerSettingsMenuVisible || playerLyricsPickerOpen || showAddToPlaylist || showMusicPreferences}
      showAddToPlaylist={showAddToPlaylist}
      closeAddToPlaylist={closeAddToPlaylist}
      autoLyrics={autoLyrics}
      navigation={navigation}
    />
    </View>
  );
}

