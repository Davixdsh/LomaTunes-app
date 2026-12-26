import React, { useState } from 'react';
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
        style={StyleSheet.absoluteFillObject}
        shouldPlay={false}
        progressUpdateIntervalMillis={50}
        positionMillis={videoSource.initialPositionMillis || 0}
        useNativeControls={false}
        resizeMode="contain"
        onReadyForDisplay={() => setFirstFrameReady(true)}
        onLoad={status => {
          if (status?.firstFrameReady) setFirstFrameReady(true);
          const pending = pendingVideoLoadRef.current;
          if (pending?.generation === videoSource.loadGeneration) pending.resolve(status);
        }}
        onError={message => {
          const pending = pendingVideoLoadRef.current;
          if (pending?.generation === videoSource.loadGeneration) pending.reject(Object.assign(new Error(String(message)), { code: 'PLAYER_LOAD_ERROR' }));
          else if (!pending && videoSource.loadGeneration === loadGenerationRef.current) statusHandlerRef.current({ isLoaded: false, error: String(message) });
        }}
        onPlaybackStatusUpdate={status => {
          // Reveal only on first frame / onReadyForDisplay:
          // isLoaded (or playing) can precede any presented
          // frame and would expose the empty grey surface.
          if (status?.firstFrameReady) setFirstFrameReady(true);
          setBuffering(status?.isBuffering === true);
          const pending = pendingVideoLoadRef.current;
          if (pending?.generation === videoSource.loadGeneration) {
            if (status.error) pending.reject(Object.assign(new Error(String(status.error)), { code: 'PLAYER_LOAD_ERROR' }));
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
        track={currentTrack}
        onClose={closeAddToPlaylist}
      />
    </View>
  );
}
