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

// Transport icons are the miniplayer's drawn shapes (MiniPlayerWindow.cpp):
// play is a solid triangle, pause is two bars, previous/next are a bar plus
// a triangle. Davi asked for the miniplayer icons IN the original Player,
// keeping the Player's colors: white shapes, play/pause on the green disc.
const PlayIcon = () => <View style={styles.playTriangle} />;
const PauseIcon = () => (
  <View style={styles.pauseBars}>
    <View style={styles.pauseBar} />
    <View style={styles.pauseBar} />
  </View>
);
const PreviousIcon = () => (
  <View style={styles.skipIcon}>
    <View style={styles.skipBar} />
    <View style={styles.triangleLeft} />
  </View>
);
const NextIcon = () => (
  <View style={styles.skipIcon}>
    <View style={styles.triangleRight} />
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
  playTriangle: {
    width: 0,
    height: 0,
    borderTopWidth: 15,
    borderBottomWidth: 15,
    borderLeftWidth: 24,
    borderTopColor: 'transparent',
    borderBottomColor: 'transparent',
    borderLeftColor: '#fff',
    marginLeft: 7,
    position: 'relative',
    zIndex: 2,
    elevation: 2,
  },
  pauseBars: {
    flexDirection: 'row',
    gap: 9,
    position: 'relative',
    zIndex: 2,
    elevation: 2,
  },
  pauseBar: {
    width: 8,
    height: 30,
    backgroundColor: '#fff',
  },
  skipIcon: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  skipBar: {
    width: 5,
    height: 28,
    backgroundColor: '#fff',
  },
  triangleLeft: {
    width: 0,
    height: 0,
    borderTopWidth: 14,
    borderBottomWidth: 14,
    borderRightWidth: 22,
    borderTopColor: 'transparent',
    borderBottomColor: 'transparent',
    borderRightColor: '#fff',
  },
  triangleRight: {
    width: 0,
    height: 0,
    borderTopWidth: 14,
    borderBottomWidth: 14,
    borderLeftWidth: 22,
    borderTopColor: 'transparent',
    borderBottomColor: 'transparent',
    borderLeftColor: '#fff',
  },
});
