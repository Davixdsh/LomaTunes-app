/**
 * Controles de reprodução com três alvos independentes para D-pad.
 */

import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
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
  const canPress = !disabled && !isLoading;
  const press = action => {
    if (canPress) action?.();
  };

  return (
    <View style={styles.container}>
      <Focusable id="player-previous" group={group} order={0} onPress={() => press(onPrevious)}>
        <TouchableOpacity
          style={[styles.button, disabled && styles.buttonDisabled]}
          onPress={() => press(onPrevious)}
          disabled={!canPress}
          activeOpacity={0.7}
        >
          <PreviousIcon />
        </TouchableOpacity>
      </Focusable>

      <Focusable id="player-play-pause" group={group} order={1} onPress={() => press(onPlayPause)}>
        <TouchableOpacity
          style={[styles.playButton, disabled && styles.playButtonDisabled]}
          onPress={() => press(onPlayPause)}
          disabled={!canPress}
          activeOpacity={0.7}
        >
          {isLoading ? <ActivityIndicator size="large" color="#fff" /> : isPlaying ? <PauseIcon /> : <PlayIcon />}
        </TouchableOpacity>
      </Focusable>

      <Focusable id="player-next" group={group} order={2} onPress={() => press(onNext)}>
        <TouchableOpacity
          style={[styles.button, disabled && styles.buttonDisabled]}
          onPress={() => press(onNext)}
          disabled={!canPress}
          activeOpacity={0.7}
        >
          <NextIcon />
        </TouchableOpacity>
      </Focusable>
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
    width: 56,
    height: 56,
    justifyContent: 'center',
    alignItems: 'center',
  },
  buttonDisabled: { opacity: 0.4 },
  playButton: {
    width: 76,
    height: 76,
    borderRadius: 38,
    backgroundColor: '#1DB954',
    justifyContent: 'center',
    alignItems: 'center',
  },
  playButtonDisabled: { backgroundColor: '#1a7a3a' },
  iconText: { fontSize: 28, color: '#fff' },
});
