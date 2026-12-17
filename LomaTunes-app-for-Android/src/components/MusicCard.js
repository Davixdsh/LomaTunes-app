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

export default function MusicCard({ track, onPress, variant = 'full' }) {
  const isCompact = variant === 'compact';
  const { width, height } = useWindowDimensions();
  const adaptiveLayout = getAdaptiveLayout(width, height);
  const isTVLayout = isCompact && adaptiveLayout.playerSideBySide;
  const compactSize = adaptiveLayout.cardSize;
  // Home cards prefer the cached hi-res cover (LRC.RED) over the
  // YouTube thumbnail whenever that cover is already known.
  const cachedCoverUrl = useCachedCover(track);

  const surfaceStyle = [styles.container, isCompact && styles.containerCompact, isCompact && { width: compactSize }];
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
      <View style={[styles.artwork, isCompact && styles.artworkCompact, isCompact && { width: compactSize, height: compactSize }]}>
        <TrackArtwork
          uri={sizedCoverUrl(cachedCoverUrl) || track.artworkUrl}
          extraUris={cachedCoverUrl ? track.artworkUrl : undefined}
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
