import React, { useRef, useState } from 'react';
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
  const [buffering, setBuffering] = useState(false);
  const errorNotifiedKeyRef = useRef('');
  const [seenGeneration, setSeenGeneration] = useState(videoSource.loadGeneration);
  if (seenGeneration !== videoSource.loadGeneration) {
    setSeenGeneration(videoSource.loadGeneration);
    setFirstFrameReady(false);
    setBuffering(false);
    errorNotifiedKeyRef.current = '';
  }
  const generation = videoSource.loadGeneration;
  // A late callback from the previous clip must not reveal this
  // clip's surface, flip its buffering overlay, settle its load
  // gate or report an error into its status handler.
  const isCurrentGeneration = () =>
    generation === loadGenerationRef.current;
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
    <View style={styles.videoContainer} onTouchStart={touchVisibleControls} onTouchEnd={() => { if (!controlsVisibleRef.current) showControls(); }}>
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
          if (isCurrentGeneration()) setFirstFrameReady(true);
        }}
        onLoad={status => {
          if (!isCurrentGeneration()) return;
          if (status?.error && !status?.isLoaded) {
            reportError(status);
            return;
          }
          errorNotifiedKeyRef.current = '';
          if (status?.firstFrameReady) setFirstFrameReady(true);
          const pending = pendingVideoLoadRef.current;
          if (pending?.generation === generation) pending.resolve(status);
        }}
        onError={error => {
          if (isCurrentGeneration()) reportError(error);
        }}
        onPlaybackStatusUpdate={status => {
          if (!isCurrentGeneration()) return;
          if (status?.isLoaded) errorNotifiedKeyRef.current = '';
          // Reveal only on the first-frame signal (or
          // onReadyForDisplay above): loaded+playing can be
          // audible over a frameless grey surface, which is
          // exactly what must stay covered.
          if (status?.firstFrameReady) setFirstFrameReady(true);
          setBuffering(status?.isBuffering === true && !status?.error);
          const pending = pendingVideoLoadRef.current;
          if (pending?.generation === generation) {
            if (status.error) reportError(status);
            else if (status.isLoaded) pending.resolve(status);
            return;
          }
          if (!pending) statusHandlerRef.current(status);
        }}
      />
      {(!firstFrameReady || buffering) && (
        <PlayerVideoLoadingOverlay currentTrack={currentTrack} autoLyrics={autoLyrics} />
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
        track={currentTrack}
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
  surface: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: '100%',
    height: '100%',
    zIndex: 0,
  },
  hud: {zIndex: 2},
  modals: {zIndex: 3},
});
