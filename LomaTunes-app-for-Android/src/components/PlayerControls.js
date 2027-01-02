import React from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
} from 'react-native';
import Focusable from './Focusable';

const BackIcon = () => <Text style={styles.iconText}>‹</Text>;

// Transport icons are the miniplayer's shapes (MiniPlayerWindow.cpp):
// play is a solid triangle, pause is two bars, previous/next are a bar plus
// a triangle. Davi asked for the miniplayer icons IN the original Player,
// keeping the Player's colors: white shapes, play/pause on the green disc.
//
// The triangles are text glyphs (\u25B6 / \u25C0 with the text-presentation
// selector), NOT the CSS border trick: Davi's 0.3.1 recording showed RNW
// Fabric painting the zero-size bordered view as a solid white rectangle
// (previous/next were bar + rectangle, no triangle at all). The glyph is a
// real solid triangle on Android and Windows alike.
const PlayIcon = () => <Text style={styles.playGlyph}>{'\u25B6\uFE0E'}</Text>;
const PauseIcon = () => (
  <View style={styles.pauseBars}>
    <View style={styles.pauseBar} />
    <View style={styles.pauseBar} />
  </View>
);
const PreviousIcon = () => (
  <View style={styles.skipIcon}>
    <View style={styles.skipBar} />
    <Text style={styles.skipGlyph}>{'\u25C0\uFE0E'}</Text>
  </View>
);
const NextIcon = () => (
  <View style={styles.skipIcon}>
    <Text style={styles.skipGlyph}>{'\u25B6\uFE0E'}</Text>
    <View style={styles.skipBar} />
  </View>
);

export default function PlayerControls({
  isPlaying = false,
  onBack,
  onPlayPause,
  onNext,
  onPrevious,
  onMediaTypeChange,
  mediaType = 'audio',
  isLoading = false,
  disabled = false,
  group = 'player',
  scrollRef,
  scrollOffsetRef,
  onInteraction,
  // Compact version used in the video HUD: smaller margins/height so the
  // controls never fall outside the visible area on short screens.
  compact = false,
  // Narrow Player: play exactly centered, previous/next symmetric.
  narrow = false,
  // False only when the track is known to have no videoclip;
  // back-to-audio (mediaType video) always shows.
  showMediaToggle = true,
  // Windows clip HUD: the native island captures clicks
  // over the videoclip, so JS hit-tests press coordinates
  // against these window rects and dispatches the action.
  onControlLayout,
}) {
  // The loading state does NOT remove the controls from the focus tree or
  // disable the actions: each callback handles internally the case where the
  // media is not ready yet. Only the `disabled` prop (e.g. modal open) blocks.
  const handlePress = (action) => {
    if (!disabled) action?.();
  };

  const controls = [
    { id: 'player-back', order: 0, action: onBack, style: styles.button, compactStyle: styles.buttonCompact, content: <BackIcon /> },
    { id: 'player-previous', order: 1, label: 'Música anterior', action: onPrevious, style: styles.button, compactStyle: styles.buttonCompact, content: <PreviousIcon /> },
    {
      id: 'player-play-pause',
      order: 2,
      action: onPlayPause,
      style: styles.playButton,
      compactStyle: styles.playButtonCompact,
      // Loading never replaces the icon: Davi's recording showed the
      // green disc empty while loading (the white spinner alone is
      // nearly invisible on it). The play/pause shape stays painted and
      // the spinner overlays its corner.
      content: (
        <View style={styles.playIconWrap}>
          {isPlaying ? <PauseIcon /> : <PlayIcon />}
          {isLoading && (
            <ActivityIndicator size="small" color="#fff" style={styles.loadingSpinner} />
          )}
        </View>
      ),
    },
    { id: 'player-next', order: 3, label: 'Próxima música', action: onNext, style: styles.button, compactStyle: styles.buttonCompact, content: <NextIcon /> },
  ];

  if (onMediaTypeChange && (showMediaToggle || mediaType === 'video')) {
    controls.push({
      id: 'player-media-toggle',
      order: 4,
      action: () => onMediaTypeChange(mediaType === 'audio' ? 'video' : 'audio'),
      style: styles.mediaButton,
      compactStyle: styles.mediaButtonCompact,
      content: <Text style={styles.mediaButtonText}>{mediaType === 'audio' ? 'Ver videoclipe' : 'Voltar ao áudio'}</Text>,
    });
  }

  return (
    <View style={[styles.container, compact && styles.containerCompact, narrow && styles.containerNarrow]}>
      {controls.map((control) => (
        <Focusable
          key={control.id}
          id={control.id}
          group={group}
          order={control.order}
          focusable={!disabled}
          style={narrow && control.id === 'player-back'
            ? styles.backNarrow
            : narrow && control.id === 'player-media-toggle'
              ? styles.mediaNarrow
              : undefined}
          scrollRef={scrollRef}
          scrollOffsetRef={scrollOffsetRef}
          onFocus={onInteraction}
          onPress={() => {
            onInteraction?.();
            handlePress(control.action);
          }}
        >
          <TouchableOpacity
            ref={(node) => { control.node = node; }}
            onLayout={() => {
              if (!onControlLayout || !control.node?.measureInWindow) return;
              control.node.measureInWindow((x, y, width, height) => {
                onControlLayout(control.id, {x, y, width, height});
              });
            }}
            style={[control.style, compact && control.compactStyle, disabled && styles.buttonDisabled]}
            onPress={() => {
              onInteraction?.();
              handlePress(control.action);
            }}
            disabled={disabled}
            accessibilityLabel={control.label}
            focusable={false}
            activeOpacity={0.7}
          >
            {control.content}
          </TouchableOpacity>
        </Focusable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 22,
    marginBottom: 20,
  },
  containerCompact: {
    gap: 12,
    marginBottom: 10,
  },
  // Davi's narrow screenshot: back+previous+play+next centered as
  // one row pushed play right of screen center (back has no mirror
  // on the right). Narrow: back leaves the flow (absolute left),
  // previous/play/next center as an equal-sided group so play is
  // exactly centered, and the media toggle wraps to its own
  // centered row below. Wide layout is untouched.
  containerNarrow: {
    width: '100%',
    position: 'relative',
  },
  backNarrow: {
    position: 'absolute',
    left: 0,
    top: 8,
    zIndex: 2,
  },
  mediaNarrow: {
    flexBasis: '100%',
    alignItems: 'center',
  },
  button: {
    width: 64,
    height: 64,
    // Transparent transport buttons: the focus ring copies these
    // corners, so a circle hugs the icon instead of a square box
    // floating around it (Davi, TiVo 2027-01-01).
    borderRadius: 32,
    justifyContent: 'center',
    alignItems: 'center',
  },
  buttonCompact: {
    width: 54,
    height: 54,
  },
  buttonDisabled: {
    opacity: 0.4,
  },
  playButton: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: '#1DB954',
    justifyContent: 'center',
    alignItems: 'center',
  },
  playButtonCompact: {
    width: 68,
    height: 68,
    borderRadius: 34,
  },
  mediaButton: {
    minWidth: 118,
    minHeight: 58,
    paddingHorizontal: 16,
    borderRadius: 29,
    backgroundColor: '#282828',
    justifyContent: 'center',
    alignItems: 'center',
  },
  mediaButtonCompact: {
    minHeight: 50,
  },
  mediaButtonText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '700',
  },
  iconText: {
    fontSize: 28,
    lineHeight: 32,
    textAlign: 'center',
    color: '#fff',
    position: 'relative',
    zIndex: 2,
    elevation: 2,
  },
  // Miniplayer transport shapes, white on the Player's own colors. The
  // relative zIndex/elevation keeps them painted above the green
  // play/pause surface on Fabric/Composition.
  playIconWrap: {
    justifyContent: 'center',
    alignItems: 'center',
    position: 'relative',
    zIndex: 2,
    elevation: 2,
  },
  loadingSpinner: {
    position: 'absolute',
    right: -22,
    bottom: -18,
  },
  playGlyph: {
    fontSize: 30,
    lineHeight: 34,
    textAlign: 'center',
    color: '#fff',
    marginLeft: 6,
    includeFontPadding: false,
  },
  pauseBars: {
    flexDirection: 'row',
    gap: 9,
  },
  pauseBar: {
    width: 8,
    height: 30,
    backgroundColor: '#fff',
  },
  skipIcon: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  skipBar: {
    width: 5,
    height: 28,
    backgroundColor: '#fff',
  },
  skipGlyph: {
    fontSize: 26,
    lineHeight: 30,
    textAlign: 'center',
    color: '#fff',
    includeFontPadding: false,
  },
});
