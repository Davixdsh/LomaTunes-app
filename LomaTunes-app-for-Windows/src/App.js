import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  ActivityIndicator, FlatList, Image, Pressable, StyleSheet, Text,
  TextInput, useWindowDimensions, View,
} from 'react-native';
// Shared Android Player screen/components/hooks/services are imported
// directly. Windows-only adapters sit behind Metro/expo-av contracts.
import PlayerScreen from '../../LomaTunes-app-for-Android/src/screens/Player';
import {searchTracks} from '../../LomaTunes-app-for-Android/src/services/searchService';
import {isAvailable, getPythonStatus} from './adapters/YtDlpBridge.windows';
const REMOTE_SEARCH_URL = 'https://lavalink-do-bot-discord-crbo.onrender.com';
import {getPlayerSession, onMediaButton, setPlayerVolume, togglePlayerMute} from './adapters/expo-av.windows';
import FocusManager from '../../LomaTunes-app-for-Android/src/native/FocusManager';

// A render error inside the shared Player must never strand the user on
// a blank/gray screen: log it (startup.log via NativeLogger) and show the
// track + error with a way back. The player itself stays the Android one.
class PlayerErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = {error: null}; }
  static getDerivedStateFromError(error) { return {error}; }
  componentDidCatch(error, info) {
    console.log(`PlayerScreen render error: ${error?.message ?? error} ${info?.componentStack ?? ''}`);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <View style={styles.playerError}>
        <Text style={styles.title}>{this.props.track?.title || 'LomaTunes'}</Text>
        <Text style={styles.artist}>{this.props.track?.artist || ''}</Text>
        <Text style={styles.error}>{String(this.state.error?.message ?? this.state.error)}</Text>
        <Pressable onPress={this.props.onBack} accessibilityRole="button"
          accessibilityLabel="Voltar" style={styles.button}>
          <Text style={styles.buttonText}>Voltar</Text>
        </Pressable>
      </View>
    );
  }
}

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
      .then(s => {
        // Evidence in startup.log (NativeLogger), no secrets involved.
        console.log(`Python status: ${JSON.stringify(s)}`);
        if (!alive) return;
        setPython(s?.search_ready
          ? `CPython ${(s.python_version || '').split(' ')[0]} · yt-dlp ${s.yt_dlp_version ?? '?'} · busca local pronta`
          : `Python indisponível (${s?.stage ?? 'desconhecido'}): ${s?.error ?? 'sem detalhe'}`);
      })
      .catch(e => alive && setPython(`Python indisponível (status-call): ${e?.message ?? e}`));
    // SMTC next/previous go to the same shared queue controls Android's
    // RemoteControlProvider drives. The adapter de-duplicates repeats.
    const off = onMediaButton(button => {
      const controls = global.__playerControls;
      if (button === 'next') controls?.next?.();
      else if (button === 'previous') controls?.previous?.();
    });
    return () => { alive = false; off(); };
  }, []);

  const runSearch = useCallback(async () => {
    const q = query.trim();
    if (!q || busy) return;
    const generation = ++searchGeneration.current;
    setBusy(true); setError(null);
    try {
      const status = await getPythonStatus();
      let result;
      let note = null;
      if (status?.search_ready) {
        result = await searchTracks(q);
        if (!result?.success) {
          note = `Busca local falhou (${result?.stage ?? result?.code ?? 'erro'}): ${result?.error ?? ''} Mostrando resultados do servidor remoto.`;
          result = null;
        }
      } else {
        note = `Python local indisponível (${status?.stage ?? 'erro'}): ${status?.error ?? ''} Mostrando resultados do servidor remoto.`;
      }
      if (!result) {
        // Remote fallback is explicit and never masks the local failure.
        const resp = await fetch(`${REMOTE_SEARCH_URL}/api/search?q=${encodeURIComponent(q)}&type=music`);
        const data = await resp.json();
        const raw = data?.tracks || data?.results || [];
        result = {success: resp.ok, tracks: raw.map(t => ({
          ...t, id: t.id || t.video_id || t.videoId,
          uri: t.uri || t.url || (t.video_id ? `https://www.youtube.com/watch?v=${t.video_id}` : null),
          artworkUrl: t.artworkUrl || t.thumbnail || null,
        })).filter(t => t.uri), source: 'remote-server'};
      }
      if (generation !== searchGeneration.current) return; // stale search
      const found = result?.tracks || result?.results || [];
      console.log(`Search evidence: source=${result?.source ?? 'local'} count=${found.length}`);
      setTracks(found);
      if (note) setError(note);
      else if (!found.length) setError('Nenhuma música encontrada para essa busca.');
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

  // Android mounts Player in an exclusive 'player' focus group through
  // RemoteControlProvider. Windows has no such provider in this shell, so
  // activate the same group here; otherwise shared Focusable controls never
  // receive initial keyboard/D-pad focus.
  useEffect(() => {
    if (!selected) return undefined;
    console.log(`PlayerScreen opening track=${selected.track?.title ?? ''} artist=${selected.track?.artist ?? ''}`);
    const timer = setTimeout(() => {
      FocusManager.setActiveGroups(['player'], 'player');
      FocusManager.focus('player-play-pause');
    }, 0);
    return () => {
      clearTimeout(timer);
      FocusManager.setActiveGroups(['default'], 'default');
    };
  }, [selected]);

  const handlePlayerKeyDown = useCallback(event => {
    const key = String(event?.nativeEvent?.key || '');
    const controls = global.__playerControls;
    const revealIfHidden = () => {
      if (controls?.isControlsVisible && !controls.isControlsVisible()) {
        controls.revealControls?.();
        return true;
      }
      controls?.touchControls?.();
      return false;
    };
    const direction = {
      ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT',
    }[key];
    if (direction) {
      if (!revealIfHidden()) FocusManager.moveFocus(direction);
      return;
    }
    if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
      if (!revealIfHidden()) FocusManager.selectFocused();
    } else if (key === 'Escape' || key === 'Backspace' || key === 'BrowserBack') {
      if (!controls?.requestBack?.()) navigation.goBack();
    } else if (key === 'MediaPlayPause' || key.toLowerCase() === 'k') {
      revealIfHidden();
      controls?.togglePlayPause?.();
    } else if (key === 'MediaTrackNext' || key.toLowerCase() === 'n') {
      revealIfHidden();
      controls?.next?.();
    } else if (key === 'MediaTrackPrevious' || key.toLowerCase() === 'p') {
      revealIfHidden();
      controls?.previous?.();
    } else if (key === '+' || key === '=' || key === 'AudioVolumeUp') {
      setPlayerVolume(Math.min(1, getPlayerSession().volume + 0.1)).catch(() => {});
      revealIfHidden();
    } else if (key.toLowerCase() === 'm' || key === 'AudioVolumeMute') {
      togglePlayerMute().catch(() => {});
      revealIfHidden();
    } else if (key === '-' || key === '_' || key === 'AudioVolumeDown') {
      setPlayerVolume(Math.max(0, getPlayerSession().volume - 0.1)).catch(() => {});
      revealIfHidden();
    }
  }, [navigation]);

  const handlePlayerPointerMove = useCallback(() => {
    const controls = global.__playerControls;
    if (controls?.isControlsVisible && !controls.isControlsVisible()) {
      controls.revealControls?.();
    }
  }, []);

  if (selected) {
    return (
      <View
        style={styles.playerShell}
        focusable
        onKeyDown={handlePlayerKeyDown}
        keyDownEvents={[
          {key: 'ArrowUp'}, {key: 'ArrowDown'}, {key: 'ArrowLeft'},
          {key: 'ArrowRight'}, {key: 'Enter'}, {key: ' '},
          {key: 'Escape'}, {key: 'Backspace'}, {key: 'MediaPlayPause'},
          {key: 'MediaTrackNext'}, {key: 'MediaTrackPrevious'},
        ]}
        onPointerMove={handlePlayerPointerMove}>
        <PlayerErrorBoundary track={selected.track} onBack={navigation.goBack}>
          <PlayerScreen
            route={{params: {track: selected.track, queue: selected.queue,
              initialIndex: selected.index}}}
            navigation={navigation}
          />
        </PlayerErrorBoundary>
      </View>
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
  playerShell: {flex: 1, backgroundColor: '#121212'},
  playerError: {flex: 1, backgroundColor: '#121212', padding: 28, gap: 12, alignItems: 'flex-start'},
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
