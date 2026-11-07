import React, { useState, useEffect } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { getPrefetchedStream, getPrefetchState, onPrefetchChange } from '../services/prefetchService';

export default function PlaybackReadiness({ track, mediaType, loading, dataSaver = false, audioSource }) {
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
    if (getPrefetchedStream(track, type)) return `${name}: URL pronta${state?.latencyMs != null ? ` · ${state.latencyMs} ms` : ''}`;
    if (mediaType === type && !loading) return `${name}: modo atual`;
    if (state?.status === 'error') return `${name}: indisponível nesta tentativa`;
    if (dataSaver && type === 'video') return `${name}: sob demanda`;
    return `${name}: preparando`;
  };
  return <View style={styles.container}><Text style={styles.text}>{label('audio')}</Text><Text style={styles.text}>{label('video')}</Text>{audioSource?.playableFallback && <Text style={styles.text}>Áudio original · estúdio ainda não confirmado</Text>}</View>;
}
const styles = StyleSheet.create({ container: { paddingVertical: 6, gap: 3 }, text: { color: '#b3b3b3', fontSize: 13 } });
