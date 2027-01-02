import React, {useEffect, useRef} from 'react';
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
import {trackForPlaylistSave} from '../../../LomaTunes-app-for-Android/src/utils/playbackMode';
import styles from '../../../LomaTunes-app-for-Android/src/screens/player/Player.styles';
import ArtistNameLink from '../../../LomaTunes-app-for-Android/src/components/ArtistNameLink';
import useLomaMixTransition from '../../../LomaTunes-app-for-Android/src/screens/player/useLomaMixTransition';
import {animatedLayerOpacities} from '../../../LomaTunes-app-for-Android/src/utils/lomaMixTransition';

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
function PlayerAudioView({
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
  preparingUrl,
  touchVisibleControls,
  scrollProps,
  addToPlaylistControl,
  musicPreferencesControl,
  queueContent,
  playbackErrorPanel,
  preferencesModal,
  playerSettingsMenu,
  menuOpen,
  showAddToPlaylist,
  closeAddToPlaylist,
  autoLyrics,
  navigation,
}) {
  const scrollY = useRef(new Animated.Value(0)).current;
  // LomaMix stage 1, same shared hook/contract as Android: outgoing
  // cover over the incoming cover, outgoing backdrop over the new
  // backdrop but below the dark tint, one shared progress.
  const {outgoing, preview, startProof, progressValue, leadValue, onIncomingArtworkLoad, onIncomingArtworkError, onIncomingBackdropLoad, onIncomingBackdropError} =
    useLomaMixTransition(currentTrack, nextTrack, {clockRef: transitionClockRef, durationMs: transitionDurationMs, isPlaying: transitionPlaying});
  // Animated opacities (see animatedLayerOpacities): Davi's direction --
  // current/outgoing fade OUT to zero revealing the next layer at
  // 100% behind, untouched. Backdrop alpha is 0.42 of the cover
  // value, same progress.
  const mix = animatedLayerOpacities(progressValue, leadValue, {
    os: 'windows', hasOutgoing: Boolean(outgoing), backdropAlpha: 0.42,
  });
  const outgoingOpacity = mix.outgoing;
  const currentOpacity = mix.current;
  const previewOpacity = mix.preview;
  const previewBackdropOpacity = mix.previewBackdrop;
  const currentBackdropOpacity = mix.currentBackdrop;
  const outgoingBackdropOpacity = mix.outgoingBackdrop;
  // Adaptive stacked lyrics: lyrics first at full width, then the
  // cover + title + artist identity row at the bottom. Side-by-side
  // (wide window/TV) keeps the large cover column on the left.
  // Stacked only in idle lyrics mode: while the user is touching the
  // Player (buttons, scrolling) lyrics stay off screen entirely and
  // only return after the idle timeout.
  const stackedLyrics = lyricsVisible && !controlsVisible && adaptiveLayout?.playerStacked;
  // Measured viewport width (Player root onLayout, via adaptiveLayout).
  // The backdrop geometry below is explicit DIP arithmetic on this
  // number, never percentages: inside an RNW ScrollView the content
  // container is measured against its children, so width/maxWidth
  // '100%' did not guarantee viewport width -- on a monitor wider
  // than the centered content column (fullscreen) the blurred
  // backdrop stopped short and flat #121212 bands showed on both
  // sides (Davi 0.4.5/0.5.0), however large the overscan was.
  const viewportWidth = adaptiveLayout?.width > 0 ? adaptiveLayout.width : null;
  const overscan = 384;
  const fullBleedWidth = viewportWidth ? viewportWidth + overscan * 2 : undefined;
  // No hidden preload layers: mounting an (almost) invisible
  // next-cover/backdrop layer made the CURRENT cover paint at a
  // few percent opacity over grey on RNW (CI screenshots: 0.1.0
  // cover colourful, 0.1.1+ grey after preload layers landed;
  // Davi 0.1.3Testing entry grey). Readiness comes from the
  // visible incoming layer; the outgoing layer holds opaque for
  // at most the bounded 1500 ms wait, then fades.
  // CI fade proof trigger: no visible button on the cover (Davi
  // 2026-12-24 removed the LomaMix tag). The Testing-only F9 key in
  // App.js calls this; it is never rendered.
  useEffect(() => {
    global.__lomamixStartProof = startProof;
    return () => {
      if (global.__lomamixStartProof === startProof) {
        global.__lomamixStartProof = null;
      }
    };
  }, [startProof]);
  const artwork = (
    <View style={[styles.artworkContainer, artworkBounds, audioLyricsMode && isTVLayout && styles.lyricsArtwork, stackedLyrics && styles.identityArtwork]}>
      {preview && (
        <Animated.View key="lomamix-preview-cover" pointerEvents="none" collapsable={false} style={[StyleSheet.absoluteFillObject, {opacity: previewOpacity}]}>
          <TrackArtwork uri={preview.artworkUrl} extraUris={preview.artworkFallbackUrl}
            videoId={preview.videoId || preview.id} highResolution style={styles.artwork}
            resizeMode="contain"
            placeholderText="" transparentPlaceholder />
        </Animated.View>
      )}
      <Animated.View key={`lomamix-current-cover-${preview?.videoId || preview?.id || 'none'}`} collapsable={false} style={[StyleSheet.absoluteFillObject, {opacity: currentOpacity}]}>
      <TrackArtwork
        uri={currentTrack?.artworkUrl}
        extraUris={currentTrack?.artworkFallbackUrl}
        videoId={currentTrack?.videoId || currentTrack?.id}
        highResolution
        style={styles.artwork}
        resizeMode="contain"
        onAspectRatio={setArtworkRatio}
        onArtworkLoad={onIncomingArtworkLoad}
        onArtworkError={onIncomingArtworkError}
        placeholderText="♪"
      />
      </Animated.View>
      {outgoing && (
        <Animated.View key="lomamix-outgoing-cover" pointerEvents="none" collapsable={false} style={[StyleSheet.absoluteFillObject, {opacity: outgoingOpacity}]}>
          <TrackArtwork
            uri={outgoing.artworkUrl}
            extraUris={outgoing.artworkFallbackUrl}
            videoId={outgoing.videoId || outgoing.id}
            highResolution
            style={styles.artwork}
            resizeMode="contain"
            placeholderText="" transparentPlaceholder
          />
        </Animated.View>
      )}
    </View>
  );
  const identityRow = stackedLyrics ? (
    <View style={[styles.identityRow, layerStyles.stackedIdentity]}>
      {artwork}
      <View style={[styles.trackInfo, styles.identityText]}>
        <Text style={[styles.title, styles.identityTitle]} numberOfLines={2}>{currentTrack?.title || '—'}</Text>
        <ArtistNameLink track={currentTrack} navigation={navigation} style={[styles.artist, styles.identityArtist]} numberOfLines={2} focusId="player-artist-name-identity" scrollProps={scrollProps} onFocus={touchVisibleControls} />
      </View>
    </View>
  ) : null;
  return (
  <View style={[styles.container, layerStyles.containerFull]} onTouchStart={touchVisibleControls} onTouchEnd={() => { if (!controlsVisibleRef.current) showControls(); }}>
    {(
    <ScrollView
      style={layerStyles.scroll}
      ref={pageScrollRef}
      contentContainerStyle={[styles.content, adaptiveLayout?.playerStacked && layerStyles.stackedContent, adaptiveLayout?.isCompact && styles.contentCompact, isTVLayout && styles.contentTV, layerStyles.fullWidthContent, viewportWidth ? {width: viewportWidth, minWidth: viewportWidth, alignSelf: 'stretch', marginHorizontal: 0} : null, audioLyricsMode && isTVLayout && styles.lyricsContentTV]}
      onScrollBeginDrag={() => touchVisibleControls('scroll')}
      onScroll={event => {
        scrollY.setValue(event.nativeEvent.contentOffset.y);
        onQueueScroll(event, pageScrollRef, pageOffsetRef);
      }}
      scrollEventThrottle={16}
      nestedScrollEnabled
      scrollEnabled={!menuOpen}
      keyboardShouldPersistTaps="handled"
    >
      {currentTrack && (
        <Animated.View
          pointerEvents="none"
          collapsable={false}
          style={[layerStyles.backdrop, {width: fullBleedWidth, height: screenHeight + overscan * 2, transform: [{translateY: scrollY}]}]}>
          {preview && (
            <Animated.View key="lomamix-preview-backdrop" style={[StyleSheet.absoluteFillObject, layerStyles.backdropImage, {opacity: previewBackdropOpacity}]} collapsable={false}>
              <TrackArtwork uri={backdropArtworkUrl(preview.artworkUrl)} extraUris={backdropArtworkUrl(preview.artworkFallbackUrl)} videoId={preview.videoId || preview.id}
                blurRadius={24} resizeMode="cover" placeholderText="" transparentPlaceholder />
            </Animated.View>
          )}
          <Animated.View key={`lomamix-current-backdrop-${preview?.videoId || preview?.id || 'none'}`} style={[StyleSheet.absoluteFillObject, layerStyles.backdropImage, {opacity: currentBackdropOpacity}]} collapsable={false}>
            <TrackArtwork uri={backdropArtworkUrl(currentTrack.artworkUrl)} extraUris={backdropArtworkUrl(currentTrack.artworkFallbackUrl)} videoId={currentTrack.videoId || currentTrack.id}
              blurRadius={24} resizeMode="cover" placeholderText=""
              onArtworkLoad={onIncomingBackdropLoad} onArtworkError={onIncomingBackdropError} />
          </Animated.View>
          {outgoing && (
            <Animated.View key="lomamix-outgoing-backdrop" pointerEvents="none" collapsable={false} style={[StyleSheet.absoluteFillObject, layerStyles.backdropImage, {opacity: outgoingBackdropOpacity}]}>
              <TrackArtwork uri={backdropArtworkUrl(outgoing.artworkUrl)} extraUris={backdropArtworkUrl(outgoing.artworkFallbackUrl)} videoId={outgoing.videoId || outgoing.id}
                blurRadius={24} resizeMode="cover" placeholderText="" transparentPlaceholder />
            </Animated.View>
          )}
          <View style={[StyleSheet.absoluteFillObject, styles.lyricsBackdropTint, layerStyles.backdropTint, {zIndex: 3}]} collapsable={false} />
        </Animated.View>
      )}
      <View collapsable={false} style={[styles.audioLayout, layerStyles.content, adaptiveLayout?.playerStacked && styles.audioLayoutStacked, isTVLayout && styles.audioLayoutTV, audioLyricsMode && isTVLayout && styles.lyricsLayoutTV]}>
        {!stackedLyrics && (
        <View style={audioLyricsMode && isTVLayout ? styles.lyricsArtworkColumn : adaptiveLayout?.playerStacked ? styles.artworkColumnStacked : undefined}>
        {artwork}
        {audioLyricsMode && isTVLayout && (
          <View style={[styles.trackInfo, styles.trackInfoTV, { width: artworkDisplayWidth }]}>
            <Text style={[styles.title, styles.lyricsTrackTitle]} numberOfLines={2}>{currentTrack?.title || '—'}</Text>
            <ArtistNameLink track={currentTrack} navigation={navigation} style={styles.artist} scrollProps={scrollProps} onFocus={touchVisibleControls} />
          </View>
        )}
        </View>
        )}

        <View style={[styles.audioPanel, isTVLayout && styles.audioPanelTV, audioLyricsMode && isTVLayout && styles.lyricsPanelTV, stackedLyrics && styles.lyricsPanelStacked]}>
          {!(audioLyricsMode && isTVLayout) && !stackedLyrics && <View style={[styles.trackInfo, isTVLayout && styles.trackInfoTV]}>
            <Text style={styles.title} numberOfLines={2}>{currentTrack?.title || '—'}</Text>
            <ArtistNameLink track={currentTrack} navigation={navigation} style={styles.artist} scrollProps={scrollProps} onFocus={touchVisibleControls} />
          </View>}

          {lyricsVisible && !controlsVisible && autoLyrics}
          {identityRow}
          {controlsVisible && (
            <Animated.View style={{ opacity: hudOpacity }}>
              {(preparingUrl ?? isLoading) && mediaType === 'video' && (
                <Text style={styles.preparingText}>Preparando URL do clipe…</Text>
              )}
              {(preparingUrl ?? isLoading) && mediaType === 'audio' && (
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
        style={[layerStyles.modals, {width: fullBleedWidth, height: screenHeight + overscan * 2, transform: [{translateY: scrollY}]}]}>
        {preferencesModal}
        {playerSettingsMenu}
        <AddToPlaylistModal
          visible={showAddToPlaylist}
          track={trackForPlaylistSave(currentTrack, mediaType)}
          onClose={closeAddToPlaylist}
        />
      </Animated.View>
    </ScrollView>
    )}
  </View>
  );
}

export default React.memo(PlayerAudioView);

const layerStyles = StyleSheet.create({
  // Windows stacked portrait: identity marginTop 24 and content
  // paddingBottom 24 are the exact chrome adaptiveLayout
  // subtracts from the lyrics height (paddingTop 16/20 + 24 + 24),
  // so lyrics + identity fill the tall window instead of the
  // lyrics squeezing at the top (Davi 0.5.3 portrait).
  stackedIdentity: {marginTop: 24},
  stackedContent: {paddingBottom: 24},
  // Container/scroll/content all stretch to the measured root: the
  // shared contentTV centers its column (alignSelf:'center',
  // maxWidth:1700), and any centering left in this chain offsets the
  // backdrop from x=0 and reopens grey bands on wide monitors. The
  // content column itself stays centered by audioLayoutTV inside.
  containerFull: {flex: 1, width: '100%', alignSelf: 'stretch', backgroundColor: '#121212'},
  // The shared contentTV caps the column at 1700 and centers it; the
  // backdrop lives INSIDE this content box, so on a wider full-screen
  // window it stopped short and left grey bars on both sides. The
  // percentage override below was not enough on RNW (ScrollView
  // content is measured against its children, so '100%' never proved
  // viewport width); the render now pins the content box to the
  // measured viewport width in DIP and gives the backdrop an explicit
  // viewport+2*overscan width. The layout itself stays centered via
  // audioLayoutTV. This style remains only as the first-frame
  // fallback before the root onLayout measurement arrives.
  fullWidthContent: {width: '100%', alignSelf: 'stretch'},
  // Backdrop inside the scroll content (see header): absolute over the
  // content box, one viewport tall, counter-translated on scroll.
  // Overscan 384 on every side: covers the content padding, the blur
  // rim, and a measured size still lagging the F11 presenter resize
  // by up to 384 DIP on either axis (192 was not enough in Davi's
  // 0.5.0 retest). Width/height are set explicitly at render time.
  backdrop: {position: 'absolute', top: -384, left: -384, zIndex: 0, elevation: 0},
  // Dim the blurred cover itself: on RNW the Composition image can paint
  // above its tint sibling, so alpha on the image over the #121212
  // container is the reliable dark layer (blur stays visible).
  backdropImage: {zIndex: 0, elevation: 0, opacity: 0.42},
  backdropTint: {zIndex: 1, elevation: 1, backgroundColor: 'rgba(12,12,15,0.38)'},
  content: {position: 'relative', zIndex: 1, elevation: 1},
  // Explicit app background: any strip the backdrop has not covered
  // yet during a presenter resize paints #121212, never the XAML
  // island's default grey.
  scroll: {flex: 1, width: '100%', alignSelf: 'stretch', zIndex: 1, elevation: 1, position: 'relative', backgroundColor: '#121212'},
  // Modal windows inside the scroll content (see above): absolute over
  // the content box, one viewport tall, counter-translated on scroll,
  // above the content (zIndex 1) with no elevation (an elevation layer
  // painted gray over the video surface in the video view).
  modals: {position: 'absolute', top: -384, left: -384, zIndex: 10, elevation: 0},
});
