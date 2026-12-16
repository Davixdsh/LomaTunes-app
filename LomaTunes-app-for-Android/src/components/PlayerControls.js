import React from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
} from 'react-native';
import Focusable from './Focusable';

// Icons are drawn with Views, never Unicode glyphs: glyph shapes depend on
// the platform font (Android vs Windows rendered them differently). Every
// drawing fits the same 28x28 box the 28pt glyphs occupied, in white.
const BackIcon = () => (
  <View style={styles.iconBox}>
    <View style={[styles.chevronBar, styles.chevronBarTop]} />
    <View style={[styles.chevronBar, styles.chevronBarBottom]} />
  </View>
);
const PlayIcon = () => (
  <View style={styles.iconBox}>
    <View style={styles.playTriangle} />
  </View>
);
const PauseIcon = () => (
  <View style={[styles.iconBox, styles.iconRow]}>
    <View style={styles.pauseBar} />
    <View style={styles.pauseBar} />
  </View>
);
const NextIcon = () => (
  <View style={[styles.iconBox, styles.iconRow]}>
    <View style={styles.skipTriangleNext} />
    <View style={styles.skipBar} />
  </View>
);
const PreviousIcon = () => (
  <View style={[styles.iconBox, styles.iconRow]}>
    <View style={styles.skipBar} />
    <View style={styles.skipTrianglePrevious} />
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
}) {
  // The loading state does NOT remove the controls from the focus tree or
  // disable the actions: each callback handles internally the case where the
  // media is not ready yet. Only the `disabled` prop (e.g. modal open) blocks.
  const handlePress = (action) => {
    if (!disabled) action?.();
  };

  const controls = [
    { id: 'player-back', order: 0, action: onBack, style: styles.button, compactStyle: styles.buttonCompact, content: <BackIcon /> },
    { id: 'player-previous', order: 1, action: onPrevious, style: styles.button, compactStyle: styles.buttonCompact, content: <PreviousIcon /> },
    {
      id: 'player-play-pause',
      order: 2,
      action: onPlayPause,
      style: styles.playButton,
      compactStyle: styles.playButtonCompact,
      content: isLoading
        ? <ActivityIndicator size="large" color="#fff" />
        : isPlaying ? <PauseIcon /> : <PlayIcon />,
    },
    { id: 'player-next', order: 3, action: onNext, style: styles.button, compactStyle: styles.buttonCompact, content: <NextIcon /> },
  ];

  if (onMediaTypeChange) {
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
    <View style={[styles.container, compact && styles.containerCompact]}>
      {controls.map((control) => (
        <Focusable
          key={control.id}
          id={control.id}
          group={group}
          order={control.order}
          focusable={!disabled}
          scrollRef={scrollRef}
          scrollOffsetRef={scrollOffsetRef}
          onFocus={onInteraction}
          onPress={() => {
            onInteraction?.();
            handlePress(control.action);
          }}
        >
          <TouchableOpacity
            style={[control.style, compact && control.compactStyle, disabled && styles.buttonDisabled]}
            onPress={() => {
              onInteraction?.();
              handlePress(control.action);
            }}
            disabled={disabled}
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
  button: {
    width: 64,
    height: 64,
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
  iconBox: {
    width: 28,
    height: 28,
    justifyContent: 'center',
    alignItems: 'center',
  },
  iconRow: {
    flexDirection: 'row',
    gap: 4,
  },
  playTriangle: {
    width: 0,
    height: 0,
    marginLeft: 4,
    borderTopWidth: 13,
    borderBottomWidth: 13,
    borderLeftWidth: 22,
    borderTopColor: 'transparent',
    borderBottomColor: 'transparent',
    borderLeftColor: '#fff',
  },
  pauseBar: {
    width: 8,
    height: 26,
    backgroundColor: '#fff',
  },
  skipTriangleNext: {
    width: 0,
    height: 0,
    borderTopWidth: 11,
    borderBottomWidth: 11,
    borderLeftWidth: 17,
    borderTopColor: 'transparent',
    borderBottomColor: 'transparent',
    borderLeftColor: '#fff',
  },
  skipTrianglePrevious: {
    width: 0,
    height: 0,
    borderTopWidth: 11,
    borderBottomWidth: 11,
    borderRightWidth: 17,
    borderTopColor: 'transparent',
    borderBottomColor: 'transparent',
    borderRightColor: '#fff',
  },
  skipBar: {
    width: 5,
    height: 22,
    backgroundColor: '#fff',
  },
  chevronBar: {
    position: 'absolute',
    left: 5,
    width: 18,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#fff',
  },
  chevronBarTop: {
    top: 6,
    transform: [{ rotate: '-45deg' }],
  },
  chevronBarBottom: {
    top: 18,
    transform: [{ rotate: '45deg' }],
  },
});
