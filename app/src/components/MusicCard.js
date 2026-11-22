/**
 * MusicCard Component - LomaTunes Mobile
 * 
 * Componente reutilizável para exibir informações de uma música.
 * 
 * Variantes:
 * - compact: Card menor para listas horizontais
 * - full: Card completo para listas verticais
 * 
 * Props:
 * - track: Objeto com dados da música (title, artist, artworkUrl, etc.)
 * - onPress: Função chamada ao tocar no card
 * - variant: 'compact' | 'full' (padrão: 'full')
 */

import React from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  useWindowDimensions,
} from 'react-native';

import TrackArtwork from './TrackArtwork';
import { useFocusTarget } from './Focusable';

export default function MusicCard({ track, onPress, variant = 'full' }) {
  const isCompact = variant === 'compact';
  const { width, height } = useWindowDimensions();
  const isTVLayout = isCompact && width >= 800 && width > height;
  const compactSize = isTVLayout ? Math.max(180, Math.min(250, width / 7)) : 150;

  const surfaceStyle = [styles.container, isCompact && styles.containerCompact, isTVLayout && { width: compactSize }];
  const onSurfaceLayout = useFocusTarget(surfaceStyle);

  return (
    <TouchableOpacity
      focusable={false}
      style={surfaceStyle}
      onLayout={onSurfaceLayout}
      onPress={() => onPress?.(track)}
      activeOpacity={0.7}
    >
      {/* Capa da música: preenche o espaço reservado mesmo em formatos
          diferentes do espaço (usa stretch + fallback de URLs). */}
      <View style={[styles.artwork, isCompact && styles.artworkCompact, isTVLayout && { width: compactSize, height: compactSize }]}>
        <TrackArtwork
          uri={track.artworkUrl}
          videoId={track.id || track.videoId}
          style={styles.artworkImage}
          placeholderText="♪"
        />
      </View>

      {/* Informações da música */}
      <View style={[styles.info, isCompact && styles.infoCompact]}>
        <Text
          style={[styles.title, isCompact && styles.titleCompact, isTVLayout && styles.titleTV]}
          numberOfLines={1}
        >
          {track.title || 'Sem título'}
        </Text>
        {!isCompact && (
          <Text style={styles.artist} numberOfLines={1}>
            {track.artist || track.author || 'Desconhecido'}
          </Text>
        )}
        {isCompact && track.count !== undefined && (
          <Text style={styles.count}>{track.count} plays</Text>
        )}
      </View>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: '#282828',
    borderRadius: 8,
    overflow: 'hidden',
    marginBottom: 10,
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
  },
  containerCompact: {
    width: 150,
    marginRight: 15,
    flexDirection: 'column',
    alignItems: 'flex-start',
    padding: 0,
  },
  artwork: {
    width: 56,
    height: 56,
    borderRadius: 6,
    overflow: 'hidden',
    marginRight: 12,
  },
  artworkCompact: {
    width: '100%',
    height: 150,
    marginRight: 0,
    marginBottom: 8,
  },
  artworkImage: {
    width: '100%',
    height: '100%',
  },
  artworkPlaceholder: {
    width: '100%',
    height: '100%',
    backgroundColor: '#3d3d3d',
    justifyContent: 'center',
    alignItems: 'center',
  },
  artworkPlaceholderText: {
    fontSize: 24,
    color: '#727272',
  },
  info: {
    flex: 1,
  },
  infoCompact: {
    width: '100%',
  },
  title: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
    marginBottom: 2,
  },
  titleCompact: {
    fontSize: 14,
    marginBottom: 4,
  },
  titleTV: {
    fontSize: 18,
  },
  artist: {
    color: '#b3b3b3',
    fontSize: 14,
  },
  count: {
    color: '#727272',
    fontSize: 12,
  },
});

/**
 * Formata duração de milissegundos para MM:SS
 */
export function formatDuration(ms) {
  if (!ms || !isFinite(ms)) return '0:00';
  const seconds = Math.floor(ms / 1000);
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
