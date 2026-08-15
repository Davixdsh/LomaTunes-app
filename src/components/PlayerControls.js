import React from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
} from 'react-native';
import Focusable from './Focusable';

const PlayIcon = () => <Text style={styles.iconText}>▶</Text>;
const PauseIcon = () => <Text style={styles.iconText}>⏸</Text>;
const NextIcon = () => <Text style={styles.iconText}>⏭</Text>;
const PreviousIcon = () => <Text style={styles.iconText}>⏮</Text>;

export default function PlayerControls({
  isPlaying = false,
  onPlayPause,
  onNext,
  onPrevious,
  isLoading = false,
  disabled = false,
  group = 'player',
}) {
  const handlePress = (action) => {
    if (!disabled && !isLoading) action?.();
  };

  const controls = [
    {
      id: 'player-previous',
      order: 1,
      action: onPrevious,
      style: styles.button,
      content: <PreviousIcon />,
    },
    {
      id: 'player-play-pause',
      order: 2,
      action: onPlayPause,
      style: styles.playButton,
      content: isLoading
        ? <ActivityIndicator size="large" color="#fff" />
        : isPlaying ? <PauseIcon /> : <PlayIcon />,
    },
    {
      id: 'player-next',
      order: 3,
      action: onNext,
      style: styles.button,
      content: <NextIcon />,
    },
  ];

  return (
    <View style={styles.container}>
      {controls.map((control) => (
        <Focusable
          key={control.id}
          id={control.id}
          group={group}
          order={control.order}
          focusable={!disabled && !isLoading}
          onPress={() => handlePress(control.action)}
        >
          <TouchableOpacity
            style={[control.style, disabled && styles.buttonDisabled]}
            onPress={() => handlePress(control.action)}
            disabled={disabled || isLoading}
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
    gap: 40,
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
  iconText: {
    fontSize: 28,
    color: '#fff',
  },
});
