/**
 * AddToPlaylistModal - LomaTunes Mobile
 *
 * Fully in-app window for adding the current song to a
 * playlist (no native Android dialogs). It opens over the Player and:
 *  - lists the user's playlists in alphabetical order;
 *  - lets the user create a new playlist and add the song automatically;
 *  - avoids duplicates;
 *  - traps remote control/D-pad focus inside the window (exclusive focus
 *    group), returning focus to the Player on close.
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  TextInput,
  ScrollView,
  useWindowDimensions,
  BackHandler,
} from 'react-native';

import Focusable from './Focusable';
import FocusManager from '../native/FocusManager';
import { getUserId } from '../services/userService';
import {
  getPlaylistsSorted,
  addTrackToPlaylist,
  createPlaylistAndAddTrack,
} from '../services/playlistService';
import {
  getOfflineEntry, downloadTrackOffline, removeOfflineTrack,
} from '../services/offlineService';

const FEEDBACK_DURATION_MS = 2000;
const PLAYER_FOCUS_GROUP = 'player';
const MODAL_FOCUS_GROUP = 'playlist-modal';

export default function AddToPlaylistModal({ visible, track, onClose, returnFocusGroup = PLAYER_FOCUS_GROUP, returnFocusId = 'player-play-pause' }) {
  const { width, height } = useWindowDimensions();
  const isTVLayout = width >= 800 && width > height;
  const [playlists, setPlaylists] = useState([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [userId, setUserId] = useState(null);
  const [view, setView] = useState('list'); // 'list' | 'create'
  const [createName, setCreateName] = useState('');
  const [feedback, setFeedback] = useState(null); // { type, text }
  // Freeze the song that was playing when the window opened (it does not
  // change if the Player advances on its own while the window is open).
  const [openedTrack, setOpenedTrack] = useState(null);
  // Offline download state for the opened song: null = unknown yet,
  // { downloaded } or { percent } while downloading.
  const [offlineState, setOfflineState] = useState(null);
  const downloadControllerRef = useRef(null);
  const listScrollRef = useRef(null);
  const listOffsetRef = useRef(0);
  const createInputRef = useRef(null);
  const feedbackTimerRef = useRef(null);
  const mountedRef = useRef(true);

  // Loading/error states are also window states (no extra states
  // outside the modal).
  const [loadError, setLoadError] = useState(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    };
  }, []);

  // On open, focus stays trapped inside the modal (exclusive group). On
  // close, normal Player behavior is restored with focus on the main
  // control.
  useEffect(() => {
    if (!visible) return undefined;
    FocusManager.setActiveGroups([MODAL_FOCUS_GROUP], MODAL_FOCUS_GROUP);
    const close = () => { onClose?.(); return true; };
    const removeBack = FocusManager.pushBackHandler?.(close);
    const hardwareBack = BackHandler.addEventListener('hardwareBackPress', close);
    return () => {
      removeBack?.();
      hardwareBack.remove();
      // Return focus to the Player's exclusive context when closing the window.
      FocusManager.setActiveGroups(returnFocusGroup === PLAYER_FOCUS_GROUP ? [PLAYER_FOCUS_GROUP] : [returnFocusGroup, 'default'], returnFocusGroup);
      if (returnFocusId) setTimeout(() => FocusManager.focus(returnFocusId), 0);
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    };
  }, [visible, returnFocusGroup, returnFocusId]);

  useEffect(() => {
    if (!visible) return;
    setView('list');
    setCreateName('');
    setFeedback(null);
    setLoadError(null);
    setOpenedTrack(track || null);
    setOfflineState(null);
    if (track) {
      getOfflineEntry(track)
        .then(entry => { if (mountedRef.current) setOfflineState({ downloaded: !!entry?.filePath }); })
        .catch(() => { if (mountedRef.current) setOfflineState({ downloaded: false }); });
    }
    loadPlaylists();
  }, [visible]);

  const loadPlaylists = useCallback(async () => {
    try {
      setLoading(true);
      setLoadError(null);
      const uid = await getUserId();
      if (!mountedRef.current) return;
      setUserId(uid);
      const result = await getPlaylistsSorted(uid);
      if (!mountedRef.current) return;
      setPlaylists(result.playlists || []);
    } catch (error) {
      if (mountedRef.current) {
        setLoadError('Não foi possível carregar suas playlists.');
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  const showFeedback = useCallback((type, text) => {
    setFeedback({ type, text });
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setFeedback(null);
    }, FEEDBACK_DURATION_MS);
  }, []);

  const handleSelectPlaylist = useCallback(async (playlist) => {
    if (busy || !playlist?.id) return;
    try {
      setBusy(true);
      setFeedback(null);
      const result = await addTrackToPlaylist(userId, playlist.id, openedTrack);
      if (!mountedRef.current) return;
      if (!result.success) {
        showFeedback('error', 'Erro ao salvar. Tente novamente.');
        return;
      }
      if (result.duplicated) {
        showFeedback('info', 'Essa música já está nesta playlist.');
        return;
      }
      showFeedback('success', `Música adicionada à playlist ${playlist.name || ''}`);
      // Close discreetly after confirmation.
      setTimeout(() => {
        if (mountedRef.current) onClose?.();
      }, 900);
    } catch (error) {
      console.warn('[AddToPlaylistModal] Erro:', error?.message);
      if (mountedRef.current) showFeedback('error', 'Erro ao salvar. Tente novamente.');
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [busy, userId, openedTrack, onClose, showFeedback]);

  const handleDownload = useCallback(async () => {
    if (!openedTrack || offlineState?.downloading) return;
    const controller = { cancelled: false, cancelCurrent: null };
    downloadControllerRef.current = controller;
    setOfflineState({ downloading: true, percent: 0 });
    setFeedback(null);
    const result = await downloadTrackOffline(openedTrack, {
      controller,
      onProgress: ({ percent }) => {
        if (mountedRef.current) setOfflineState({ downloading: true, percent });
      },
    }).catch(error => ({ success: false, error: error?.message }));
    downloadControllerRef.current = null;
    if (!mountedRef.current) return;
    if (result.success) {
      setOfflineState({ downloaded: true });
      if (result.warning) {
        showFeedback('error', result.warning);
      } else {
        showFeedback('success', result.alreadyDownloaded
          ? 'Essa música já está baixada.'
          : 'Música baixada para ouvir offline.');
      }
    } else if (result.cancelled) {
      setOfflineState({ downloaded: false });
      showFeedback('info', 'Download cancelado.');
    } else {
      setOfflineState({ downloaded: false });
      showFeedback('error', result.error || 'Falha ao baixar a música.');
    }
  }, [openedTrack, offlineState, showFeedback]);

  const handleCancelDownload = useCallback(() => {
    const controller = downloadControllerRef.current;
    if (!controller) return;
    controller.cancelled = true;
    controller.cancelCurrent?.();
  }, []);

  const handleRemoveDownload = useCallback(async () => {
    if (!openedTrack || busy) return;
    setBusy(true);
    const result = await removeOfflineTrack(openedTrack)
      .catch(error => ({ success: false, error: error?.message }));
    if (!mountedRef.current) return;
    setBusy(false);
    if (result.success) {
      setOfflineState({ downloaded: false });
      showFeedback('success', 'Download removido.');
    } else {
      showFeedback('error', result.error || 'Falha ao remover o download.');
    }
  }, [openedTrack, busy, showFeedback]);

  const openCreateView = useCallback(() => {
    setFeedback(null);
    setView('create');
    setTimeout(() => createInputRef.current?.focus(), 120);
  }, []);

  const cancelCreate = useCallback(() => {
    setCreateName('');
    setFeedback(null);
    setView('list');
  }, []);

  const handleCreateAndAdd = useCallback(async () => {
    const name = createName.trim();
    if (!name) {
      showFeedback('error', 'Digite um nome para a playlist.');
      return;
    }
    try {
      setBusy(true);
      setFeedback(null);
      const result = await createPlaylistAndAddTrack(userId, name, openedTrack);
      if (!mountedRef.current) return;
      if (!result.success) {
        showFeedback('error', result.error || 'Erro ao criar a playlist.');
        return;
      }
      // The current song was added automatically after creation.
      showFeedback('success', `Playlist "${name}" criada e música adicionada!`);
      setTimeout(() => {
        if (mountedRef.current) onClose?.();
      }, 1000);
    } catch (error) {
      console.warn('[AddToPlaylistModal] Erro ao criar:', error?.message);
      if (mountedRef.current) showFeedback('error', 'Erro ao criar a playlist.');
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [userId, createName, openedTrack, onClose, showFeedback]);

  if (!visible) return null;

  const feedbackStyle = feedback?.type === 'success'
    ? styles.feedbackSuccess
    : feedback?.type === 'error'
      ? styles.feedbackError
      : styles.feedbackInfo;

  return (
    <View style={styles.overlay} pointerEvents="box-none">
      <View
        style={[styles.panel, isTVLayout && styles.panelTV]}
        accessible
      >
        <Text style={styles.title}>Adicionar à playlist</Text>

        {view === 'create' ? (
          <View style={styles.createContainer}>
            <Text style={styles.createLabel}>Nome da nova playlist</Text>
            <Focusable
              id="playlist-modal-name-input"
              group={MODAL_FOCUS_GROUP}
              order={0}
              onPress={() => createInputRef.current?.focus()}
            >
              <TextInput
                ref={createInputRef}
                style={styles.createInput}
                placeholder="Minha playlist"
                placeholderTextColor="#727272"
                value={createName}
                onChangeText={setCreateName}
                onSubmitEditing={handleCreateAndAdd}
                autoFocus={false}
                returnKeyType="done"
              />
            </Focusable>
            <View style={styles.createActions}>
              <Focusable
                id="playlist-modal-create-confirm"
                group={MODAL_FOCUS_GROUP}
                order={1}
                focusable={!busy}
                onPress={handleCreateAndAdd}
              >
                <TouchableOpacity
                  focusable={false}
                  disabled={busy}
                  style={[styles.confirmButton, busy && styles.buttonDisabled]}
                  onPress={handleCreateAndAdd}
                >
                  {busy ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Text style={styles.confirmButtonText}>Criar e adicionar</Text>
                  )}
                </TouchableOpacity>
              </Focusable>
              <Focusable
                id="playlist-modal-create-cancel"
                group={MODAL_FOCUS_GROUP}
                order={2}
                focusable={!busy}
                onPress={cancelCreate}
              >
                <TouchableOpacity
                  focusable={false}
                  disabled={busy}
                  style={styles.cancelButton}
                  onPress={cancelCreate}
                >
                  <Text style={styles.cancelButtonText}>Voltar</Text>
                </TouchableOpacity>
              </Focusable>
            </View>
          </View>
        ) : (
          <ScrollView
            ref={listScrollRef}
            style={styles.list}
            contentContainerStyle={styles.listContent}
            onScroll={(event) => { listOffsetRef.current = event.nativeEvent.contentOffset.y; }}
            scrollEventThrottle={16}
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
          >
            <Focusable
              id="playlist-modal-download"
              group={MODAL_FOCUS_GROUP}
              order={-1}
              scrollRef={listScrollRef}
              scrollOffsetRef={listOffsetRef}
              onPress={offlineState?.downloading ? handleCancelDownload
                : offlineState?.downloaded ? handleRemoveDownload : handleDownload}
            >
              <TouchableOpacity
                focusable={false}
                style={styles.downloadRow}
                onPress={offlineState?.downloading ? handleCancelDownload
                  : offlineState?.downloaded ? handleRemoveDownload : handleDownload}
                accessibilityLabel={offlineState?.downloaded
                  ? 'Remover download offline' : 'Baixar música para ouvir offline'}
              >
                <Text style={styles.downloadRowIcon}>
                  {offlineState?.downloaded ? '↓' : '↓'}
                </Text>
                <Text style={styles.downloadRowText}>
                  {offlineState?.downloading
                    ? `Baixando música · ${offlineState.percent || 0}% · Cancelar`
                    : offlineState?.downloaded
                      ? 'Remover download'
                      : 'Baixar música'}
                </Text>
              </TouchableOpacity>
            </Focusable>

            {loading && (
              <View style={styles.statusRow}>
                <ActivityIndicator size="small" color="#1DB954" />
                <Text style={styles.statusText}>Carregando playlists...</Text>
              </View>
            )}

            {!loading && loadError && (
              <Text style={styles.emptyText}>{loadError}</Text>
            )}

            {!loading && !loadError && playlists.length === 0 && (
              <Text style={styles.emptyText}>
                Você ainda não possui playlists.
              </Text>
            )}

            {!loading && playlists.map((playlist, index) => (
              <Focusable
                key={playlist.id || index}
                id={`playlist-modal-item-${index}`}
                group={MODAL_FOCUS_GROUP}
                order={index}
                focusable={!busy}
                scrollRef={listScrollRef}
                scrollOffsetRef={listOffsetRef}
                onPress={() => handleSelectPlaylist(playlist)}
              >
                <TouchableOpacity
                  focusable={false}
                  disabled={busy}
                  style={styles.playlistRow}
                  onPress={() => handleSelectPlaylist(playlist)}
                >
                  <View style={styles.playlistIcon}>
                    <Text style={styles.playlistIconText}>♫</Text>
                  </View>
                  <View style={styles.playlistInfo}>
                    <Text style={styles.playlistName} numberOfLines={1}>
                      {playlist.name || 'Sem nome'}
                    </Text>
                    {playlist.trackCount !== undefined && (
                      <Text style={styles.playlistMeta} numberOfLines={1}>
                        {playlist.trackCount} música{playlist.trackCount !== 1 ? 's' : ''}
                      </Text>
                    )}
                  </View>
                  <Text style={styles.playlistArrow}>＋</Text>
                </TouchableOpacity>
              </Focusable>
            ))}

            {!loading && (
              <Focusable
                id="playlist-modal-create"
                group={MODAL_FOCUS_GROUP}
                order={playlists.length}
                focusable={!busy}
                scrollRef={listScrollRef}
                scrollOffsetRef={listOffsetRef}
                onPress={openCreateView}
              >
                <TouchableOpacity
                  focusable={false}
                  disabled={busy}
                  style={styles.createRow}
                  onPress={openCreateView}
                >
                  <Text style={styles.createRowIcon}>＋</Text>
                  <Text style={styles.createRowText}>Criar nova playlist</Text>
                </TouchableOpacity>
              </Focusable>
            )}
          </ScrollView>
        )}

        {feedback && (
          <View style={[styles.feedback, feedbackStyle]}>
            <Text style={styles.feedbackText}>{feedback.text}</Text>
          </View>
        )}

        {view === 'list' && (
          <View style={styles.footer}>
            <Focusable
              id="playlist-modal-close"
              group={MODAL_FOCUS_GROUP}
              order={100000}
              focusable={!busy}
              onPress={onClose}
            >
              <TouchableOpacity
                focusable={false}
                disabled={busy}
                style={styles.closeButton}
                onPress={onClose}
              >
                <Text style={styles.closeButtonText}>Cancelar</Text>
              </TouchableOpacity>
            </Focusable>
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.72)',
    zIndex: 1000,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  panel: {
    width: '100%',
    maxWidth: 560,
    maxHeight: '82%',
    backgroundColor: '#1e1e1e',
    borderRadius: 18,
    borderWidth: 1,
    borderColor: '#3d3d3d',
    padding: 22,
  },
  panelTV: {
    maxWidth: 680,
    maxHeight: '78%',
    padding: 30,
  },
  title: {
    color: '#fff',
    fontSize: 21,
    fontWeight: 'bold',
    marginBottom: 16,
    textAlign: 'center',
  },
  list: {
    flexGrow: 0,
    maxHeight: 420,
  },
  listContent: {
    paddingBottom: 6,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 22,
  },
  statusText: {
    color: '#b3b3b3',
    marginLeft: 10,
    fontSize: 15,
  },
  emptyText: {
    color: '#b3b3b3',
    fontSize: 15,
    textAlign: 'center',
    paddingVertical: 26,
    fontStyle: 'italic',
  },
  playlistRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#2a2a2a',
  },
  playlistIcon: {
    width: 42,
    height: 42,
    borderRadius: 8,
    backgroundColor: '#282828',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 12,
  },
  playlistIconText: {
    color: '#1DB954',
    fontSize: 20,
  },
  playlistInfo: {
    flex: 1,
  },
  playlistName: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  playlistMeta: {
    color: '#727272',
    fontSize: 13,
    marginTop: 2,
  },
  playlistArrow: {
    color: '#1DB954',
    fontSize: 20,
    fontWeight: '700',
    marginLeft: 8,
  },
  downloadRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    paddingHorizontal: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#2a2a2a',
  },
  downloadRowIcon: {
    color: '#1DB954',
    fontSize: 20,
    fontWeight: '800',
    marginRight: 12,
  },
  downloadRowText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '700',
  },
  createRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    paddingHorizontal: 8,
  },
  createRowIcon: {
    color: '#1DB954',
    fontSize: 22,
    fontWeight: '700',
    marginRight: 10,
  },
  createRowText: {
    color: '#1DB954',
    fontSize: 16,
    fontWeight: '700',
  },
  footer: {
    marginTop: 14,
    alignItems: 'center',
  },
  closeButton: {
    paddingVertical: 12,
    paddingHorizontal: 32,
    borderRadius: 24,
    borderWidth: 1,
    borderColor: '#3d3d3d',
  },
  closeButtonText: {
    color: '#b3b3b3',
    fontSize: 15,
    fontWeight: '600',
  },
  createContainer: {
    paddingVertical: 8,
  },
  createLabel: {
    color: '#b3b3b3',
    fontSize: 14,
    marginBottom: 10,
  },
  createInput: {
    backgroundColor: '#282828',
    borderRadius: 10,
    padding: 14,
    color: '#fff',
    fontSize: 16,
    borderWidth: 1,
    borderColor: '#3d3d3d',
  },
  createActions: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 12,
    marginTop: 16,
  },
  confirmButton: {
    flex: 1,
    backgroundColor: '#1DB954',
    borderRadius: 24,
    paddingVertical: 13,
    alignItems: 'center',
  },
  confirmButtonText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '700',
  },
  cancelButton: {
    flex: 1,
    borderWidth: 1,
    borderColor: '#3d3d3d',
    borderRadius: 24,
    paddingVertical: 13,
    alignItems: 'center',
  },
  cancelButtonText: {
    color: '#b3b3b3',
    fontSize: 15,
    fontWeight: '600',
  },
  buttonDisabled: {
    opacity: 0.5,
  },
  feedback: {
    marginTop: 14,
    borderRadius: 10,
    padding: 12,
    alignItems: 'center',
  },
  feedbackSuccess: {
    backgroundColor: 'rgba(29,185,84,0.16)',
    borderWidth: 1,
    borderColor: 'rgba(29,185,84,0.45)',
  },
  feedbackError: {
    backgroundColor: 'rgba(255,107,107,0.14)',
    borderWidth: 1,
    borderColor: 'rgba(255,107,107,0.4)',
  },
  feedbackInfo: {
    backgroundColor: 'rgba(255,179,71,0.12)',
    borderWidth: 1,
    borderColor: 'rgba(255,179,71,0.4)',
  },
  feedbackText: {
    color: '#fff',
    fontSize: 14,
    textAlign: 'center',
  },
});
