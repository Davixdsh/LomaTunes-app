/**
 * MusicCard Component - LomaTunes Mobile
 * 
 * Reusable component for showing a song's information.
 * 
 * Variants:
 * - compact: Smaller card for horizontal lists
 * - full: Full card for vertical lists
 * 
 * Props:
 * - track: Object with the song data (title, artist, artworkUrl, etc.)
 * - onPress: Function called when tapping the card
 * - variant: 'compact' | 'full' (default: 'full')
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
import useCachedCover from './useCachedCover';
import { sizedCoverUrl } from '../services/coverCacheService';
import { useFocusTarget } from './Focusable';
import { getAdaptiveLayout } from '../utils/adaptiveLayout';

export default function MusicCard({ track, onPress, variant = 'full', artworkAspect }) {
  const isCompact = variant === 'compact';
  const { width, height } = useWindowDimensions();
  const adaptiveLayout = getAdaptiveLayout(width, height);
  const isTVLayout = isCompact && adaptiveLayout.playerSideBySide;
  const compactSize = adaptiveLayout.cardSize;
  // Shelf artwork keeps the proportion the server delivered: album /
  // playlist / artist art is square, video thumbnails are 16:9.
  // Forcing a video cover into the square box letterboxed it with a
  // grey band on top (Favoritos antigos, 0.6.1 photo); the shelf
  // passes one aspect for the whole row so cards stay uniform.
  const aspect = Number(artworkAspect) > 0
    ? Number(artworkAspect)
    : (Number(track.artworkAspect) > 0 ? Number(track.artworkAspect) : 1);
  const wideArtwork = isCompact && aspect > 1.3;
  // Video covers keep the square covers' height and grow wider
  // instead of shrinking into the square width (Davi, 2026-12-21):
  // same height as the square icons, still rectangular 16:9.
  const artworkHeight = isCompact ? compactSize : undefined;
  const artworkWidth = isCompact
    ? Math.round(compactSize * (wideArtwork ? 16 / 9 : 1))
    : undefined;
  // Home cards prefer the cached hi-res cover (LRC.RED) over the
  // YouTube thumbnail whenever that cover is already known.
  const cachedCoverUrl = useCachedCover(track);

  const surfaceStyle = [styles.container, isCompact && styles.containerCompact, isCompact && { width: artworkWidth }];
  const onSurfaceLayout = useFocusTarget(surfaceStyle);

  return (
    <TouchableOpacity
      focusable={false}
      style={surfaceStyle}
      onLayout={onSurfaceLayout}
      onPress={() => onPress?.(track)}
      activeOpacity={0.7}
    >
      {/* Song artwork: fills the reserved space even in formats
          different from the space (uses stretch + URL fallback). */}
      <View style={[styles.artwork, isCompact && styles.artworkCompact, isCompact && { width: artworkWidth, height: artworkHeight }]}>
        <TrackArtwork
          resizeMode="cover"
          uri={wideArtwork
            ? (track.artworkUrl || sizedCoverUrl(cachedCoverUrl))
            : (sizedCoverUrl(cachedCoverUrl) || track.artworkUrl)}
          extraUris={wideArtwork
            ? sizedCoverUrl(cachedCoverUrl)
            : (cachedCoverUrl ? track.artworkUrl : undefined)}
          videoId={track.id || track.videoId}
          style={styles.artworkImage}
          placeholderText="♪"
        />
      </View>

      {/* Song information */}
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
 * Format a duration in milliseconds as MM:SS
 */
export function formatDuration(ms) {
  if (!ms || !isFinite(ms)) return '0:00';
  const seconds = Math.floor(ms / 1000);
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
