import React, {useEffect, useState} from 'react';
import {Platform, StyleSheet, Text, View} from 'react-native';
// Shared code imported directly from the Android project (no duplication).
// playbackAlignment is the audio<->videoclipe sync rule already used on Android.
import {alignedPlaybackPosition} from '../../LomaTunes-app-for-Android/src/utils/playbackAlignment';
import {isAvailable, getPythonStatus} from './adapters/YtDlpBridge.windows';

export default function App() {
  const [python, setPython] = useState('verificando…');
  useEffect(() => {
    let alive = true;
    getPythonStatus()
      .then(s => alive && setPython(s?.success ? `CPython ${s.python_version ?? ''} · yt-dlp ${s.yt_dlp_version ?? '?'}` : (s?.error ?? 'indisponível')))
      .catch(e => alive && setPython(String(e?.message ?? e)));
    return () => { alive = false; };
  }, []);
  return (
    <View style={styles.root}>
      <Text style={styles.title}>LomaTunes</Text>
      <Text style={styles.sub}>Windows · React Native {Platform.OS} · New Architecture (Fabric)</Text>
      <Text style={styles.line}>Python incorporado: {isAvailable() ? python : 'módulo nativo ainda não registrado neste build'}</Text>
      <Text style={styles.line}>Código compartilhado Android: sincronização áudio/vídeo em {alignedPlaybackPosition(60000, 'audio', 'video', 29000)} ms (exemplo)</Text>
    </View>
  );
}
const styles = StyleSheet.create({
  root: {flex: 1, backgroundColor: '#0f0f0f', alignItems: 'center', justifyContent: 'center', padding: 32},
  title: {color: '#fff', fontSize: 40, fontWeight: '700'},
  sub: {color: '#aaa', fontSize: 16, marginTop: 8},
  line: {color: '#ddd', fontSize: 14, marginTop: 16, textAlign: 'center'},
});
