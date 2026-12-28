import React, { useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Animated,
} from 'react-native';
import ArtistNameLink from '../../components/ArtistNameLink';
import { Video } from 'expo-av';

import PlayerControls from '../../components/PlayerControls';
import AddToPlaylistModal from '../../components/AddToPlaylistModal';
import styles from './Player.styles';
import PlayerVideoLoadingOverlay from './PlayerVideoLoadingOverlay';
import { createBufferingOverlayTracker, trackForPlaylistSave } from '../../utils/playbackMode';

/**
 * Player video branch: native player + HUD (queue, track, controls).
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
  // display; the empty native surface is never what Davi sees
  // while the clip loads (or fails and returns to audio).
  // Buffering after that brings the same overlay back instead
  // of a frozen/grey surface. Reset is synchronous during
  // render: a useEffect reset painted one commit of the new
  // clip with the previous clip's firstFrameReady=true.
  const [firstFrameReady, setFirstFrameReady] = useState(false);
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
  const [seenGeneration, setSeenGeneration] = useState(videoSource.loadGeneration);
  if (seenGeneration !== videoSource.loadGeneration) {
    setSeenGeneration(videoSource.loadGeneration);
    setFirstFrameReady(false);
    setBuffering(false);
    setBufferProgress(null);
    overlayTrackerRef.current.reset();
  }
  const generation = videoSource.loadGeneration;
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
  // throttled so pointer motion cannot render-storm.
  const onMouseMove = () => {
    const now = Date.now();
    if (now - mouseMoveAtRef.current < 250) return;
    mouseMoveAtRef.current = now;
    if (!controlsVisibleRef.current) showControls();
    else touchVisibleControls();
  };
  return (
    <View
      style={[styles.videoContainer,
        !controlsVisible && { cursor: 'none' }]}
      onTouchStart={touchVisibleControls}
      onTouchEnd={() => { if (!controlsVisibleRef.current) showControls(); }}
      onMouseMove={onMouseMove}>
      <Video
        key={videoSource.loadGeneration}
        ref={videoRef}
        source={videoSource}
        style={StyleSheet.absoluteFillObject}
        shouldPlay={false}
        progressUpdateIntervalMillis={50}
        positionMillis={videoSource.initialPositionMillis || 0}
        useNativeControls={false}
        resizeMode="contain"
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
          if (status?.firstFrameReady) setFirstFrameReady(true);
          noteOverlayStatus(status);
          const pending = pendingVideoLoadRef.current;
          if (pending?.generation === generation) {
            // isLoaded+error (not playing) is a refusal, never
            // a loaded success for the gate.
            if ((status?.error || status?.errorCode)
                && status?.isPlaying !== true) {
              pending.reject(Object.assign(
                new Error(String(status.error || status.errorCode)),
                { code: status.errorCode || 'PLAYER_LOAD_ERROR',
                  diagnostic: status.diagnostic || null,
                  httpStatus: status.httpStatus || 0,
                  nativeLog: status.nativeLog || '' }));
            } else {
              pending.noteLoaded?.(status, generation);
            }
          }
        }}
        onError={message => {
          if (!isCurrentGeneration()) return;
          const pending = pendingVideoLoadRef.current;
          if (pending?.generation === generation) pending.reject(Object.assign(new Error(String(message)), { code: 'PLAYER_LOAD_ERROR' }));
          else if (!pending) statusHandlerRef.current({
            isLoaded: false, isPlaying: false, isBuffering: false,
            mediaType: 'video', generation,
            error: String(message), errorCode: 'PLAYER_LOAD_ERROR',
          });
        }}
        onPlaybackStatusUpdate={status => {
          if (!isCurrentGeneration()) return;
          // Reveal only on first frame / onReadyForDisplay:
          // isLoaded (or playing) can precede any presented
          // frame and would expose the empty grey surface.
          if (status?.firstFrameReady) setFirstFrameReady(true);
          noteOverlayStatus(status);
          const pending = pendingVideoLoadRef.current;
          if (pending?.generation === generation) {
            if ((status.error || status.errorCode)
                && status.isPlaying !== true) {
              pending.reject(Object.assign(
                new Error(String(status.error || status.errorCode)),
                { code: status.errorCode || 'PLAYER_LOAD_ERROR',
                  diagnostic: status.diagnostic || null,
                  httpStatus: status.httpStatus || 0,
                  nativeLog: status.nativeLog || '' }));
              return;
            }
            if (status.isLoaded) pending.noteLoaded?.(status, generation);
            if (status.firstFrameReady) {
              pending.noteFirstFrame?.(status, generation);
            }
            return;
          }
          if (!pending) {
            statusHandlerRef.current({
              ...status, mediaType: status.mediaType || 'video', generation,
            });
          }
        }}
      />
      {(!firstFrameReady || buffering) && (
        <PlayerVideoLoadingOverlay
          currentTrack={currentTrack}
          autoLyrics={autoLyrics}
          buffering={buffering}
          progressPercent={bufferProgress}
        />
      )}
      {controlsVisible && (
          <Animated.View style={[styles.videoHud, { opacity: hudOpacity, maxHeight: videoHudMaxHeight }]}>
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
