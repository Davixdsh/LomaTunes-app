import React, { useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Animated,
} from 'react-native';
import ArtistNameLink from '../../../LomaTunes-app-for-Android/src/components/ArtistNameLink';
import { Video } from 'expo-av';

import PlayerControls from '../../../LomaTunes-app-for-Android/src/components/PlayerControls';
import AddToPlaylistModal from '../../../LomaTunes-app-for-Android/src/components/AddToPlaylistModal';
import styles from '../../../LomaTunes-app-for-Android/src/screens/player/Player.styles';
import PlayerVideoLoadingOverlay from '../../../LomaTunes-app-for-Android/src/screens/player/PlayerVideoLoadingOverlay';
import { nativeDiagnostics, videoErrorPayload, errorNotificationKey } from './playerLogic.cjs';
import { createBufferingOverlayTracker, trackForPlaylistSave } from '../../../LomaTunes-app-for-Android/src/utils/playbackMode';

/**
 * Windows adaptation of the shared Android video player view: identical
 * structure, components, styles and behaviour (native video surface + HUD
 * with queue, track info and controls). Only the layering is made explicit
 * for React Native Windows Fabric/Composition, mirroring the audio view fix:
 * the absolutely positioned video surface must stay BEHIND the HUD and the
 * modals. Without this the surface can paint over the HUD on Windows
 * (controls present in the accessibility tree but invisible), even though
 * sibling order alone is enough on Android.
 */
export default function PlayerVideoView({
  videoSource,
  videoRef,
  pendingVideoLoadRef,
  loadGenerationRef,
  statusHandlerRef,
  controlsVisible,
  controlsVisibleRef,
  showControls,
  hudOpacity,
  videoHudMaxHeight,
  screenHeight,
  currentTrack,
  playbackErrorPanel,
  upcomingQueue,
  videoQueueList,
  readiness,
  progressBar,
  isPlaying,
  togglePlayPause,
  next,
  previous,
  handleMediaTypeChange,
  showMediaToggle,
  mediaType,
  isLoading,
  touchVisibleControls,
  addToPlaylistControl,
  musicPreferencesControl,
  preferencesModal,
  playerSettingsMenu,
  showAddToPlaylist,
  closeAddToPlaylist,
  autoLyrics,
  navigation,
}) {
  // Cover/lyrics/loading until the first frame is ready for
  // display; the empty WebView2 surface (the grey screen Davi
  // saw while the clip could not play) loads underneath and is
  // only revealed by the native first-frame signal. Buffering
  // after that brings the same overlay back instead of a
  // frozen/grey surface. Reset is synchronous during render:
  // a useEffect reset painted one commit of the new clip with
  // the previous clip's firstFrameReady=true (no overlay).
  const [firstFrameReady, setFirstFrameReady] = useState(false);
  const [surfaceVisible, setSurfaceVisible] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [bufferProgress, setBufferProgress] = useState(null);
  const overlayTrackerRef = useRef(null);
  if (!overlayTrackerRef.current) {
    overlayTrackerRef.current = createBufferingOverlayTracker();
  }
  const mouseMoveAtRef = useRef(0);
  const overlayTimerRef = useRef(null);
  const lastOverlayStatusRef = useRef(null);
  useEffect(() => () => {
    if (overlayTimerRef.current) clearTimeout(overlayTimerRef.current);
  }, []);
  const lastMouseActivityRef = useRef(null);
  const errorNotifiedKeyRef = useRef('');
  const [seenGeneration, setSeenGeneration] = useState(videoSource.loadGeneration);
  if (seenGeneration !== videoSource.loadGeneration) {
    setSeenGeneration(videoSource.loadGeneration);
    setFirstFrameReady(false);
    setSurfaceVisible(false);
    setBuffering(false);
    setBufferProgress(null);
    overlayTrackerRef.current.reset();
    errorNotifiedKeyRef.current = '';
    lastMouseActivityRef.current = null;
  }
  const generation = videoSource.loadGeneration;
  // A late callback from the previous clip must not reveal this
  // clip's surface, flip its buffering overlay, settle its load
  // gate or report an error into its status handler.
  const isCurrentGeneration = () =>
    generation === loadGenerationRef.current;
  // Bounded buffering overlay (item 82): progress-aware, never
  // an opaque spinner forever over a playing clip.
  const noteOverlayStatus = (status) => {
    lastOverlayStatusRef.current = status;
    const decision = overlayTrackerRef.current.note({
      firstFrame: status?.firstFrameReady === true,
      isBuffering: status?.isBuffering === true && !status?.error,
      positionMs: status?.positionMillis || 0,
      nowMs: Date.now(),
    });
    setBuffering(decision.visible && decision.reason === 'buffering');
    const playable = Number(status?.playableDurationMillis) || 0;
    const total = Number(status?.durationMillis) || 0;
    setBufferProgress(playable > 0 && total > 0
      ? Math.round((playable / total) * 100) : null);
    // Re-note at the grace/bound deadline even if the stalled
    // player stops sending samples: the overlay must appear
    // after the grace and must not stay opaque past its bound.
    if (overlayTimerRef.current) clearTimeout(overlayTimerRef.current);
    overlayTimerRef.current = null;
    if (decision.retryAfterMs) {
      const notedGeneration = generation;
      overlayTimerRef.current = setTimeout(() => {
        overlayTimerRef.current = null;
        if (notedGeneration !== loadGenerationRef.current) return;
        noteOverlayStatus(lastOverlayStatusRef.current);
      }, decision.retryAfterMs);
    }
    return decision;
  };
  // HUD wakes on mouse movement in video (brief section 7);
  // throttled so pointer motion cannot render-storm. Cursor
  // hides with the HUD via the container style below.
  // onMouseMove alone is NOT a reliable channel on RNW: the
  // native WebView2 island covers the surface and swallows
  // pointer input, and View may not deliver mouse-move at
  // all. Three channels feed the same wake, whichever the
  // host actually provides:
  //  1. the native status mouse-activity field (the island /
  //     window reports movement; status emits carry it),
  //  2. onPointerMove/onMouseMove on the container (RNW
  //     pointer events over the HUD/letterbox area),
  //  3. a document mousemove listener where a DOM exists.
  const onMouseMove = () => {
    const now = Date.now();
    if (now - mouseMoveAtRef.current < 250) return;
    mouseMoveAtRef.current = now;
    if (!controlsVisibleRef.current) showControls();
    else touchVisibleControls();
  };
  const mouseMoveRef = useRef(onMouseMove);
  mouseMoveRef.current = onMouseMove;
  useEffect(() => {
    if (typeof document === 'undefined'
        || typeof document.addEventListener !== 'function') {
      return undefined;
    }
    const wake = () => mouseMoveRef.current();
    document.addEventListener('mousemove', wake);
    document.addEventListener('pointermove', wake);
    return () => {
      document.removeEventListener('mousemove', wake);
      document.removeEventListener('pointermove', wake);
    };
  }, []);
  // Native status channel: a changed mouse-activity timestamp
  // (or an explicit activity flag on the emit) is movement
  // over the clip surface itself, where no RN pointer event
  // can reach. The first sample only seeds the baseline --
  // a stale timestamp from before this clip must not wake
  // the HUD on load.
  const noteMouseActivity = (status) => {
    if (!status || typeof status !== 'object') return;
    if (status.mouseActivity === true || status.mouseMoved === true) {
      onMouseMove();
      return;
    }
    const activity = status.mouseActivityMs
      ?? status.lastMouseActivityMs
      ?? status.mouseMovedAtMs
      ?? null;
    if (activity == null || !Number.isFinite(Number(activity))) return;
    const value = Number(activity);
    if (lastMouseActivityRef.current === null) {
      lastMouseActivityRef.current = value;
      return;
    }
    if (value !== lastMouseActivityRef.current) {
      lastMouseActivityRef.current = value;
      if (value > 0) onMouseMove();
    }
  };
  // One failure, one report: onPlaybackStatusUpdate(error) and
  // onError describe the same failure; reporting both rejected
  // the gate and then re-entered the status handler after the
  // gate cleared, driving recovery/diagnostics twice. A loaded
  // status re-arms it for a later distinct failure.
  const reportError = (error) => {
    const failure = videoErrorPayload(error);
    const key = `${generation}|${errorNotificationKey(failure)}`;
    if (key === errorNotifiedKeyRef.current) return;
    errorNotifiedKeyRef.current = key;
    setBuffering(false);
    const pending = pendingVideoLoadRef.current;
    if (pending?.generation === generation) {
      pending.reject(failure);
    } else if (!pending && isCurrentGeneration()) {
      statusHandlerRef.current({
        isLoaded: false, isPlaying: false, isBuffering: false,
        mediaType: 'video', generation,
        error: failure.message,
        errorCode: failure.code,
        code: failure.code,
        httpStatus: failure.httpStatus,
        diagnostic: failure.diagnostic,
        stage: failure.stage,
        nativeLog: failure.nativeLog,
        ...nativeDiagnostics(failure),
      });
    }
  };
  return (
    <View
      style={[styles.videoContainer,
        !controlsVisible && { cursor: 'none' }]}
      onTouchStart={touchVisibleControls}
      onTouchEnd={() => { if (!controlsVisibleRef.current) showControls(); }}
      onPointerMove={onMouseMove}
      onMouseMove={onMouseMove}>
      <Video
        key={videoSource.loadGeneration}
        ref={videoRef}
        source={videoSource}
        style={layerStyles.surface}
        shouldPlay={false}
        positionMillis={videoSource.initialPositionMillis || 0}
        useNativeControls={false}
        resizeMode="contain"
        // Same 50ms progress interval Android passes: the karaoke/
        // progress anchor is fed from these samples.
        progressUpdateIntervalMillis={50}
        onReadyForDisplay={() => {
          if (!isCurrentGeneration()) return;
          setFirstFrameReady(true);
          overlayTrackerRef.current.note({
            firstFrame: true, nowMs: Date.now(),
          });
          const pending = pendingVideoLoadRef.current;
          if (pending?.generation === generation) {
            pending.noteFirstFrame?.({ firstFrameReady: true }, generation);
          }
        }}
        onLoad={status => {
          if (!isCurrentGeneration()) return;
          // isLoaded+error (not playing) is a refusal, never
          // a loaded success for the gate.
          if ((status?.error || status?.errorCode)
              && status?.isPlaying !== true) {
            reportError(status);
            return;
          }
          errorNotifiedKeyRef.current = '';
          if (status?.firstFrameReady) setFirstFrameReady(true);
          if (status?.surfaceVisible) setSurfaceVisible(true);
          noteOverlayStatus(status);
          noteMouseActivity(status);
          const pending = pendingVideoLoadRef.current;
          if (pending?.generation === generation) {
            pending.noteLoaded?.(status, generation);
          }
        }}
        onError={error => {
          if (isCurrentGeneration()) reportError(error);
        }}
        onPlaybackStatusUpdate={status => {
          if (!isCurrentGeneration()) return;
          // Only a clean loaded sample re-arms error reporting:
          // isLoaded+error must not clear the dedupe key and
          // then report the same failure again below.
          if (status?.isLoaded && !status?.error
              && !status?.errorCode) {
            errorNotifiedKeyRef.current = '';
          }
          // Reveal only on the first-frame signal (or
          // onReadyForDisplay above): loaded+playing can be
          // audible over a frameless grey surface, which is
          // exactly what must stay covered.
          if (status?.firstFrameReady) setFirstFrameReady(true);
          if (status?.surfaceVisible) setSurfaceVisible(true);
          noteOverlayStatus(status);
          // Before the pending-load early return: mouse
          // movement wakes the HUD even while the clip loads.
          noteMouseActivity(status);
          const pending = pendingVideoLoadRef.current;
          if (pending?.generation === generation) {
            if ((status.error || status.errorCode)
                && status.isPlaying !== true) {
              reportError(status);
              return;
            }
            if (status.isLoaded) pending.noteLoaded?.(status, generation);
            if (status.firstFrameReady) {
              pending.noteFirstFrame?.(status, generation);
            }
            return;
          }
          if (!pending) statusHandlerRef.current(status);
        }}
      />
      {(!firstFrameReady || !surfaceVisible || buffering) && (
        <PlayerVideoLoadingOverlay
          currentTrack={currentTrack}
          autoLyrics={autoLyrics}
          buffering={buffering}
          progressPercent={bufferProgress}
        />
      )}
      {controlsVisible && (
          <Animated.View style={[styles.videoHud, layerStyles.hud, { opacity: hudOpacity, maxHeight: videoHudMaxHeight }]}>
            {/* Flexible area (top of the panel): the queue scrolls/shrinks when the
                screen is short; the fixed controls below never leave the screen. */}
            {(playbackErrorPanel || upcomingQueue.length > 0) && (
              <View style={styles.videoQueueArea}>
                {playbackErrorPanel || videoQueueList}
              </View>
            )}
            {screenHeight >= 470 && (
              <View style={styles.videoTrackInfo}>
                <Text style={styles.videoTitle} numberOfLines={1}>{currentTrack?.title || '—'}</Text>
                <ArtistNameLink track={currentTrack} navigation={navigation} style={styles.videoArtist} fallback="Desconhecido" focusId="player-video-artist-name" onFocus={touchVisibleControls} />
              </View>
            )}
            {readiness}
              {progressBar}
            <PlayerControls
              isPlaying={isPlaying}
              onBack={() => navigation.goBack()}
              onPlayPause={togglePlayPause}
              onNext={next}
              onPrevious={previous}
              onMediaTypeChange={handleMediaTypeChange}
                showMediaToggle={showMediaToggle}
              mediaType={mediaType}
              isLoading={isLoading}
              compact
              onInteraction={touchVisibleControls}
            />
            <View style={[styles.bottomControls, styles.bottomControlsVideo]}>
              {addToPlaylistControl}
              {musicPreferencesControl}
            </View>
          </Animated.View>
      )}
      {/* Modals render their own absolute overlay only when visible; an
          always-mounted full-screen wrapper here painted as a gray
          layer over the video surface on RNW Composition. */}
      {preferencesModal}
      {playerSettingsMenu}
      <AddToPlaylistModal
        visible={showAddToPlaylist}
        track={trackForPlaylistSave(currentTrack, 'video',
          videoSource.counterpartVideoId
          || videoSource.trackId || null)}
        onClose={closeAddToPlaylist}
      />
    </View>
  );
}

const layerStyles = StyleSheet.create({
  // Explicit stacking for RNW Composition: video surface behind, HUD in
  // front, modals on top, regardless of absolute positioning.
  // No elevation: on RNW Composition it creates a separate opaque
  // shadow layer that can paint gray over the island surface.
  // Explicit absolute + 100%x100%, not absoluteFillObject
  // (top/left/bottom/right 0): Davi's 0.5.3 log had the native
  // surface frame at 1366x0, i.e. the Fabric component measured
  // with height 0 under the fill insets. Percentage size against
  // the flex:1 videoContainer gives Yoga a real height to hand
  // the native component.
  // zIndex 1: above the container backdrop, below the loading
  // overlay (2) and HUD (3). Davi 2026-12-29: clip loaded with
  // firstFrameReady but grey on screen -- the surface must
  // never sit behind an opaque sibling layer.
  surface: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: '100%',
    height: '100%',
    zIndex: 1,
  },
  hud: {zIndex: 3},
  modals: {zIndex: 4},
});
