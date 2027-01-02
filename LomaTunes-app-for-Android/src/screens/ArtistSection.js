/**
 * Artist section full list - LomaTunes
 *
 * "Mais" on an artist row (Álbuns, Singles e EPs, Vídeos,
 * Apresentações ao vivo, Da sua biblioteca) opens the complete
 * list here, laid out like a playlist page.
 */
import React, { useRef } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity,
} from 'react-native';
import Focusable from '../components/Focusable';
import FocusManager from '../native/FocusManager';
import TrackArtwork from '../components/TrackArtwork';
import { prefetchLyricsForTrack } from '../services/lyricsService';
import { dedupeAudioVideoPairs } from '../utils/queuePairs';

export default function ArtistSectionScreen({ navigation, route }) {
  const title = route?.params?.title || 'Lista';
  const items = route?.params?.items || [];
  const kind = route?.params?.kind || 'video';
  const artistName = route?.params?.artistName || '';
  const scrollRef = useRef(null);
  const offsetRef = useRef(0);

  const openItem = (item, index) => {
    if (kind === 'album') {
      navigation.navigate('PlaylistDetail', {
        playlist: {
          id: item.id, youtubePlaylistId: item.id,
          name: item.title, artworkUrl: item.thumbnail || null,
        },
      });
      return;
    }
    const mapped = items.map((entry) => ({
      ...entry,
      id: entry.videoId || entry.id,
      artist: entry.artist || artistName,
      artworkUrl: entry.artworkUrl || entry.thumbnail || null,
      uri: entry.uri
        || `https://www.youtube.com/watch?v=${entry.videoId || entry.id}`,
    }));
    // Audio section: ATV/OMV pair is one queue slot. Video
    // section (explicit clips) stays exactly as listed.
    const prepared = kind === 'video'
      ? { queue: mapped, index }
      : dedupeAudioVideoPairs(mapped, index);
    const queue = prepared.queue;
    prefetchLyricsForTrack(queue[prepared.index]).catch(() => {});
    navigation.navigate('Player', {
      track: queue[prepared.index], queue,
      initialIndex: prepared.index,
      playlistName: title, queueSource: 'artist',
      initialMediaType: kind === 'video' ? 'video' : 'audio',
      reattachTrackUri: null,
    });
  };

  return (
    <ScrollView ref={scrollRef} style={styles.container}
      contentContainerStyle={styles.content}
      onScroll={(e) => FocusManager.trackScroll(scrollRef, offsetRef, e)}
      scrollEventThrottle={16} showsVerticalScrollIndicator>
      <Focusable id="artist-section-back" group="artistsection" order={0}
        scrollRef={scrollRef} scrollOffsetRef={offsetRef}
        onPress={() => navigation.goBack()}>
        <TouchableOpacity focusable={false} style={styles.back}
          onPress={() => navigation.goBack()}>
          <Text style={styles.backText}>‹ Voltar</Text>
        </TouchableOpacity>
      </Focusable>
      <Text style={styles.title}>{title}</Text>
      {!!artistName && <Text style={styles.subtitle}>{artistName}</Text>}
      {items.map((item, index) => (
        <Focusable key={item.videoId || item.id || `section-${index}`}
          id={`artist-section-${index}`} group="artistsection"
          order={10 + index}
          scrollRef={scrollRef} scrollOffsetRef={offsetRef}
          onPress={() => openItem(item, index)}>
          <TouchableOpacity focusable={false} style={styles.row}
            onPress={() => openItem(item, index)}>
            <View style={[styles.artwork,
              kind !== 'album' && styles.artworkWide]}>
              <TrackArtwork uri={item.thumbnail || item.artworkUrl}
                style={styles.fillImage}
                placeholderText={kind === 'album' ? '♫' : '▶'} />
            </View>
            <View style={styles.info}>
              <Text style={styles.rowTitle} numberOfLines={2}>
                {item.title}
              </Text>
              {!!(item.subtitle || item.artist) && (
                <Text style={styles.rowSubtitle} numberOfLines={1}>
                  {item.subtitle || item.artist}
                </Text>
              )}
            </View>
          </TouchableOpacity>
        </Focusable>
      ))}
      {items.length === 0 && (
        <Text style={styles.emptyText}>Nada por aqui ainda.</Text>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#121212' },
  content: {
    padding: 20, paddingBottom: 46, width: '100%',
    maxWidth: 1100, alignSelf: 'center',
  },
  back: { alignSelf: 'flex-start', paddingVertical: 6, paddingRight: 16 },
  backText: { color: '#fff', fontSize: 16, fontWeight: '600' },
  title: { color: '#fff', fontSize: 30, fontWeight: 'bold', marginTop: 10 },
  subtitle: { color: '#b3b3b3', fontSize: 15, marginTop: 4, marginBottom: 18 },
  emptyText: { color: '#727272', fontSize: 14, fontStyle: 'italic' },
  row: {
    flexDirection: 'row', alignItems: 'center', paddingVertical: 8,
    borderBottomWidth: 1, borderBottomColor: '#282828',
  },
  artwork: {
    width: 64, height: 64, borderRadius: 6, overflow: 'hidden',
    marginRight: 14, backgroundColor: '#282828',
  },
  artworkWide: { width: 112, height: 64 },
  fillImage: { width: '100%', height: '100%' },
  info: { flex: 1 },
  rowTitle: { color: '#fff', fontSize: 16, marginBottom: 2 },
  rowSubtitle: { color: '#727272', fontSize: 14 },
});
