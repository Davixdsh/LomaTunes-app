import React from 'react';
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  Animated,
} from 'react-native';

import TrackArtwork from '../../components/TrackArtwork';
import { backdropArtworkUrl } from '../../utils/artworkUrl';
import PlayerControls from '../../components/PlayerControls';
import AddToPlaylistModal from '../../components/AddToPlaylistModal';
import styles from './Player.styles';
import useLomaMixTransition from './useLomaMixTransition';

/**
 * Player audio branch: artwork, controls, lyrics and queue.
 */
export default function PlayerAudioView({
  currentTrack,
  nextTrack,
  artworkBounds,
  artworkDisplayWidth,
  adaptiveLayout,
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
  showMediaToggle,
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
  // Adaptive stacked lyrics: lyrics first at full width, then the
  // cover + title + artist identity row at the bottom. Side-by-side
  // (wide window/TV) keeps the large cover column on the left.
  // Stacked only in idle lyrics mode: while the user is touching the
  // Player (buttons, scrolling) lyrics stay off screen entirely and
  // only return after the idle timeout.
  const { outgoing, progress: mixProgress, onIncomingArtworkLoad, onIncomingArtworkError, onIncomingBackdropLoad, onIncomingBackdropError, onNextArtworkLoad, onNextArtworkError, onNextBackdropLoad, onNextBackdropError } = useLomaMixTransition(currentTrack, nextTrack);
  const preloadNext = nextTrack && (nextTrack.videoId || nextTrack.id) !== (currentTrack?.videoId || currentTrack?.id) ? nextTrack : null;
  const outgoingOpacity = mixProgress.interpolate({ inputRange: [0, 1], outputRange: [1, 0] });
  const stackedLyrics = lyricsVisible && !controlsVisible && adaptiveLayout?.playerStacked;
  const artwork = (
    <View style={[styles.artworkContainer, artworkBounds, audioLyricsMode && isTVLayout && styles.lyricsArtwork, stackedLyrics && styles.identityArtwork]}>
      {preloadNext && (
        <View key="lomamix-preload-cover" pointerEvents="none" style={[StyleSheet.absoluteFillObject, {opacity: 0.01, zIndex: 0}]}>
          <TrackArtwork uri={preloadNext.artworkUrl} extraUris={preloadNext.artworkFallbackUrl} videoId={preloadNext.videoId || preloadNext.id} highResolution style={styles.artwork} resizeMode={adaptiveLayout?.width < 900 ? 'cover' : 'contain'} onArtworkLoad={onNextArtworkLoad} onArtworkError={onNextArtworkError} placeholderText="" transparentPlaceholder recordFailures={false} />
        </View>
      )}
      <View key="lomamix-current-cover" collapsable={false} style={[StyleSheet.absoluteFillObject, {zIndex: 1}]}>
      <TrackArtwork
        uri={currentTrack?.artworkUrl}
        extraUris={currentTrack?.artworkFallbackUrl}
        videoId={currentTrack?.videoId || currentTrack?.id}
        highResolution
        style={styles.artwork}
        resizeMode={adaptiveLayout?.width < 900 ? 'cover' : 'contain'}
        onAspectRatio={setArtworkRatio}
        onArtworkLoad={onIncomingArtworkLoad}
        onArtworkError={onIncomingArtworkError}
        placeholderText="♪"
      />
      </View>
      {outgoing && (
        <Animated.View key="lomamix-outgoing-cover" pointerEvents="none" style={[StyleSheet.absoluteFillObject, { opacity: outgoingOpacity, zIndex: 2 }]}>
          <TrackArtwork
            uri={outgoing.artworkUrl}
            extraUris={outgoing.artworkFallbackUrl}
            videoId={outgoing.videoId || outgoing.id}
            highResolution
            style={styles.artwork}
            resizeMode={adaptiveLayout?.width < 900 ? 'cover' : 'contain'}
            placeholderText="" transparentPlaceholder
          />
        </Animated.View>
      )}
    </View>
  );
  const identityRow = stackedLyrics ? (
    <View style={styles.identityRow}>
      {artwork}
      <View style={[styles.trackInfo, styles.identityText]}>
        <Text style={[styles.title, styles.identityTitle]} numberOfLines={2}>{currentTrack?.title || '—'}</Text>
        <Text style={[styles.artist, styles.identityArtist]} numberOfLines={2}>{currentTrack?.artist || 'Selecione uma música'}</Text>
      </View>
    </View>
  ) : null;
  return (
  <View style={styles.container} onTouchStart={touchVisibleControls} onTouchEnd={() => { if (!controlsVisibleRef.current) showControls(); }}>
    {currentTrack && (
      <View pointerEvents="none" style={StyleSheet.absoluteFillObject}>
        {preloadNext && (
          <View key="lomamix-preload-backdrop" pointerEvents="none" style={[styles.backdropOverscan, {opacity: 0.01, zIndex: 0}]}>
            <TrackArtwork uri={backdropArtworkUrl(preloadNext.artworkUrl)} extraUris={backdropArtworkUrl(preloadNext.artworkFallbackUrl)} videoId={preloadNext.videoId || preloadNext.id} blurRadius={24} resizeMode="cover" placeholderText="" onArtworkLoad={onNextBackdropLoad} onArtworkError={onNextBackdropError} transparentPlaceholder recordFailures={false} />
          </View>
        )}
        <View key="lomamix-current-backdrop" style={[styles.backdropOverscan, {zIndex: 1}]}>
          <TrackArtwork uri={backdropArtworkUrl(currentTrack.artworkUrl)} extraUris={backdropArtworkUrl(currentTrack.artworkFallbackUrl)} videoId={currentTrack.videoId || currentTrack.id}
            blurRadius={24} resizeMode="cover" placeholderText=""
              onArtworkLoad={onIncomingBackdropLoad} onArtworkError={onIncomingBackdropError} />
        </View>
        {outgoing && (
          <Animated.View key="lomamix-outgoing-backdrop" style={[styles.backdropOverscan, { opacity: outgoingOpacity, zIndex: 2 }]}>
            <TrackArtwork uri={backdropArtworkUrl(outgoing.artworkUrl)} extraUris={backdropArtworkUrl(outgoing.artworkFallbackUrl)} videoId={outgoing.videoId || outgoing.id}
              blurRadius={24} resizeMode="cover" placeholderText="" transparentPlaceholder />
          </Animated.View>
        )}
        <View style={[styles.backdropOverscan, styles.lyricsBackdropTint, {zIndex: 3}]} />
      </View>
    )}
    {(
    <ScrollView
      ref={pageScrollRef}
      contentContainerStyle={[styles.content, adaptiveLayout?.isCompact && styles.contentCompact, isTVLayout && styles.contentTV, audioLyricsMode && isTVLayout && styles.lyricsContentTV]}
      onScroll={event => { touchVisibleControls('scroll'); onQueueScroll(event, pageScrollRef, pageOffsetRef); }}
      scrollEventThrottle={16}
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
    >
      <View style={[styles.audioLayout, adaptiveLayout?.playerStacked && styles.audioLayoutStacked, isTVLayout && styles.audioLayoutTV, audioLyricsMode && isTVLayout && styles.lyricsLayoutTV]}>
        {!stackedLyrics && (
        <View style={audioLyricsMode && isTVLayout ? styles.lyricsArtworkColumn : adaptiveLayout?.playerStacked ? styles.artworkColumnStacked : undefined}>
        {artwork}
        {audioLyricsMode && isTVLayout && (
          <View style={[styles.trackInfo, styles.trackInfoTV, { width: artworkDisplayWidth }]}>
            <Text style={[styles.title, styles.lyricsTrackTitle]} numberOfLines={2}>{currentTrack?.title || '—'}</Text>
            <Text style={styles.artist} numberOfLines={1}>{currentTrack?.artist || 'Selecione uma música'}</Text>
          </View>
        )}
        </View>
        )}

        <View style={[styles.audioPanel, isTVLayout && styles.audioPanelTV, audioLyricsMode && isTVLayout && styles.lyricsPanelTV, stackedLyrics && styles.lyricsPanelStacked]}>
          {!(audioLyricsMode && isTVLayout) && !stackedLyrics && <View style={[styles.trackInfo, isTVLayout && styles.trackInfoTV]}>
            <Text style={styles.title} numberOfLines={2}>{currentTrack?.title || '—'}</Text>
            <Text style={styles.artist} numberOfLines={1}>{currentTrack?.artist || 'Selecione uma música'}</Text>
          </View>}

          {lyricsVisible && !controlsVisible && autoLyrics}
          {identityRow}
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
                showMediaToggle={showMediaToggle}
                mediaType={mediaType}
                isLoading={isLoading}
                {...scrollProps}
                onInteraction={touchVisibleControls}
                narrow={adaptiveLayout?.width < 900}
              />
              <View style={styles.bottomControls}>
                {addToPlaylistControl}
                  {musicPreferencesControl}
              </View>
              {playbackErrorPanel}
            </Animated.View>
          )}
        </View>
      </View>
      {/* Recommendations: full-width grid just below the cover/panel,
          4 cards per row (cover, title, artist, duration). */}
      {controlsVisible && (
        <Animated.View style={[styles.recommendationsWrap, { opacity: hudOpacity }]}>
          {queueContent}
        </Animated.View>
      )}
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
