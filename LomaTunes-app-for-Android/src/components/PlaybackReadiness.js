import React, { useState, useEffect } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { getPrefetchedStream, getPrefetchState, onPrefetchChange } from '../services/prefetchService';

export default function PlaybackReadiness({ track, mediaType, loading }) {
  const [, refresh] = useState(0);
  useEffect(() => {
    const update = () => refresh(value => value + 1);
    const unsubscribe = onPrefetchChange(update);
    const timer = setInterval(update, 15000);
    return () => { unsubscribe(); clearInterval(timer); };
  }, []);
  if (!track) return null;
  const label = type => {
    const name = type === 'audio' ? 'Áudio' : 'Clipe';
    const state = getPrefetchState(track, type);
    // Honest labels only (Davi, 0.6.5): "preparando" is a real
    // downloading state, never the default. The current mode is the
    // current mode even while something else loads, and a clip with
    // no delivered counterpart says so instead of preparing forever.
    if (mediaType === type) return `${name}: modo atual`;
    if (type === 'video' && state?.status === 'unavailable') return 'Clipe: sem videoclipe oficial';
    if (getPrefetchedStream(track, type)) return `${name}: URL pronta${state?.latencyMs != null ? ` · ${state.latencyMs} ms` : ''}`;
    if (state?.status === 'downloading') return `${name}: preparando`;
    if (state?.status === 'error') return `${name}: indisponível nesta tentativa`;
    if (type === 'video') {
      return track.counterpart ? 'Clipe: disponível' : 'Clipe: sem videoclipe oficial';
    }
    return `${name}: não preparado`;
  };
  return <View style={styles.container}><Text style={styles.text}>{label('audio')}</Text><Text style={styles.text}>{label('video')}</Text></View>;
}
const styles = StyleSheet.create({ container: { paddingVertical: 6, gap: 3 }, text: { color: '#b3b3b3', fontSize: 13 } });
