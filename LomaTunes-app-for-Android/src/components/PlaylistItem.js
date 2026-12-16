/**
 * PlaylistItem Component - LomaTunes Mobile
 * 
 * Component for showing a playlist item in the list.
 * 
 * Props:
 * - playlist: Object with the playlist data (name, trackCount, artworkUrl, etc.)
 * - onPress: Function called when tapping the item
 * - onLongPress: Function called on long press (optional)
 */

import React from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
} from 'react-native';

import TrackArtwork from './TrackArtwork';
import { useFocusTarget } from './Focusable';

export default function PlaylistItem({ 
  playlist, 
  onPress, 
  onLongPress 
}) {
  const onSurfaceLayout = useFocusTarget(styles.container);
  return (
    <TouchableOpacity
      focusable={false}
      style={styles.container}
      onLayout={onSurfaceLayout}
      onPress={() => onPress?.(playlist)}
      onLongPress={() => onLongPress?.(playlist)}
      activeOpacity={0.7}
    >
      {/* Playlist artwork: fills the space even in different formats
          (stretch + URL fallback on failure). */}
      <View style={styles.artwork}>
        <TrackArtwork
          uri={playlist.artworkUrl}
          style={styles.artworkImage}
          placeholderText="♫"
        />
      </View>

      {/* Playlist information */}
      <View style={styles.info}>
        <Text style={styles.name} numberOfLines={1}>
          {playlist.name || 'Sem nome'}
        </Text>
        {playlist.description ? (
          <Text style={styles.description} numberOfLines={1}>
            {playlist.description}
          </Text>
        ) : null}
        <Text style={styles.trackCount}>
          {playlist.trackCount || 0} música{(playlist.trackCount || 0) !== 1 ? 's' : ''}
        </Text>
      </View>

      {/* Arrow icon */}
      <View style={styles.arrow}>
        <Text style={styles.arrowText}>›</Text>
      </View>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#282828',
    borderRadius: 8,
    padding: 12,
    marginBottom: 10,
  },
  artwork: {
    width: 56,
    height: 56,
    borderRadius: 6,
    overflow: 'hidden',
    marginRight: 12,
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
  name: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
    marginBottom: 2,
  },
  description: {
    color: '#727272',
    fontSize: 12,
    marginBottom: 2,
  },
  trackCount: {
    color: '#b3b3b3',
    fontSize: 12,
  },
  arrow: {
    marginLeft: 10,
  },
  arrowText: {
    color: '#727272',
    fontSize: 24,
  },
});
