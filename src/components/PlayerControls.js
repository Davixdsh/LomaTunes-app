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
const PlayIcon = () => <Text style={styles.iconText}>▶</Text>;
const PauseIcon = () => <Text style={styles.iconText}>⏸</Text>;
const NextIcon = () => <Text style={styles.iconText}>⏭</Text>;
const PreviousIcon = () => <Text style={styles.iconText}>⏮</Text>;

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
}) {
  // O estado de carregamento NÃO remove os controles da árvore de foco nem
  // desabilita as ações: cada callback trata internamente o caso de a mídia
  // ainda não estar pronta. Só a prop `disabled` (ex.: modal aberto) bloqueia.
  const handlePress = (action) => {
    if (!disabled) action?.();
  };

  const controls = [
    { id: 'player-back', order: 0, action: onBack, style: styles.button, content: <BackIcon /> },
    { id: 'player-previous', order: 1, action: onPrevious, style: styles.button, content: <PreviousIcon /> },
    {
      id: 'player-play-pause',
      order: 2,
      action: onPlayPause,
      style: styles.playButton,
      content: isLoading
        ? <ActivityIndicator size="large" color="#fff" />
        : isPlaying ? <PauseIcon /> : <PlayIcon />,
    },
    { id: 'player-next', order: 3, action: onNext, style: styles.button, content: <NextIcon /> },
  ];

  if (onMediaTypeChange) {
    controls.push({
      id: 'player-media-toggle',
      order: 4,
      action: () => onMediaTypeChange(mediaType === 'audio' ? 'video' : 'audio'),
      style: styles.mediaButton,
      content: <Text style={styles.mediaButtonText}>{mediaType === 'audio' ? '🎬 Vídeo' : '🎵 Áudio'}</Text>,
    });
  }

  return (
    <View style={styles.container}>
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
            style={[control.style, disabled && styles.buttonDisabled]}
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
  button: {
    width: 64,
    height: 64,
    justifyContent: 'center',
    alignItems: 'center',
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
  mediaButton: {
    minWidth: 118,
    minHeight: 58,
    paddingHorizontal: 16,
    borderRadius: 29,
    backgroundColor: '#282828',
    justifyContent: 'center',
    alignItems: 'center',
  },
  mediaButtonText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '700',
  },
  iconText: {
    fontSize: 28,
    color: '#fff',
  },
});
