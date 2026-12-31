/**
 * PlaylistDetail Screen - LomaTunes
 *
 * Separate page for one playlist (design inspired by the YouTube Music
 * playlist page Davi sent, with Spotify's big title): 2x2 cover mosaic,
 * playlist name, owner/meta line, description, action row (download for
 * offline, shuffle, big play), sort row and the track list with cover,
 * title, artist - album and duration.
 *
 * Playing from here keeps the playlist as the queue: the next songs are
 * the next playlist tracks, never recommendations. Tracks can be
 * downloaded for offline listening (audio file + cover + lyrics).
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  BackHandler,
} from 'react-native';

import TrackArtwork from '../components/TrackArtwork';
import BackdropFade from '../components/BackdropFade';
import AddToPlaylistModal from '../components/AddToPlaylistModal';
import FocusManager from '../native/FocusManager';
import { insertIntoPlayerQueue } from '../services/miniPlayerService';
import { removeTrackFromPlaylist } from '../services/playlistService';
import Focusable from '../components/Focusable';
import { getUserId } from '../services/userService';
import { getPlaylistTracks } from '../services/musicService';
import { initialMediaTypeForTrack } from '../utils/playbackMode';
import { dedupeAudioVideoPairs } from '../utils/queuePairs';
import { youtubePlaylist } from '../native/YtDlpBridge';
import { prefetchLyricsForTrack } from '../services/lyricsService';
import {
  getOfflineEntries,
  offlineTrackKey,
  downloadTracksOffline,
  removeOfflineTrack,
  getDownloadsPlaylistTracks,
  DOWNLOADS_PLAYLIST_ID,
  fileUriForPath,
} from '../services/offlineService';
import { getAdaptiveLayout } from '../utils/adaptiveLayout';
import useMeasuredDimensions from '../components/useMeasuredDimensions';

function durationToSeconds(duration) {
  if (typeof duration === 'number' && Number.isFinite(duration)) {
    return duration > 3600 ? Math.round(duration / 1000) : Math.round(duration);
  }
  const parts = String(duration || '').split(':').map(Number);
  if (!parts.length || parts.some(part => !Number.isFinite(part))) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function formatClock(totalSeconds) {
  const seconds = Math.max(0, Math.round(totalSeconds || 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

function formatTotalDuration(tracks) {
  const total = tracks.reduce((sum, track) => sum + durationToSeconds(track.duration), 0);
  if (!total) return null;
  const hours = Math.floor(total / 3600);
  const minutes = Math.round((total % 3600) / 60);
  if (hours > 0) return `${hours} h ${minutes} min`;
  return `${Math.max(1, minutes)} min`;
}

export default function PlaylistDetailScreen({ navigation, route }) {
  const playlist = route.params?.playlist || {};
  const { width, height, onLayout: onPlaylistLayout } = useMeasuredDimensions();
  const adaptiveLayout = getAdaptiveLayout(width, height);
  const isWide = adaptiveLayout.playlistHeaderWide;
  const [tracks, setTracks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [offline, setOffline] = useState({});
  const [downloading, setDownloading] = useState(null);
  const [sortMode, setSortMode] = useState('playlist');
  // Track three-dot menu (Davi 2026-12-26): the track it is open
  // for, and the track whose save-to-playlist window is open.
  const [menuTrack, setMenuTrack] = useState(null);
  const [saveTrack, setSaveTrack] = useState(null);
  // Measured so the blurred-cover backdrop can fade out right above the
  // sort row (Playlist/Título/Artista), whatever the header height is.
  const [backdropHeight, setBackdropHeight] = useState(340);
  const pageScrollRef = useRef(null);
  const downloadControllerRef = useRef(null);
  const pageOffsetRef = useRef(0);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const userId = route.params?.userId || await getUserId();
      const isDownloads = playlist.id === DOWNLOADS_PLAYLIST_ID;
      const [result, entries] = await Promise.all([
        isDownloads
          ? getDownloadsPlaylistTracks(userId)
            .then(tracks => ({ tracks })).catch(() => ({ tracks: [] }))
          : playlist.youtubePlaylistId
            ? youtubePlaylist(playlist.youtubePlaylistId)
            : getPlaylistTracks(userId, playlist.id),
        getOfflineEntries().catch(() => ({})),
      ]);
      if (result.error) setError(result.error);
      else setTracks(result.tracks || []);
      setOffline(entries || {});
    } catch (err) {
      setError(err?.message || 'Não foi possível abrir a playlist.');
    } finally {
      setLoading(false);
    }
  }, [playlist.id, playlist.youtubePlaylistId, route.params?.userId]);

  useEffect(() => { load(); }, [load]);

  const visibleTracks = sortMode === 'title'
    ? [...tracks].sort((a, b) => String(a.title || '').localeCompare(String(b.title || '')))
    : sortMode === 'artist'
      ? [...tracks].sort((a, b) => String(a.artist || '').localeCompare(String(b.artist || '')))
      : tracks;

  const playFrom = (list, index) => {
    if (!list[index]) return;
    // Playlist stays the queue, but an ATV/OMV pair is one slot
    // (studio audio; clip via flip), never the song twice. The
    // chosen entry's mode is preserved through the counterpart.
    const mode = initialMediaTypeForTrack(list[index]);
    const prepared = dedupeAudioVideoPairs(list, index);
    const track = prepared.queue[prepared.index];
    prefetchLyricsForTrack(track).catch(() => {});
    navigation.navigate('Player', {
      track,
      queue: prepared.queue,
      initialIndex: prepared.index,
      playlistName: playlist.name,
      queueSource: 'playlist',
      initialMediaType: mode,
      reattachTrackUri: null,
    });
  };

  const playShuffled = () => {
    if (!tracks.length) return;
    const shuffled = [...tracks];
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    playFrom(shuffled, 0);
  };

  const downloadAll = async () => {
    if (!tracks.length || downloading) return;
    const controller = { cancelled: false, cancelCurrent: null };
    downloadControllerRef.current = controller;
    setDownloading({ index: 0, total: tracks.length, percent: 0 });
    try {
      const result = await downloadTracksOffline(tracks, progress => {
        setDownloading({
          index: progress.index, total: progress.total,
          title: progress.track?.title, percent: progress.percent || 0,
        });
      }, controller);
      setOffline(await getOfflineEntries().catch(() => offline));
      if (result.cancelled) {
        Alert.alert('Download offline', 'Download cancelado. A música em andamento não foi salva.');
        return;
      }
      const parts = [];
      if (result.downloaded) parts.push(`${result.downloaded} baixada${result.downloaded === 1 ? '' : 's'}`);
      if (result.skipped) parts.push(`${result.skipped} já estava${result.skipped === 1 ? '' : 'm'} no aparelho`);
      if (result.failed.length) parts.push(`${result.failed.length} falhou${result.failed.length === 1 ? '' : 'ram'}`);
      if (result.warnings?.length) parts.push(`${result.warnings.length} sem capa ou letra (toque em baixar de novo para completar)`);
      Alert.alert('Download offline', parts.join(' · ') || 'Nada para baixar.');
    } catch (err) {
      Alert.alert('Download offline', err?.message || 'Falha ao baixar a playlist.');
    } finally {
      downloadControllerRef.current = null;
      setDownloading(null);
    }
  };

  const downloadOne = async (track) => {
    if (downloading) return;
    const controller = { cancelled: false, cancelCurrent: null };
    downloadControllerRef.current = controller;
    setDownloading({ index: 0, total: 1, title: track.title, percent: 0 });
    try {
      const result = await downloadTracksOffline([track], progress => {
        setDownloading({
          index: progress.index, total: 1, title: track.title,
          percent: progress.percent || 0,
        });
      }, controller);
      setOffline(await getOfflineEntries().catch(() => offline));
      if (result.failed.length) {
        Alert.alert('Download offline', result.failed[0].error || 'Falha ao baixar a música.');
      } else if (result.warnings?.length) {
        Alert.alert('Download offline', result.warnings[0].warning);
      }
    } finally {
      downloadControllerRef.current = null;
      setDownloading(null);
    }
  };

  const cancelDownload = () => {
    const controller = downloadControllerRef.current;
    if (!controller) return;
    controller.cancelled = true;
    controller.cancelCurrent?.();
  };

  const confirmRemoveDownload = (track) => {
    Alert.alert(
      'Remover download',
      `Apagar "${track.title || 'esta música'}" dos downloads offline? O arquivo é apagado do aparelho.`,
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Remover',
          style: 'destructive',
          onPress: async () => {
            const result = await removeOfflineTrack(track)
              .catch(error => ({ success: false, error: error?.message }));
            setOffline(await getOfflineEntries().catch(() => offline));
            if (playlist.id === DOWNLOADS_PLAYLIST_ID) load();
            if (!result.success && result.error) {
              Alert.alert('Download offline', result.error);
            }
          },
        },
      ],
    );
  };

  const isDownloadsPlaylist = playlist.id === DOWNLOADS_PLAYLIST_ID;
  const canRemoveFromPlaylist = !isDownloadsPlaylist && !playlist.youtubePlaylistId && !playlist.importSource;

  const queueTrack = (track, position) => {
    setMenuTrack(null);
    const inserted = insertIntoPlayerQueue(track, position);
    if (inserted?.error === 'not-loaded') {
      Alert.alert('Fila', 'A música atual ainda está carregando. Tente de novo em instantes.');
      return;
    }
    if (!inserted) {
      // Nothing playing yet: there is no queue to insert into, so
      // the chosen track starts playing as its own queue.
      playFrom([track], 0);
      return;
    }
    Alert.alert(
      position === 'next' ? 'Tocar a seguir' : 'Adicionar à fila',
      position === 'next'
        ? (inserted.deferred
          ? `"${track.title || 'Música'}" tocará logo depois da transição em andamento.`
          : `"${track.title || 'Música'}" será a próxima a tocar.`)
        : `"${track.title || 'Música'}" tocará depois que a fila atual acabar.`,
    );
  };

  const confirmRemoveFromPlaylist = (track) => {
    setMenuTrack(null);
    if (isDownloadsPlaylist) { confirmRemoveDownload(track); return; }
    Alert.alert(
      'Remover da playlist',
      `Remover "${track.title || 'esta música'}" desta playlist?`,
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Remover',
          style: 'destructive',
          onPress: async () => {
            const userId = route.params?.userId || await getUserId();
            const result = await removeTrackFromPlaylist(userId, playlist.id, track)
              .catch(error => ({ success: false, error: error?.message }));
            if (result.success) {
              setTracks(previous => previous.filter(item => item !== track));
            } else {
              Alert.alert('Remover da playlist', result.error || 'Não foi possível remover.');
            }
          },
        },
      ],
    );
  };

  // Android D-pad: menu rows live in their own focus group while
  // open, like the Player menu; Windows focus is inert (mouse).
  useEffect(() => {
    if (!menuTrack) return undefined;
    FocusManager.setActiveGroups(['playlist-track-menu'], 'playlist-track-menu');
    const close = () => { setMenuTrack(null); return true; };
    const removeBack = FocusManager.pushBackHandler?.(close);
    const hardwareBack = BackHandler.addEventListener('hardwareBackPress', close);
    return () => {
      removeBack?.();
      hardwareBack.remove();
      FocusManager.setActiveGroups(['playlistdetail', 'default'], 'playlistdetail');
      const at = visibleTracks.indexOf(menuTrack);
      if (at >= 0) setTimeout(() => FocusManager.focus(`playlist-track-menu-btn-${at}`), 0);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menuTrack]);

  // The playlist's own cover, as YouTube provides it -- never a
  // mosaic rebuilt from the first tracks (Davi, 2026-12-21). Only a
  // playlist with no cover of its own falls back to the first track.
  const coverUri = playlist.artworkUrl
    || tracks[0]?.artworkUrl || tracks[0]?.thumbnail || null;
  const backdropUri = coverUri;
  const totalDuration = formatTotalDuration(tracks);
  const downloadedCount = tracks.filter(track => offline[offlineTrackKey(track)]?.filePath).length;
  const meta = [
    'Playlist',
    playlist.visibility === 'public' ? 'Pública' : playlist.visibility === 'private' ? 'Privada' : null,
    `${tracks.length} ${tracks.length === 1 ? 'item' : 'itens'}`,
    totalDuration,
    downloadedCount ? `${downloadedCount} offline` : null,
  ].filter(Boolean).join(' • ');

  return (
    <>
    <ScrollView
      ref={pageScrollRef}
      onLayout={onPlaylistLayout}
      style={styles.container}
      contentContainerStyle={[styles.content, { paddingHorizontal: adaptiveLayout.pagePadding }]}
      onScroll={event => { pageOffsetRef.current = event.nativeEvent.contentOffset.y; }}
      scrollEventThrottle={16}
      nestedScrollEnabled
      // Davi (2026-12-26): while the track three-dot menu (or the
      // save-to-playlist window it opens) is open, the playlist
      // behind it must not scroll; closing it restores scrolling.
      scrollEnabled={!menuTrack && !saveTrack}
      showsVerticalScrollIndicator
      persistentScrollbar
      keyboardShouldPersistTaps="handled"
    >
      {/* Blurred playlist cover behind the header, with a smooth
          gradient into the black page background just above the sort
          row (BackdropFade: no visible band lines). */}
      <View
        style={[styles.headerBackdrop, {
          height: backdropHeight,
          left: -adaptiveLayout.pagePadding,
          right: -adaptiveLayout.pagePadding,
        }]}
        pointerEvents="none"
      >
        {backdropUri ? (
          <TrackArtwork uri={backdropUri} style={styles.headerBackdropImage}
            resizeMode="cover" blurRadius={32} placeholderText="" />
        ) : null}
        <View style={styles.headerBackdropTint} />
        <BackdropFade style={styles.headerBackdropFade} />
      </View>
      <Focusable id="playlist-back" group="playlistdetail" order={0} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
        onPress={() => navigation.goBack()}>
        <TouchableOpacity focusable={false} style={styles.backButton} onPress={() => navigation.goBack()}>
          <Text style={styles.backText}>‹ Voltar</Text>
        </TouchableOpacity>
      </Focusable>

      <View style={[styles.header, isWide && styles.headerWide]}>
        <View style={[styles.mosaic, { width: adaptiveLayout.playlistMosaicSize, height: adaptiveLayout.playlistMosaicSize }]}>
          <TrackArtwork uri={coverUri} style={styles.mosaicImage} placeholderText="♫" />
        </View>
        <View style={[styles.headerInfo, isWide && styles.headerInfoWide]}>
          <Text style={styles.kind}>Playlist</Text>
          <Text style={[styles.title, { fontSize: adaptiveLayout.playlistTitleFontSize }, isWide && styles.titleWide]} numberOfLines={2}>{playlist.name || 'Sem nome'}</Text>
          <Text style={[styles.meta, isWide && styles.metaWide]}>{meta}</Text>
          {playlist.description ? (
            <Text style={[styles.description, isWide && styles.metaWide]} numberOfLines={3}>{playlist.description}</Text>
          ) : null}
          <View style={[styles.actions, isWide && styles.actionsWide]}>
            <Focusable id="playlist-download" group="playlistdetail" order={1} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={downloadAll}>
              <TouchableOpacity focusable={false} style={styles.circleButton} onPress={downloadAll}
                accessibilityLabel="Baixar playlist para ouvir offline">
                <Text style={styles.circleButtonText}>↓</Text>
              </TouchableOpacity>
            </Focusable>
            <Focusable id="playlist-shuffle" group="playlistdetail" order={2} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={playShuffled}>
              <TouchableOpacity focusable={false} style={styles.circleButton} onPress={playShuffled}
                accessibilityLabel="Reproduzir em ordem aleatória">
                <Text style={styles.circleButtonText}>⇄</Text>
              </TouchableOpacity>
            </Focusable>
            <Focusable id="playlist-play" group="playlistdetail" order={3} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
              onPress={() => playFrom(visibleTracks, 0)}>
              <TouchableOpacity focusable={false} style={styles.playButton} onPress={() => playFrom(visibleTracks, 0)}
                accessibilityLabel="Reproduzir playlist">
                <Text style={styles.playButtonText}>▶</Text>
              </TouchableOpacity>
            </Focusable>
          </View>
          {downloading && (
            <View style={styles.downloadRow}>
              <Text style={styles.downloadStatus}>
                {`Baixando ${Math.min(downloading.index + 1, downloading.total)} de ${downloading.total}`}
                {downloading.title ? ` · ${downloading.title}` : ''}
                {` · ${downloading.percent || 0}%`}
              </Text>
              <TouchableOpacity focusable={false} style={styles.cancelDownload}
                onPress={cancelDownload} accessibilityLabel="Cancelar download">
                <Text style={styles.cancelDownloadText}>Cancelar</Text>
              </TouchableOpacity>
            </View>
          )}
        </View>
      </View>

      <View
        style={styles.sortRow}
        onLayout={event => {
          const y = event.nativeEvent.layout.y;
          // Fade completes midway between the header actions and the
          // sort chips: backdrop ends a little above the sort row.
          const next = Math.max(240, Math.round(y - 10));
          setBackdropHeight(previous => (Math.abs(previous - next) > 2 ? next : previous));
        }}
      >
        <Text style={styles.sortLabel}>☰ Ordenar</Text>
        {[['playlist', 'Playlist'], ['title', 'Título'], ['artist', 'Artista']].map(([mode, label]) => (
          <TouchableOpacity key={mode} focusable={false} onPress={() => setSortMode(mode)}
            style={[styles.sortChip, sortMode === mode && styles.sortChipActive]}>
            <Text style={[styles.sortChipText, sortMode === mode && styles.sortChipTextActive]}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      {loading && <ActivityIndicator color="#1DB954" style={styles.loading} />}
      {!loading && error && <Text style={styles.emptyText}>{error}</Text>}
      {!loading && !error && !tracks.length && (
        <Text style={styles.emptyText}>Esta playlist ainda não tem músicas.</Text>
      )}

      {visibleTracks.map((track, index) => {
        const entry = offline[offlineTrackKey(track)];
        const isDownloaded = !!entry?.filePath;
        const album = typeof track.album === 'string' ? track.album : track.album?.name;
        return (
          <Focusable key={`${offlineTrackKey(track) || index}-${index}`} id={`playlist-track-${index}`}
            group="playlistdetail" order={10 + index} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
            onPress={() => playFrom(visibleTracks, index)}>
            <TouchableOpacity focusable={false} style={styles.trackRow} onPress={() => playFrom(visibleTracks, index)}>
              <View style={[styles.trackArtwork, { width: adaptiveLayout.playlistTrackArtworkSize, height: adaptiveLayout.playlistTrackArtworkSize }]}>
                <TrackArtwork
                  uri={entry?.artworkPath ? fileUriForPath(entry.artworkPath) : (track.artworkUrl || track.thumbnail)}
                  extraUris={track.artworkUrl || track.thumbnail}
                  style={styles.trackArtworkImage}
                  placeholderText="♫"
                />
              </View>
              <View style={styles.trackInfo}>
                <Text style={styles.trackTitle} numberOfLines={1}>{track.title}</Text>
                <Text style={styles.trackArtist} numberOfLines={1}>
                  {[track.artist, album].filter(Boolean).join(' • ')}
                </Text>
              </View>
              <Text style={styles.trackDuration}>{formatClock(durationToSeconds(track.duration))}</Text>
              {isDownloaded && <Text style={styles.offlineBadge}>↓</Text>}
              <Focusable id={`playlist-track-menu-btn-${index}`} group="playlistdetail"
                order={10000 + index} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
                onPress={() => setMenuTrack(track)}>
                <TouchableOpacity focusable={false} style={styles.trackDownload}
                  onPress={() => setMenuTrack(track)}
                  accessibilityLabel={`Opções de ${track.title}`}>
                  <Text style={styles.trackDownloadText}>⋮</Text>
                </TouchableOpacity>
              </Focusable>
            </TouchableOpacity>
          </Focusable>
        );
      })}

    </ScrollView>
      {menuTrack && (
        <View style={styles.menuOverlay}>
          <TouchableOpacity focusable={false} style={styles.menuBackdrop}
            onPress={() => setMenuTrack(null)} accessibilityLabel="Fechar menu" />
          <View style={styles.menuPanel}>
            {[
              ['☰▸', 'Tocar a seguir', () => queueTrack(menuTrack, 'next')],
              ['☰', 'Adicionar à fila', () => queueTrack(menuTrack, 'end')],
              offline[offlineTrackKey(menuTrack)]?.filePath
                ? ['↓', 'Remover download', () => { setMenuTrack(null); confirmRemoveDownload(menuTrack); }]
                : ['↓', 'Baixar', () => { setMenuTrack(null); downloadOne(menuTrack); }],
              ['＋', 'Salvar na playlist', () => { setSaveTrack(menuTrack); setMenuTrack(null); }],
              ...(canRemoveFromPlaylist
                ? [['🗑', 'Remover da playlist', () => confirmRemoveFromPlaylist(menuTrack)]]
                : []),
            ].map(([icon, label, onPress], menuIndex) => (
              <Focusable key={label} id={`playlist-track-menu-${menuIndex}`}
                group="playlist-track-menu" order={menuIndex} onPress={onPress}>
                <TouchableOpacity focusable={false} style={styles.menuRow} onPress={onPress}>
                  <Text style={styles.menuIcon}>{icon}</Text>
                  <Text style={styles.menuLabel}>{label}</Text>
                </TouchableOpacity>
              </Focusable>
            ))}
          </View>
        </View>
      )}
      <AddToPlaylistModal
        visible={!!saveTrack}
        track={saveTrack}
        onClose={() => setSaveTrack(null)}
        returnFocusGroup="playlistdetail"
        returnFocusId={saveTrack ? `playlist-track-menu-btn-${visibleTracks.indexOf(saveTrack)}` : null}
      />
    </>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#121212' },
  content: { padding: 20, paddingBottom: 46, width: '100%', maxWidth: 1500, alignSelf: 'center' },
  headerBackdrop: {
    position: 'absolute', top: -20, height: 340, overflow: 'hidden',
    // Deep green base while the cover loads (or when there is none);
    // the blurred cover paints over it.
    backgroundColor: '#123524',
  },
  headerBackdropImage: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  headerBackdropTint: {
    position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
    backgroundColor: 'rgba(18,18,18,0.42)',
  },
  headerBackdropFade: { height: '58%' },
  backButton: { alignSelf: 'flex-start', paddingVertical: 6, paddingRight: 14, marginBottom: 10 },
  backText: { color: '#fff', fontSize: 17, fontWeight: '600' },
  header: { alignItems: 'center', marginBottom: 22 },
  headerWide: { flexDirection: 'row', alignItems: 'flex-end', gap: 28 },
  mosaic: {
    width: 232, height: 232, flexDirection: 'row', flexWrap: 'wrap',
    borderRadius: 10, overflow: 'hidden', backgroundColor: '#282828',
  },
  mosaicCell: { width: '50%', height: '50%' },
  mosaicImage: { width: '100%', height: '100%' },
  headerInfo: { flex: 1, minWidth: 0, alignItems: 'center', marginTop: 18 },
  headerInfoWide: { alignItems: 'flex-start', marginTop: 0 },
  titleWide: { textAlign: 'left' },
  metaWide: { textAlign: 'left' },
  actionsWide: { justifyContent: 'flex-start' },
  kind: { color: '#b3b3b3', fontSize: 14, fontWeight: '600' },
  title: { color: '#fff', fontSize: 44, fontWeight: '800', textAlign: 'center', marginVertical: 6, maxWidth: '100%', flexShrink: 1 },
  meta: { color: '#b3b3b3', fontSize: 14, textAlign: 'center' },
  description: { color: '#d9d9d9', fontSize: 14, textAlign: 'center', marginTop: 8 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: 18, marginTop: 20, maxWidth: '100%' },
  circleButton: {
    width: 48, height: 48, borderRadius: 24, backgroundColor: 'rgba(255,255,255,0.12)',
    alignItems: 'center', justifyContent: 'center',
  },
  circleButtonText: { color: '#fff', fontSize: 21, fontWeight: '700' },
  playButton: {
    width: 68, height: 68, borderRadius: 34, backgroundColor: '#fff',
    alignItems: 'center', justifyContent: 'center',
  },
  playButtonText: { color: '#000', fontSize: 27, marginLeft: 4 },
  downloadStatus: { color: '#1DB954', fontSize: 14, textAlign: 'center' },
  downloadRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 12, flexWrap: 'wrap', justifyContent: 'center' },
  cancelDownload: { borderWidth: 1, borderColor: '#3d3d3d', borderRadius: 16, paddingVertical: 5, paddingHorizontal: 14 },
  cancelDownloadText: { color: '#fff', fontSize: 13, fontWeight: '600' },
  sortRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12, flexWrap: 'wrap' },
  sortLabel: { color: '#fff', fontSize: 15, fontWeight: '700', marginRight: 4 },
  sortChip: { borderRadius: 16, paddingVertical: 6, paddingHorizontal: 13, backgroundColor: '#282828' },
  sortChipActive: { backgroundColor: '#fff' },
  sortChipText: { color: '#fff', fontSize: 13, fontWeight: '600' },
  sortChipTextActive: { color: '#000' },
  loading: { marginTop: 30 },
  emptyText: { color: '#727272', fontSize: 15, fontStyle: 'italic', marginTop: 16 },
  trackRow: {
    flexDirection: 'row', alignItems: 'center', gap: 14,
    paddingVertical: 9, paddingHorizontal: 8, borderRadius: 8,
  },
  trackArtwork: { width: 56, height: 56, borderRadius: 5, overflow: 'hidden', backgroundColor: '#282828' },
  trackArtworkImage: { width: '100%', height: '100%' },
  trackInfo: { flex: 1, minWidth: 0 },
  trackTitle: { color: '#fff', fontSize: 16, fontWeight: '600' },
  trackArtist: { color: '#b3b3b3', fontSize: 14, marginTop: 2 },
  offlineBadge: { color: '#1DB954', fontSize: 17, fontWeight: '800' },
  trackDuration: { color: '#b3b3b3', fontSize: 14, minWidth: 42, textAlign: 'right' },
  trackDownload: {
    width: 38, height: 38, borderRadius: 19, backgroundColor: 'rgba(255,255,255,0.10)',
    alignItems: 'center', justifyContent: 'center',
  },
  trackDownloadText: { color: '#fff', fontSize: 20, fontWeight: '700' },
  menuOverlay: {
    position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 1000,
    alignItems: 'flex-end', justifyContent: 'center', padding: 20,
  },
  menuBackdrop: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.55)' },
  menuPanel: {
    width: 300, maxWidth: '92%', backgroundColor: '#212121', borderRadius: 12,
    // Clip the first/last rows to the rounded corners.
    overflow: 'hidden',
    paddingVertical: 8, elevation: 8,
  },
  menuRow: { flexDirection: 'row', alignItems: 'center', gap: 16, paddingVertical: 13, paddingHorizontal: 18 },
  menuIcon: { color: '#fff', fontSize: 18, width: 30, textAlign: 'center' },
  menuLabel: { color: '#fff', fontSize: 16 },
});
