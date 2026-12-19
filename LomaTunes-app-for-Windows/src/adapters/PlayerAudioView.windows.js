import React, {useRef} from 'react';
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  Animated,
} from 'react-native';

import TrackArtwork from '../../../LomaTunes-app-for-Android/src/components/TrackArtwork';
import {backdropArtworkUrl} from '../../../LomaTunes-app-for-Android/src/utils/artworkUrl';
import PlayerControls from '../../../LomaTunes-app-for-Android/src/components/PlayerControls';
import AddToPlaylistModal from '../../../LomaTunes-app-for-Android/src/components/AddToPlaylistModal';
import styles from '../../../LomaTunes-app-for-Android/src/screens/player/Player.styles';

/**
 * Windows adaptation of the shared Android audio player view: identical
 * structure, components, styles and behaviour (cover, blurred backdrop,
 * title, progress, controls, lyrics, queue).
 *
 * Layering differs from Android for a proven RNW Fabric reason: the
 * blurred backdrop Image is a Composition visual and the page content
 * lives in a ScrollView (XAML). With the backdrop as an absolutely
 * positioned SIBLING of the ScrollView, the image painted above the
 * whole scroll content -- and even above its own dark tint sibling --
 * regardless of zIndex/elevation/sibling order. On a real 1366x768
 * maximized window the player showed only the blurred cover: no cover
 * art, title or controls, while UI Automation still exposed every
 * element (and a bright-pixel gate passed on the backdrop itself).
 * The backdrop therefore lives INSIDE the ScrollView content, in the
 * same native tree as the content that must paint over it, and is
 * counter-translated by the scroll offset so it stays fixed exactly
 * like the Android backdrop while the page scrolls.
 */
export default function PlayerAudioView({
  currentTrack,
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
  const scrollY = useRef(new Animated.Value(0)).current;
  // Adaptive stacked lyrics: lyrics first at full width, then the
  // cover + title + artist identity row at the bottom. Side-by-side
  // (wide window/TV) keeps the large cover column on the left.
  // Stacked only in idle lyrics mode: while the user is touching the
  // Player (buttons, scrolling) lyrics stay off screen entirely and
  // only return after the idle timeout.
  const stackedLyrics = lyricsVisible && !controlsVisible && adaptiveLayout?.playerStacked;
  const artwork = (
    <View style={[styles.artworkContainer, artworkBounds, audioLyricsMode && isTVLayout && styles.lyricsArtwork, stackedLyrics && styles.identityArtwork]}>
      <TrackArtwork
        uri={currentTrack?.artworkUrl}
        extraUris={currentTrack?.artworkFallbackUrl}
        videoId={currentTrack?.videoId || currentTrack?.id}
        highResolution
        style={styles.artwork}
        resizeMode={adaptiveLayout?.width < 900 ? 'cover' : 'contain'}
        onAspectRatio={setArtworkRatio}
        placeholderText="♪"
      />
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
    {(
    <ScrollView
      style={layerStyles.scroll}
      ref={pageScrollRef}
      contentContainerStyle={[styles.content, adaptiveLayout?.isCompact && styles.contentCompact, isTVLayout && styles.contentTV, layerStyles.fullWidthContent, audioLyricsMode && isTVLayout && styles.lyricsContentTV]}
      onScroll={event => {
        touchVisibleControls('scroll');
        scrollY.setValue(event.nativeEvent.contentOffset.y);
        onQueueScroll(event, pageScrollRef, pageOffsetRef);
      }}
      scrollEventThrottle={16}
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
    >
      {currentTrack && (
        <Animated.View
          pointerEvents="none"
          collapsable={false}
          style={[layerStyles.backdrop, {height: screenHeight + 384, transform: [{translateY: scrollY}]}]}>
          <View style={[StyleSheet.absoluteFillObject, layerStyles.backdropImage]} collapsable={false}>
            <TrackArtwork uri={backdropArtworkUrl(currentTrack.artworkUrl)} extraUris={backdropArtworkUrl(currentTrack.artworkFallbackUrl)} videoId={currentTrack.videoId || currentTrack.id}
              blurRadius={24} resizeMode="cover" placeholderText="" />
          </View>
          <View style={[StyleSheet.absoluteFillObject, styles.lyricsBackdropTint, layerStyles.backdropTint]} collapsable={false} />
        </Animated.View>
      )}
      <View collapsable={false} style={[styles.audioLayout, layerStyles.content, adaptiveLayout?.playerStacked && styles.audioLayoutStacked, isTVLayout && styles.audioLayoutTV, audioLyricsMode && isTVLayout && styles.lyricsLayoutTV]}>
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
          4 cards per row (cover, title, artist, duration) -- mirrored
          from the Android view; inside the scroll content so it paints
          above the backdrop on RNW. */}
      {controlsVisible && (
        <Animated.View collapsable={false} style={[styles.recommendationsWrap, layerStyles.content, { opacity: hudOpacity }]}>
          {queueContent}
        </Animated.View>
      )}
      {/* "Adicionar à playlist" / "VERSÕES / GOSTOS" windows: they must
          live INSIDE the ScrollView content, in the same native tree as
          the buttons that open them. As absolutely positioned siblings
          of the ScrollView (XAML island) they painted UNDER the scroll
          content on RNW Fabric regardless of zIndex/elevation -- the
          buttons looked dead: the window opened behind the Player and
          its clicks landed on the page. Counter-translated like the
          backdrop so the overlay stays fixed over the viewport while
          the page scrolls; box-none so the empty wrapper never blocks
          the controls when no window is open. */}
      <Animated.View
        pointerEvents="box-none"
        collapsable={false}
        style={[layerStyles.modals, {height: screenHeight + 384, transform: [{translateY: scrollY}]}]}>
        {preferencesModal}
        <AddToPlaylistModal
          visible={showAddToPlaylist}
          track={currentTrack}
          onClose={closeAddToPlaylist}
        />
      </Animated.View>
    </ScrollView>
    )}
  </View>
  );
}

const layerStyles = StyleSheet.create({
  // The shared contentTV caps the column at 1700 and centers it; the
  // backdrop lives INSIDE this content box, so on a wider full-screen
  // window it stopped short and left grey bars on both sides. Windows
  // content spans the full width (the layout itself stays centered via
  // audioLayoutTV), so the backdrop reaches both edges.
  fullWidthContent: {maxWidth: '100%', width: '100%', alignSelf: 'stretch'},
  // Backdrop inside the scroll content (see header): absolute over the
  // content box, one viewport tall, counter-translated on scroll.
  // Overscan 192 on every side (Davi 0.4.5: fullscreen side bands
  // remained because this adapter still used 64 while the shared
  // Android style had moved to 192; content padding eats into it).
  backdrop: {position: 'absolute', top: -192, left: -192, right: -192, zIndex: 0, elevation: 0},
  // Dim the blurred cover itself: on RNW the Composition image can paint
  // above its tint sibling, so alpha on the image over the #121212
  // container is the reliable dark layer (blur stays visible).
  backdropImage: {zIndex: 0, elevation: 0, opacity: 0.42},
  backdropTint: {zIndex: 1, elevation: 1, backgroundColor: 'rgba(12,12,15,0.38)'},
  content: {position: 'relative', zIndex: 1, elevation: 1},
  scroll: {flex: 1, zIndex: 1, elevation: 1, position: 'relative'},
  // Modal windows inside the scroll content (see above): absolute over
  // the content box, one viewport tall, counter-translated on scroll,
  // above the content (zIndex 1) with no elevation (an elevation layer
  // painted gray over the video surface in the video view).
  modals: {position: 'absolute', top: -192, left: -192, right: -192, zIndex: 10, elevation: 0},
});
