/**
 * AddToPlaylistModal - LomaTunes Mobile
 *
 * Janela totalmente interna do aplicativo para adicionar a música atual a uma
 * playlist (nada de diálogos nativos do Android). É aberta sobre o Player e:
 *  - lista as playlists do usuário em ordem alfabética;
 *  - permite criar uma nova playlist e adicionar a música automaticamente;
 *  - evita duplicatas;
 *  - prende o foco do controle remoto/D-pad dentro da janela (grupo de foco
 *    exclusivo), devolvendo o foco ao Player ao fechar.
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
} from 'react-native';
import useAppLayout from '../layout/useAppLayout';

import Focusable from './Focusable';
import FocusManager from '../native/FocusManager';
import { getUserId } from '../services/userService';
import {
  getPlaylistsSorted,
  addTrackToPlaylist,
  createPlaylistAndAddTrack,
} from '../services/playlistService';

const FEEDBACK_DURATION_MS = 2000;
const PLAYER_FOCUS_GROUP = 'player';
const MODAL_FOCUS_GROUP = 'playlist-modal';

export default function AddToPlaylistModal({ visible, track, onClose }) {
  const { isTV, short } = useAppLayout();
  const [playlists, setPlaylists] = useState([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [userId, setUserId] = useState(null);
  const [view, setView] = useState('list'); // 'list' | 'create'
  const [createName, setCreateName] = useState('');
  const [feedback, setFeedback] = useState(null); // { type, text }
  // Congela a música que estava tocando quando a janela abriu (não muda se o
  // Player avançar sozinho enquanto a janela está aberta).
  const [openedTrack, setOpenedTrack] = useState(null);
  const listScrollRef = useRef(null);
  const listOffsetRef = useRef(0);
  const createInputRef = useRef(null);
  const feedbackTimerRef = useRef(null);
  const mountedRef = useRef(true);

  // Estados de carregamento/erro também são estados da janela (sem estados
  // adicionais fora do modal).
  const [loadError, setLoadError] = useState(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    };
  }, []);

  // Ao abrir, o foco fica preso dentro do modal (grupo exclusivo). Ao fechar,
  // o comportamento normal do Player é restaurado com o foco no controle
  // principal.
  useEffect(() => {
    if (!visible) return undefined;
    FocusManager.setActiveGroups([MODAL_FOCUS_GROUP], MODAL_FOCUS_GROUP);
    return () => {
      // Devolve o foco ao contexto exclusivo do Player ao fechar a janela.
      FocusManager.setActiveGroups([PLAYER_FOCUS_GROUP], PLAYER_FOCUS_GROUP);
      setTimeout(() => FocusManager.focus('player-play-pause'), 0);
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    };
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    setView('list');
    setCreateName('');
    setFeedback(null);
    setLoadError(null);
    setOpenedTrack(track || null);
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
      if (result.error) setLoadError(result.error);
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
      // Fecha discretamente após a confirmação.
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
      // A música atual foi adicionada automaticamente após a criação.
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
    <View style={styles.overlay}>
      <ScrollView ref={listScrollRef}
        style={[styles.panel, isTV && styles.panelTV, short && styles.shortPanel]}
        contentContainerStyle={[styles.panelContent, short && styles.shortContent]}
        onScroll={event => { listOffsetRef.current = event.nativeEvent.contentOffset.y; }}
        scrollEventThrottle={16} keyboardShouldPersistTaps="handled"
      >
        <Text style={styles.title}>Adicionar à playlist</Text>

        {view === 'create' ? (
          <View style={styles.createContainer}>
            <Text style={styles.createLabel}>Nome da nova playlist</Text>
            <Focusable
              id="playlist-modal-name-input"
              group={MODAL_FOCUS_GROUP}
              scrollRef={listScrollRef} scrollOffsetRef={listOffsetRef}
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
                scrollRef={listScrollRef} scrollOffsetRef={listOffsetRef}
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
                scrollRef={listScrollRef} scrollOffsetRef={listOffsetRef}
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
          <View>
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
                scrollRef={listScrollRef} scrollOffsetRef={listOffsetRef}
                order={index}
                focusable={!busy}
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
                scrollRef={listScrollRef} scrollOffsetRef={listOffsetRef}
                order={playlists.length}
                focusable={!busy}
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
          </View>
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
              scrollRef={listScrollRef} scrollOffsetRef={listOffsetRef}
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
      </ScrollView>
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
    maxHeight: '94%',
    flexGrow: 0,
    backgroundColor: '#1e1e1e',
    borderRadius: 18,
    borderWidth: 1,
    borderColor: '#3d3d3d',
  },
  panelContent: { padding: 18 },
  shortContent: { paddingVertical: 10 },
  shortPanel: { maxHeight: '100%' },
  panelTV: {
    maxWidth: 680,
    maxHeight: '78%',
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
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: 12,
    marginTop: 16,
  },
  confirmButton: {
    minHeight: 48,
    paddingHorizontal: 16,
    justifyContent: 'center',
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
    minHeight: 48,
    paddingHorizontal: 16,
    justifyContent: 'center',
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
