import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  ActivityIndicator, FlatList, Image, Pressable, StyleSheet, Text,
  TextInput, useWindowDimensions, View,
} from 'react-native';
// Shared Android screens/services are imported directly; no copied player,
// queue or lyrics logic lives in the Windows project.
import PlayerScreen from '../../LomaTunes-app-for-Android/src/screens/Player';
import {searchTracks} from '../../LomaTunes-app-for-Android/src/services/searchService';
import {isAvailable, getPythonStatus} from './adapters/YtDlpBridge.windows';
import {onMediaButton} from './adapters/expo-av.windows';

export default function App() {
  const {width} = useWindowDimensions();
  const [query, setQuery] = useState('');
  const [tracks, setTracks] = useState([]);
  const [selected, setSelected] = useState(null); // {track, queue, index}
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [python, setPython] = useState('verificando…');
  const searchGeneration = useRef(0);

  useEffect(() => {
    // Native logger -> startup.log: proves the real interface mounted.
    console.log('LomaTunes interface mounted');
    let alive = true;
    getPythonStatus()
      .then(s => alive && setPython(s?.success
        ? `CPython ${s.python_version ?? ''} · yt-dlp ${s.yt_dlp_version ?? '?'}`
        : 'Python incorporado indisponível neste build'))
      .catch(() => alive && setPython('Python incorporado indisponível neste build'));
    // SMTC next/previous are delivered to the shared queue inside Player;
    // this subscription only proves the bridge is alive at app level and is
    // removed on unmount. The adapter de-duplicates repeated button events.
    const off = onMediaButton(() => {});
    return () => { alive = false; off(); };
  }, []);

  const runSearch = useCallback(async () => {
    const q = query.trim();
    if (!q || busy) return;
    const generation = ++searchGeneration.current;
    setBusy(true); setError(null);
    try {
      const result = await searchTracks(q);
      if (generation !== searchGeneration.current) return; // stale search
      const found = result?.tracks || result?.results || [];
      setTracks(found);
      if (!found.length) setError('Nenhuma música encontrada para essa busca.');
    } catch (_) {
      if (generation === searchGeneration.current) {
        setError('Não foi possível buscar agora. Verifique a conexão e tente novamente.');
      }
    } finally {
      if (generation === searchGeneration.current) setBusy(false);
    }
  }, [query, busy]);

  const navigation = useMemo(() => ({
    goBack: () => setSelected(null),
    navigate: () => {},
  }), []);

  if (selected) {
    return (
      <PlayerScreen
        route={{params: {track: selected.track, queue: selected.queue,
          initialIndex: selected.index}}}
        navigation={navigation}
      />
    );
  }

  const columns = width >= 1100 ? 2 : 1;
  return (
    <View style={styles.root}>
      <Text style={styles.title} accessibilityRole="header" accessibilityLabel="LomaTunes">LomaTunes</Text>
      <Text style={styles.sub}>
        {isAvailable() ? python : 'Módulo nativo ainda não registrado neste build'}
      </Text>
      <View style={[styles.searchRow, width < 640 && styles.searchColumn]}>
        <TextInput
          value={query}
          onChangeText={setQuery}
          onSubmitEditing={runSearch}
          placeholder="Buscar música ou artista"
          placeholderTextColor="#888"
          style={styles.input}
          accessibilityLabel="Buscar música ou artista"
          returnKeyType="search"
        />
        <Pressable
          onPress={runSearch}
          disabled={busy || !query.trim()}
          accessibilityRole="button"
          accessibilityLabel="Buscar"
          accessibilityState={{disabled: busy || !query.trim()}}
          style={({focused, pressed}) => [styles.button,
            focused && styles.focused, pressed && styles.pressed,
            (busy || !query.trim()) && styles.disabled]}>
          <Text style={styles.buttonText}>{busy ? 'Buscando…' : 'Buscar'}</Text>
        </Pressable>
      </View>
      {busy && <ActivityIndicator color="#fff" accessibilityLabel="Buscando" />}
      {!!error && <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text>}
      <FlatList
        key={columns}
        numColumns={columns}
        data={tracks}
        keyExtractor={(item, i) => String(item.id || item.video_id || item.uri || i)}
        contentContainerStyle={styles.list}
        renderItem={({item, index}) => (
          <Pressable
            onPress={() => setSelected({track: item, queue: tracks, index})}
            accessibilityRole="button"
            accessibilityLabel={`Reproduzir ${item.title || 'faixa'}${item.artist ? `, ${item.artist}` : ''}`}
            style={({focused, pressed}) => [styles.card, columns === 2 && styles.cardHalf,
              focused && styles.focused, pressed && styles.pressed]}>
            {!!(item.artworkUrl || item.thumbnail) && (
              <Image source={{uri: item.artworkUrl || item.thumbnail}} style={styles.art} />
            )}
            <View style={styles.meta}>
              <Text style={styles.track} numberOfLines={2}>{item.title || 'Sem título'}</Text>
              <Text style={styles.artist} numberOfLines={1}>{item.artist || item.channel || ''}</Text>
            </View>
          </Pressable>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {flex: 1, backgroundColor: '#0f0f0f', padding: 28},
  title: {color: '#fff', fontSize: 36, fontWeight: '700'},
  sub: {color: '#aaa', marginTop: 6, marginBottom: 20},
  searchRow: {flexDirection: 'row', gap: 12, marginBottom: 16},
  searchColumn: {flexDirection: 'column'},
  input: {flex: 1, minHeight: 48, borderWidth: 1, borderColor: '#444',
    borderRadius: 10, color: '#fff', paddingHorizontal: 14, fontSize: 16},
  button: {minHeight: 48, justifyContent: 'center', paddingHorizontal: 22,
    borderRadius: 10, backgroundColor: '#fff'},
  buttonText: {color: '#111', fontWeight: '700'},
  focused: {borderWidth: 2, borderColor: '#7cc7ff'},
  pressed: {opacity: 0.75},
  disabled: {opacity: 0.45},
  error: {color: '#ffb4a2', marginVertical: 10},
  list: {paddingBottom: 24},
  card: {flexDirection: 'row', alignItems: 'center', gap: 14, padding: 12,
    marginBottom: 10, borderRadius: 12, backgroundColor: '#1b1b1b'},
  cardHalf: {flex: 1, marginRight: 10},
  art: {width: 56, height: 56, borderRadius: 8},
  meta: {flex: 1},
  track: {color: '#fff', fontSize: 16, fontWeight: '600'},
  artist: {color: '#aaa', marginTop: 4},
});
