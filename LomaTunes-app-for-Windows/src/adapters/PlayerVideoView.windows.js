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
  onTouchSeek,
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
  // Frozen-frame watchdog (heartbeat): playing with no new
  // presented frame for >2.5s is a dead/grey surface even when
  // audio/position advance -- the overlay returns instead of
  // leaving a frozen/grey rectangle with no explanation.
  const [frameFrozen, setFrameFrozen] = useState(false);
  const heartbeatRef = useRef({frames: -1, mediaTimeMs: -1, atMs: 0,
    playing: false, firstFrame: false});
  const frozenTimerRef = useRef(null);
  const [bufferProgress, setBufferProgress] = useState(null);
  const overlayTrackerRef = useRef(null);
  if (!overlayTrackerRef.current) {
    overlayTrackerRef.current = createBufferingOverlayTracker();
  }
  const mouseMoveAtRef = useRef(0);
  // HUD rectangle reported to the native island: it hit-tests
  // everywhere EXCEPT this rect, so a click outside wakes the
  // HUD and a click on the HUD reaches its buttons. Kept
  // after the HUD hides (same rect wakes it again).
  const [hudRect, setHudRect] = useState(null);
  const onHudLayout = (event) => {
    const {x, y, width, height} = event.nativeEvent.layout;
    setHudRect((previous) => (
      previous && Math.abs(previous.x - x) <= 1
        && Math.abs(previous.y - y) <= 1
        && Math.abs(previous.width - width) <= 1
        && Math.abs(previous.height - height) <= 1
        ? previous : {x, y, width, height}));
  };
  // Island press dispatch: clicks over the clip are
  // captured by the native island and reported with
  // coordinates in the status; they never reach the RN
  // HUD buttons (airspace, proven CI 0.4.148-158). When
  // the HUD is visible, a press inside a registered
  // control rect (window coordinates) runs that control;
  // a press on the seek bar seeks; anywhere else wakes /
  // renews the HUD. Rects refresh on every HUD mount.
  const containerRef = useRef(null);
  const containerWindowRef = useRef({x: 0, y: 0, width: 0, height: 0});
  const controlRectsRef = useRef({});
  const seekRectRef = useRef(null);
  const onContainerLayout = () => {
    containerRef.current?.measureInWindow?.((x, y, width, height) => {
      containerWindowRef.current = {x, y, width, height};
    });
  };
  const onControlLayout = (id, rect) => {
    controlRectsRef.current[id] = rect;
  };
  const onSeekLayout = (event) => {
    const node = event?.currentTarget;
    node?.measureInWindow?.((x, y, width, height) => {
      seekRectRef.current = {x, y, width, height};
    });
  };
  const dispatchIslandPress = (status) => {
    const px = Number(status?.pointerDownX);
    const py = Number(status?.pointerDownY);
    if (!controlsVisibleRef.current
        || !Number.isFinite(px) || px < 0
        || !Number.isFinite(py) || py < 0) {
      onPointerDownWake();
      return;
    }
    // Re-measure the container at press time: the layout
    // measure can be stale from the modal scene mount
    // (CI 0.4.162: container y=735 in a 768-high window,
    // dispatch missed every control by that offset).
    if (containerRef.current?.measureInWindow) {
      containerRef.current.measureInWindow((x, y, width, height) => {
        containerWindowRef.current = {x, y, width, height};
        dispatchIslandPressAt(px, py);
      });
      return;
    }
    dispatchIslandPressAt(px, py);
  };
  const dispatchIslandPressAt = (px, py) => {
    // Native reports permille of the island root.
    const wx = containerWindowRef.current.x
      + (px / 1000) * containerWindowRef.current.width;
    const wy = containerWindowRef.current.y
      + (py / 1000) * containerWindowRef.current.height;
    console.log('clip press dispatch x=' + Math.round(wx)
      + ' y=' + Math.round(wy) + ' controls='
      + Object.entries(controlRectsRef.current)
        .map(([id, r]) => id + '@' + Math.round(r.x) + ','
          + Math.round(r.y) + ' ' + Math.round(r.width)
          + 'x' + Math.round(r.height)).join(' '));
    const inside = (rect) => rect
      && wx >= rect.x && wx <= rect.x + rect.width
      && wy >= rect.y && wy <= rect.y + rect.height;
    const actions = {
      'player-back': () => navigation.goBack(),
      'player-previous': previous,
      'player-play-pause': togglePlayPause,
      'player-next': next,
      'player-media-toggle': () => handleMediaTypeChange(
        mediaType === 'audio' ? 'video' : 'audio'),
    };
    for (const [id, rect] of Object.entries(controlRectsRef.current)) {
      if (inside(rect) && actions[id]) {
        touchVisibleControls();
        actions[id]();
        return;
      }
    }
    if (inside(seekRectRef.current) && onTouchSeek) {
      touchVisibleControls();
      onTouchSeek({nativeEvent: {
        locationX: wx - seekRectRef.current.x,
      }});
      return;
    }
    onPointerDownWake();
  };
  const overlayTimerRef = useRef(null);
  const lastOverlayStatusRef = useRef(null);
  useEffect(() => () => {
    if (overlayTimerRef.current) clearTimeout(overlayTimerRef.current);
    if (frozenTimerRef.current) clearTimeout(frozenTimerRef.current);
  }, []);
  const noteHeartbeat = (status) => {
    const frames = Number(status?.presentedFrames);
    const mediaTimeMs = Number(status?.presentedMediaTimeMs);
    const hasHeartbeat = Number.isFinite(frames) && frames >= 0;
    const hb = heartbeatRef.current;
    hb.playing = status?.isPlaying === true;
    hb.firstFrame = hb.firstFrame || status?.firstFrameReady === true;
    if (hasHeartbeat
        && (frames !== hb.frames
          || (Number.isFinite(mediaTimeMs)
            && mediaTimeMs !== hb.mediaTimeMs))) {
      hb.frames = frames;
      hb.mediaTimeMs = Number.isFinite(mediaTimeMs) ? mediaTimeMs : hb.mediaTimeMs;
      hb.atMs = Date.now();
      setFrameFrozen(false);
    } else if (!hasHeartbeat && hb.atMs === 0) {
      // Older native without heartbeat: seed once, never freeze
      // on missing evidence.
      hb.atMs = Date.now();
    }
    if (frozenTimerRef.current) clearTimeout(frozenTimerRef.current);
    frozenTimerRef.current = null;
    if (hb.playing && hb.firstFrame && hasHeartbeat) {
      const notedGeneration = generation;
      frozenTimerRef.current = setTimeout(() => {
        frozenTimerRef.current = null;
        if (notedGeneration !== loadGenerationRef.current) return;
        const current = heartbeatRef.current;
        if (current.playing && current.firstFrame
            && Date.now() - current.atMs >= 2500) {
          setFrameFrozen(true);
        }
      }, 2600);
    }
  };
  const lastMouseActivityRef = useRef(null);
  const lastPointerDownRef = useRef(null);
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
    lastPointerDownRef.current = null;
    heartbeatRef.current = {frames: -1, mediaTimeMs: -1, atMs: 0,
      playing: false, firstFrame: false};
    setFrameFrozen(false);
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
  // HUD wakes on CLICK only (Davi's rule: "clique abre o menu
  // ao apertar"; moving the mouse must neither wake it nor
  // renew its 3.5s timer -- that hid lyrics while he only
  // moved the pointer). A stationary click over the clip
  // surface reaches us through three channels, whichever the
  // host provides:
  //  1. the native status pointer-down field (the clip page /
  //     native element posts pointerdown; status emits carry
  //     its timestamp),
  //  2. onPointerDown on the container (RNW pointer events
  //     over the HUD/letterbox area),
  //  3. a document pointerdown listener where a DOM exists.
  // Movement only restores the native cursor (window side);
  // it never touches the HUD here.
  const onPointerDownWake = () => {
    const now = Date.now();
    if (now - mouseMoveAtRef.current < 120) return;
    mouseMoveAtRef.current = now;
    if (!controlsVisibleRef.current) showControls();
    else touchVisibleControls();
  };
  const pointerDownRef = useRef(onPointerDownWake);
  pointerDownRef.current = onPointerDownWake;
  useEffect(() => {
    if (typeof document === 'undefined'
        || typeof document.addEventListener !== 'function') {
      return undefined;
    }
    const wake = () => pointerDownRef.current();
    document.addEventListener('pointerdown', wake);
    return () => {
      document.removeEventListener('pointerdown', wake);
    };
  }, []);
  // Native status channel: only a changed POINTER-DOWN
  // timestamp wakes the HUD. Mouse-move timestamps are
  // deliberately ignored here (click-opens rule above); they
  // exist for the native cursor idle timer. The first sample
  // only seeds the baseline -- a stale click from before this
  // clip must not wake the HUD on load.
  const noteMouseActivity = (status) => {
    if (!status || typeof status !== 'object') return;
    const activity = status.mouseActivityMs
      ?? status.lastMouseActivityMs ?? null;
    if (activity != null && Number.isFinite(Number(activity))) {
      lastMouseActivityRef.current = Number(activity);
    }
    const down = status.pointerDownMs ?? status.mouseDownMs ?? null;
    if (down == null || !Number.isFinite(Number(down))) return;
    const value = Number(down);
    if (lastPointerDownRef.current === null) {
      lastPointerDownRef.current = value;
      return;
    }
    if (value !== lastPointerDownRef.current) {
      lastPointerDownRef.current = value;
      if (value > 0) dispatchIslandPress(status);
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
      ref={containerRef}
      onLayout={onContainerLayout}
      style={[styles.videoContainer, layerStyles.container,
        !controlsVisible && { cursor: 'none' }]}
      onTouchStart={touchVisibleControls}
      onTouchEnd={() => { if (!controlsVisibleRef.current) showControls(); }}
      onPointerDown={onPointerDownWake}>
      {/* No key per generation: remounting tore the island down
          and recreated it for every clip (next track included),
          a proven grey/flash shape. The surface is reused; the
          source change reloads media inside it and the overlay
          covers until the new first frame + surface ack. */}
      <Video
        ref={videoRef}
        source={videoSource}
        style={layerStyles.surface}
        shouldPlay={false}
        positionMillis={videoSource.initialPositionMillis || 0}
        useNativeControls={false}
        resizeMode="contain"
        hudRect={hudRect}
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
          // Honour false too: a layout change invalidates the
          // native ack, and the overlay must return until the
          // surface re-acks at the new size (F11/resize).
          if (typeof status?.surfaceVisible === 'boolean') {
            setSurfaceVisible(status.surfaceVisible);
          }
          noteHeartbeat(status);
          noteOverlayStatus(status);
          noteMouseActivity(status);
          const pending = pendingVideoLoadRef.current;
          if (pending?.generation === generation) {
            pending.noteLoaded?.(status, generation);
            if (typeof status?.surfaceVisible === 'boolean') {
              pending.noteSurfaceVisible?.(status, generation);
            }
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
          if (typeof status?.surfaceVisible === 'boolean') {
            setSurfaceVisible(status.surfaceVisible);
          }
          noteHeartbeat(status);
          noteOverlayStatus(status);
          // Before the pending-load early return: a click wakes
          // the HUD even while the clip loads.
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
            if (typeof status.surfaceVisible === 'boolean') {
              pending.noteSurfaceVisible?.(status, generation);
            }
            return;
          }
          if (!pending) statusHandlerRef.current(status);
        }}
      />
      {(!firstFrameReady || !surfaceVisible || buffering || frameFrozen) && (
        <PlayerVideoLoadingOverlay
          currentTrack={currentTrack}
          autoLyrics={autoLyrics}
          buffering={buffering || frameFrozen}
          progressPercent={bufferProgress}
        />
      )}
      {controlsVisible && (
          <Animated.View onLayout={onHudLayout} style={[styles.videoHud, layerStyles.hud, { opacity: hudOpacity, maxHeight: videoHudMaxHeight }]}>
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
              <View onLayout={onSeekLayout} style={{alignSelf: 'stretch'}}>
                {progressBar}
              </View>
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
              onControlLayout={onControlLayout}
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
  // Transparent container on Windows: the shared #000
  // videoContainer is an opaque ancestor of the island; the
  // window root already paints the dark backdrop and the
  // loading overlay covers until first frame + ack.
  container: {backgroundColor: 'transparent'},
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
  // Only the click UI sits above the clip (Davi's rule):
  // HUD well above the surface (1) and loading overlay (2),
  // explicitly hit-testable so its buttons receive the
  // click, not just paint over the island.
  hud: {zIndex: 10, pointerEvents: 'auto'},
  modals: {zIndex: 4},
});
