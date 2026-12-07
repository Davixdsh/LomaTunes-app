import React from 'react';
import {
  View,
  Text,
  ScrollView,
} from 'react-native';

import styles from './Player.styles';

/**
 * Lista de próximas músicas do Player, nos dois layouts:
 * - audio: seção com título/subtítulo dentro do painel de áudio.
 * - video: lista com rolagem própria dentro do HUD de vídeo.
 */
export default function PlayerQueueList({
  variant,
  upcomingQueue,
  queueIndex,
  seedArtist,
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
        {seedArtist ? (
          <Text style={styles.queueSubtitle} numberOfLines={1}>
            relacionadas a {seedArtist}
          </Text>
        ) : null}
      </View>
      {/* IMPORTANTE: passar (track, index) explicitamente. `map(renderQueueItem)`
          passava o ARRAY como terceiro argumento (scrollProps), então a fila de
          áudio ficava sem scrollRef e o foco não rolava a tela. */}
      {upcomingQueue.map((track, index) => renderQueueItem(track, queueIndex + 1 + index))}
    </View>
  );
}
