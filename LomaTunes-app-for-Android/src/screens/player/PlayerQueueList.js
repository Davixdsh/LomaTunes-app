import React from 'react';
import {
  View,
  Text,
  ScrollView,
} from 'react-native';

import styles from './Player.styles';

/**
 * Player recommendations (next songs), in both layouts:
 * - audio: grid below the cover (4 cards per row wide, 2 bigger
 *   per row on narrow screens; cover, title,
 *   artist, duration per card).
 * - video: list with its own scrolling inside the video HUD.
 */
// Memoized with a stable upcomingQueue (useMemo in Player) and
// stable renderQueueItem (useCallback in usePlayerQueue): the
// 500ms position publish re-renders Player, not these 50 cards.
function PlayerQueueList({
  variant,
  upcomingQueue,
  queueIndex,
  seedArtist,
  queueSource,
  playlistName,
  renderQueueItem,
  videoQueueRef,
  videoQueueOffsetRef,
  onQueueScroll,
  scrollEnabled = true,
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
        scrollEnabled={scrollEnabled}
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
        ) : queueSource === 'web-youtube' ? (
          <Text style={styles.queueSubtitle} numberOfLines={1}>
            da sua conta do YouTube
          </Text>
        ) : queueSource === 'web-account' ? (
          <Text style={styles.queueSubtitle} numberOfLines={1}>
            da sua conta do YouTube Music
          </Text>
        ) : queueSource === 'web-unproven' ? (
          <Text style={styles.queueSubtitle} numberOfLines={1}>
            conta não reconhecida pelo YouTube Music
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
      <View style={styles.queueGrid}>
        {upcomingQueue.map((track, index) => renderQueueItem(track, queueIndex + 1 + index, undefined, 'grid'))}
      </View>
    </View>
  );
}

export default React.memo(PlayerQueueList);
