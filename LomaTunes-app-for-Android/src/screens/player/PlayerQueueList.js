import React from 'react';
import {
  View,
  Text,
  ScrollView,
} from 'react-native';

import styles from './Player.styles';

/**
 * Player next-songs list, in both layouts:
 * - audio: section with title/subtitle inside the audio panel.
 * - video: list with its own scrolling inside the video HUD.
 */
export default function PlayerQueueList({
  variant,
  upcomingQueue,
  queueIndex,
  seedArtist,
  playlistName,
  renderQueueItem,
  videoQueueRef,
  videoQueueOffsetRef,
  onQueueScroll,
}) {
  if (variant === 'video') {
    const videoQueueScrollProps = {
      scrollRef: videoQueueRef,
      scrollOffsetRef: videoQueueOffsetRef,
    };
    return (
      <ScrollView
        ref={videoQueueRef}
        style={styles.videoQueueScroll}
        contentContainerStyle={styles.videoQueueContent}
        onScroll={event => onQueueScroll(event, videoQueueRef, videoQueueOffsetRef)}
        scrollEventThrottle={16}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
      >
        <Text style={styles.queueTitleVideo}>Próximas músicas</Text>
        {upcomingQueue.map((track, index) => renderQueueItem(track, queueIndex + 1 + index, videoQueueScrollProps))}
      </ScrollView>
    );
  }

  if (!upcomingQueue.length) return null;
  return (
    <View style={styles.queueSection}>
      <View style={styles.queueHeader}>
        <Text style={styles.queueTitle}>Próximas músicas</Text>
        {playlistName ? (
          <Text style={styles.queueSubtitle} numberOfLines={1}>
            da playlist {playlistName}
          </Text>
        ) : seedArtist ? (
          <Text style={styles.queueSubtitle} numberOfLines={1}>
            relacionadas a {seedArtist}
          </Text>
        ) : null}
      </View>
      {/* IMPORTANT: pass (track, index) explicitly. `map(renderQueueItem)`
          passed the ARRAY as the third argument (scrollProps), so the audio
          queue had no scrollRef and focus did not scroll the screen. */}
      {upcomingQueue.map((track, index) => renderQueueItem(track, queueIndex + 1 + index))}
    </View>
  );
}
