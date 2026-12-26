import React, { useState } from 'react';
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
import { nativeDiagnostics } from './playerLogic.cjs';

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
  const [seenGeneration, setSeenGeneration] = useState(videoSource.loadGeneration);
  if (seenGeneration !== videoSource.loadGeneration) {
    setSeenGeneration(videoSource.loadGeneration);
    setFirstFrameReady(false);
    setBuffering(false);
  }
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
        onReadyForDisplay={() => setFirstFrameReady(true)}
        onLoad={status => {
          if (status?.firstFrameReady) setFirstFrameReady(true);
          const pending = pendingVideoLoadRef.current;
          if (pending?.generation === videoSource.loadGeneration) pending.resolve(status);
        }}
        onError={error => {
          const pending = pendingVideoLoadRef.current;
          const failure = error instanceof Error ? error : Object.assign(
            new Error(String(error?.message || error || 'Falha no videoclipe.')),
            {
              code: error?.code || 'PLAYER_LOAD_ERROR',
              httpStatus: error?.httpStatus || 0,
              nativeLog: error?.nativeLog || '',
              ...nativeDiagnostics(error),
            });
          if (pending?.generation === videoSource.loadGeneration) pending.reject(failure);
          else if (!pending && videoSource.loadGeneration === loadGenerationRef.current) {
            statusHandlerRef.current({ isLoaded: false, error: failure.message, diagnostic: null, nativeLog: failure.nativeLog, ...nativeDiagnostics(failure) });
          }
        }}
        onPlaybackStatusUpdate={status => {
          // Reveal only on the first-frame signal (or
          // onReadyForDisplay above): loaded+playing can be
          // audible over a frameless grey surface, which is
          // exactly what must stay covered.
          if (status?.firstFrameReady) setFirstFrameReady(true);
          setBuffering(status?.isBuffering === true);
          const pending = pendingVideoLoadRef.current;
          if (pending?.generation === videoSource.loadGeneration) {
            if (status.error) pending.reject(Object.assign(new Error(String(status.error)), { code: status.errorCode || 'PLAYER_LOAD_ERROR', httpStatus: status.httpStatus || 0, nativeLog: status.nativeLog || '', ...nativeDiagnostics(status) }));
            else if (status.isLoaded) pending.resolve(status);
            return;
          }
          if (!pending && videoSource.loadGeneration === loadGenerationRef.current) statusHandlerRef.current(status);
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
