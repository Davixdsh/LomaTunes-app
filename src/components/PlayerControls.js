/**
 * PlayerControls Component - LomaTunes Mobile
 * 
 * Componente de controles de reprodução de música.
 * 
 * Funcionalidades:
 * - Play/Pause
 * - Próxima música
 * - Música anterior
 * - Indicador de carregamento
 * 
 * Props:
 * - isPlaying: boolean - Se está reproduzindo
 * - onPlayPause: () => void - Função play/pause
 * - onNext: () => void - Próxima música
 * - onPrevious: () => void - Música anterior
 * - isLoading: boolean - Se está carregando
 * - disabled: boolean - Se os controles estão desabilitados
 */

import React from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
} from 'react-native';

// Ícones usando Unicode emoji (funciona em todas as plataformas)
const PlayIcon = () => (
  <Text style={styles.iconText}>▶</Text>
);

const PauseIcon = () => (
  <Text style={styles.iconText}>⏸</Text>
);

const NextIcon = () => (
  <Text style={styles.iconText}>⏭</Text>
);

const PreviousIcon = () => (
  <Text style={styles.iconText}>⏮</Text>
);

export default function PlayerControls({
  isPlaying = false,
  onPlayPause,
  onNext,
  onPrevious,
  isLoading = false,
  disabled = false,
}) {
  const handlePress = (action) => {
    if (!disabled && !isLoading) {
      action?.();
    }
  };

  return (
    <View style={styles.container}>
      {/* Botão Anterior */}
      <TouchableOpacity
        style={[styles.button, disabled && styles.buttonDisabled]}
        onPress={() => handlePress(onPrevious)}
        disabled={disabled || isLoading}
        activeOpacity={0.7}
      >
        <PreviousIcon />
      </TouchableOpacity>

      {/* Botão Play/Pause Principal */}
      <TouchableOpacity
        style={[
          styles.playButton,
          disabled && styles.playButtonDisabled,
        ]}
        onPress={() => handlePress(onPlayPause)}
        disabled={disabled || isLoading}
        activeOpacity={0.7}
      >
        {isLoading ? (
          <ActivityIndicator size="large" color="#fff" />
        ) : isPlaying ? (
          <PauseIcon />
        ) : (
          <PlayIcon />
        )}
      </TouchableOpacity>

      {/* Botão Próximo */}
      <TouchableOpacity
        style={[styles.button, disabled && styles.buttonDisabled]}
        onPress={() => handlePress(onNext)}
        disabled={disabled || isLoading}
        activeOpacity={0.7}
      >
        <NextIcon />
      </TouchableOpacity>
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
    width: 48,
    height: 48,
    justifyContent: 'center',
    alignItems: 'center',
  },
  buttonDisabled: {
    opacity: 0.4,
  },
  playButton: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: '#1DB954',
    justifyContent: 'center',
    alignItems: 'center',
  },
  playButtonDisabled: {
    backgroundColor: '#1a7a3a',
  },
  iconText: {
    fontSize: 28,
    color: '#fff',
  },
});
