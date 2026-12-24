import React from 'react';
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  Animated,
  Platform,
} from 'react-native';

import TrackArtwork from '../../components/TrackArtwork';
import { backdropArtworkUrl } from '../../utils/artworkUrl';
import PlayerControls from '../../components/PlayerControls';
import AddToPlaylistModal from '../../components/AddToPlaylistModal';
import styles from './Player.styles';
import useLomaMixTransition from './useLomaMixTransition';
import { layerOpacities } from '../../utils/lomaMixTransition';

/**
 * Player audio branch: artwork, controls, lyrics and queue.
 */
export default function PlayerAudioView({
  currentTrack,
  nextTrack,
  transitionClockRef,
  transitionDurationMs,
  transitionPlaying,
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
  const { outgoing, preview, progress: mixProgress, leadProgress, onIncomingArtworkLoad, onIncomingArtworkError, onIncomingBackdropLoad, onIncomingBackdropError } = useLomaMixTransition(currentTrack, nextTrack, { clockRef: transitionClockRef, durationMs: transitionDurationMs, isPlaying: transitionPlaying });
  // No hidden preload layers: mounting an (almost) invisible
  // next-cover/backdrop layer made the CURRENT cover paint at a
  // few percent opacity over grey on RNW (CI screenshots: 0.1.0
  // cover colourful, 0.1.1+ grey after preload layers landed;
  // Davi 0.1.3Testing entry grey). Readiness comes from the
  // visible incoming layer; the outgoing layer holds opaque for
  // at most the bounded 1500 ms wait, then fades.
  // Plain-number opacities, assigned per platform paint order
  // (see layerOpacities): Android fades the top layer out.
  const mix = layerOpacities(mixProgress, {
    os: Platform.OS, leadProgress, hasOutgoing: Boolean(outgoing),
  });
  const outgoingOpacity = mix.outgoing;
  const currentOpacity = mix.current;
  const previewOpacity = mix.preview;
  const stackedLyrics = lyricsVisible && !controlsVisible && adaptiveLayout?.playerStacked;
  const artwork = (
    <View style={[styles.artworkContainer, artworkBounds, audioLyricsMode && isTVLayout && styles.lyricsArtwork, stackedLyrics && styles.identityArtwork]}>
      {preview && (
        <View key="lomamix-preview-cover" pointerEvents="none" collapsable={false} style={[StyleSheet.absoluteFillObject, { opacity: previewOpacity }]}>
          <TrackArtwork uri={preview.artworkUrl} extraUris={preview.artworkFallbackUrl}
            videoId={preview.videoId || preview.id} highResolution style={styles.artwork}
            resizeMode={adaptiveLayout?.width < 900 ? 'cover' : 'contain'}
            placeholderText="" transparentPlaceholder />
        </View>
      )}
      <View key="lomamix-current-cover" collapsable={false} style={[StyleSheet.absoluteFillObject, { opacity: currentOpacity }]}>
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
        <View key="lomamix-outgoing-cover" pointerEvents="none" collapsable={false} style={[StyleSheet.absoluteFillObject, { opacity: outgoingOpacity }]}>
          <TrackArtwork
            uri={outgoing.artworkUrl}
            extraUris={outgoing.artworkFallbackUrl}
            videoId={outgoing.videoId || outgoing.id}
            highResolution
            style={styles.artwork}
            resizeMode={adaptiveLayout?.width < 900 ? 'cover' : 'contain'}
            placeholderText="" transparentPlaceholder
          />
        </View>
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
        {preview && (
          <View key="lomamix-preview-backdrop" style={[styles.backdropOverscan, { opacity: previewOpacity }]}>
            <TrackArtwork uri={backdropArtworkUrl(preview.artworkUrl)} extraUris={backdropArtworkUrl(preview.artworkFallbackUrl)} videoId={preview.videoId || preview.id}
              blurRadius={24} resizeMode="cover" placeholderText="" transparentPlaceholder />
          </View>
        )}
        <View key="lomamix-current-backdrop" style={[styles.backdropOverscan, { opacity: currentOpacity }]}>
          <TrackArtwork uri={backdropArtworkUrl(currentTrack.artworkUrl)} extraUris={backdropArtworkUrl(currentTrack.artworkFallbackUrl)} videoId={currentTrack.videoId || currentTrack.id}
            blurRadius={24} resizeMode="cover" placeholderText=""
              onArtworkLoad={onIncomingBackdropLoad} onArtworkError={onIncomingBackdropError} />
        </View>
        {outgoing && (
          <View key="lomamix-outgoing-backdrop" style={[styles.backdropOverscan, { opacity: outgoingOpacity }]}>
            <TrackArtwork uri={backdropArtworkUrl(outgoing.artworkUrl)} extraUris={backdropArtworkUrl(outgoing.artworkFallbackUrl)} videoId={outgoing.videoId || outgoing.id}
              blurRadius={24} resizeMode="cover" placeholderText="" transparentPlaceholder />
          </View>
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
