import React from 'react';
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  Animated,
} from 'react-native';

import TrackArtwork from '../../components/TrackArtwork';
import PlayerControls from '../../components/PlayerControls';
import AddToPlaylistModal from '../../components/AddToPlaylistModal';
import styles from './Player.styles';

/**
 * Player audio branch: artwork, controls, lyrics and queue.
 */
export default function PlayerAudioView({
  currentTrack,
  artworkBounds,
  artworkDisplayWidth,
  isTVLayout,
  screenHeight,
  audioLyricsMode,
  lyricsVisible,
  controlsVisible,
  controlsVisibleRef,
  showControls,
  hudOpacity,
  pageScrollRef,
  pageOffsetRef,
  onQueueScroll,
  setArtworkRatio,
  readiness,
  progressBar,
  isPlaying,
  togglePlayPause,
  next,
  previous,
  handleMediaTypeChange,
  mediaType,
  isLoading,
  touchVisibleControls,
  scrollProps,
  addToPlaylistControl,
  musicPreferencesControl,
  queueContent,
  playbackErrorPanel,
  preferencesModal,
  showAddToPlaylist,
  closeAddToPlaylist,
  autoLyrics,
  navigation,
}) {
  return (
  <View style={styles.container} onTouchEnd={() => { if (!controlsVisibleRef.current) showControls(); }}>
    {currentTrack && (
      <View pointerEvents="none" style={StyleSheet.absoluteFillObject}>
        <TrackArtwork uri={currentTrack.artworkUrl} extraUris={currentTrack.artworkFallbackUrl} videoId={currentTrack.videoId || currentTrack.id}
          highResolution blurRadius={24} resizeMode="cover" placeholderText="" />
        <View style={[StyleSheet.absoluteFillObject, styles.lyricsBackdropTint]} />
      </View>
    )}
    {(
    <ScrollView
      ref={pageScrollRef}
      contentContainerStyle={[styles.content, isTVLayout && styles.contentTV, audioLyricsMode && isTVLayout && styles.lyricsContentTV]}
      onScroll={event => onQueueScroll(event, pageScrollRef, pageOffsetRef)}
      scrollEventThrottle={16}
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
    >
      <View style={[styles.audioLayout, isTVLayout && styles.audioLayoutTV, audioLyricsMode && isTVLayout && styles.lyricsLayoutTV]}>
        <View style={audioLyricsMode && isTVLayout ? styles.lyricsArtworkColumn : undefined}>
        <View style={[styles.artworkContainer, artworkBounds, audioLyricsMode && isTVLayout && styles.lyricsArtwork]}>
          {/* Artwork always fills the reserved space (stretch), with URL
              fallback and a placeholder if nothing loads. */}
          <TrackArtwork
            uri={currentTrack?.artworkUrl}
            extraUris={currentTrack?.artworkFallbackUrl}
            videoId={currentTrack?.videoId || currentTrack?.id}
            highResolution
            style={styles.artwork}
            resizeMode="contain"
            onAspectRatio={setArtworkRatio}
            placeholderText="♪"
          />
        </View>
        {audioLyricsMode && isTVLayout && (
          <View style={[styles.trackInfo, styles.trackInfoTV, { width: artworkDisplayWidth }]}>
            <Text style={[styles.title, styles.lyricsTrackTitle]} numberOfLines={2}>{currentTrack?.title || '—'}</Text>
            <Text style={styles.artist} numberOfLines={1}>{currentTrack?.artist || 'Selecione uma música'}</Text>
          </View>
        )}
        </View>

        <View style={[styles.audioPanel, isTVLayout && styles.audioPanelTV, audioLyricsMode && isTVLayout && styles.lyricsPanelTV]}>
          {!(audioLyricsMode && isTVLayout) && <View style={[styles.trackInfo, isTVLayout && styles.trackInfoTV]}>
            <Text style={styles.title} numberOfLines={2}>{currentTrack?.title || '—'}</Text>
            <Text style={styles.artist} numberOfLines={1}>{currentTrack?.artist || 'Selecione uma música'}</Text>
          </View>}

          {lyricsVisible && !controlsVisible && autoLyrics}
          {controlsVisible && (
            <Animated.View style={{ opacity: hudOpacity }}>
              {isLoading && mediaType === 'video' && (
                <Text style={styles.preparingText}>Preparando URL do clipe…</Text>
              )}
              {isLoading && mediaType === 'audio' && (
                <Text style={styles.preparingText}>Preparando URL do áudio…</Text>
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
                mediaType={mediaType}
                isLoading={isLoading}
                {...scrollProps}
                onInteraction={touchVisibleControls}
              />
              <View style={styles.bottomControls}>
                {addToPlaylistControl}
                  {musicPreferencesControl}
              </View>
              {queueContent}
              {playbackErrorPanel}
            </Animated.View>
          )}
        </View>
      </View>
    </ScrollView>
    )}
    {preferencesModal}
    <AddToPlaylistModal
      visible={showAddToPlaylist}
      track={currentTrack}
      onClose={closeAddToPlaylist}
    />
  </View>
  );
}
