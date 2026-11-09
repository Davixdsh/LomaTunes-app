import React, { useEffect, useRef, useState, useCallback } from 'react';
import { View, Text, ScrollView, TouchableOpacity, StyleSheet } from 'react-native';
import Focusable from './Focusable';
import FocusManager from '../native/FocusManager';
import { onPrefetchChange } from '../services/prefetchService';
import { getCachedAudioSource, getCachedVideoSource } from '../services/audioSourceService';
import { getSongPreferences, getPlayerPreferences, approveStudioVersion, rejectStudioVersion,
  allowStudioVersion, clearApprovedStudio, setSongFeedback, setPairOffset, sourcePairKey,
  setDataSaver, retryMusicPreferenceSync, onMusicPreferencesChange } from '../services/musicPreferencesService';

export default function MusicPreferencesModal({ visible, track, playingAudioSource, onClose, onChanged }) {
  const [openedTrack, setOpenedTrack] = useState(null);
  const [openedAudio, setOpenedAudio] = useState(null);
  const [preferences, setPreferences] = useState(null);
  const [settings, setSettings] = useState(null);
  const [audio, setAudio] = useState(null);
  const [video, setVideo] = useState(null);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const scroll = useRef(null), scrollOffset = useRef(0), alive = useRef(true);
  const request = useRef(0), offsetDirty = useRef(false), offsetIdentity = useRef(null);
  useEffect(() => () => { alive.current = false; request.current++; }, []);
  useEffect(() => {
    if (!visible) return undefined;
    alive.current = true;
    setOpenedTrack(track); setOpenedAudio(playingAudioSource || null); setMessage(''); setPreferences(null); setBusy(false); offsetDirty.current = false; offsetIdentity.current = null;
    FocusManager.setActiveGroups(['music-preferences'], 'music-preferences');
    return () => {
      request.current++;
      FocusManager.setActiveGroups(['player'], 'player');
      setTimeout(() => FocusManager.focus('player-play-pause'), 0);
    };
  }, [visible]);
  const refresh = useCallback(async () => {
    if (!visible || !openedTrack) return;
    const generation = ++request.current;
    const [data, config] = await Promise.all([getSongPreferences(openedTrack), getPlayerPreferences()]);
    if (!alive.current || generation !== request.current) return;
    const a = openedAudio || getCachedAudioSource(openedTrack) || data.approved, v = getCachedVideoSource(openedTrack);
    setAudio(a); setVideo(v); setPreferences(data); setSettings(config);
    const identity = `${openedTrack.uri}:${sourcePairKey(a, v)}`;
    if (!offsetDirty.current || offsetIdentity.current !== identity) setOffset(data.offsets?.[sourcePairKey(a, v)] || 0);
    offsetIdentity.current = identity;
  }, [visible, openedTrack, openedAudio]);
  useEffect(() => { refresh().catch(error => setMessage(error.message)); }, [refresh]);
  useEffect(() => onMusicPreferencesChange(() => { refresh().catch(error => { if (alive.current) setMessage(error.message); }); }), [refresh]);

  useEffect(() => onPrefetchChange(() => { refresh().catch(error => { if (alive.current) setMessage(error.message); }); }), [refresh]);

  const perform = async (action, type) => {
    if (busy) return;
    setBusy(true); setMessage('Salvando…');
    try {
      const result = await action();
      if (!alive.current) return;
      setMessage(result.cloud === 'synced' ? 'Salvo e sincronizado no Firebase.' : 'Salvo no aparelho; sincronização Firebase pendente.');
      await refresh();
      await onChanged?.({ type, track: openedTrack });
    } catch (error) { if (alive.current) setMessage(`Não foi possível salvar: ${error.message}`); }
    finally { if (alive.current) setBusy(false); }
  };
  if (!visible || !openedTrack) return null;
  const pair = sourcePairKey(audio, video);
  const sourceValid = audio?.videoId;
  let order = 0;
  const button = (id, label, action, disabled = false) => (
    <Focusable key={id} id={`music-pref-${id}`} group="music-preferences" order={order++}
      scrollRef={scroll} scrollOffsetRef={scrollOffset} focusable={!busy && !disabled} onPress={action}>
      <TouchableOpacity focusable={false} disabled={busy || disabled} style={[styles.button, (busy || disabled) && styles.disabled]} onPress={action}>
        <Text style={styles.buttonText}>{label}</Text>
      </TouchableOpacity>
    </Focusable>
  );
  return (
    <View style={styles.overlay}>
      <ScrollView ref={scroll} style={styles.panel} contentContainerStyle={styles.content} nestedScrollEnabled
        onScroll={event => { scrollOffset.current = event.nativeEvent.contentOffset.y; }} scrollEventThrottle={16}>
        <Text style={styles.title}>Versões e preferências</Text>
        <Text style={styles.text}>{openedTrack.artist} — {openedTrack.title}</Text>
        <Text style={styles.text}>Áudio selecionado: {audio?.channel || (audio?.kind === 'catalog' ? 'Catálogo YouTube Music' : 'ainda não identificado')} {audio?.videoId ? `(${audio.videoId})` : ''}</Text>
        <Text style={styles.text}>Aprovações e rejeições compartilhadas no Firebase, inclusive para visitantes. Rejeitar como estúdio não bloqueia o videoclipe.</Text>
        {!openedAudio && <Text style={styles.text}>Ouça no modo Áudio antes de aprovar uma gravação.</Text>}
        {button('approve', 'Esta é a versão de estúdio correta', () => perform(() => approveStudioVersion(openedTrack, audio), 'approve'), !sourceValid || !openedAudio)}
        {button('reject', 'Não é estúdio — buscar outra versão', () => perform(() => rejectStudioVersion(openedTrack, audio), 'reject'), !sourceValid)}
        {button('unpin', 'Voltar à seleção automática', () => perform(() => clearApprovedStudio(openedTrack), 'unpin'), !preferences?.approved)}
        {(preferences?.rejectedAudioIds || []).map(id => button(`allow-${id}`, `Permitir novamente como estúdio: ${id}`, () => perform(() => allowStudioVersion(openedTrack, id), 'allow')))}
        <Text style={styles.section}>Fila · {preferences?.feedback === 'liked' ? 'Gostei' : preferences?.feedback === 'blocked' ? 'Não recomendar' : 'Sem preferência'}</Text>
        {button('like', 'Gostei — priorizar nas recomendações', () => perform(() => setSongFeedback(openedTrack, 'liked'), 'feedback'))}
        {button('block', 'Não recomendar novamente', () => perform(() => setSongFeedback(openedTrack, 'blocked'), 'feedback'))}
        {button('neutral', 'Remover preferência da fila', () => perform(() => setSongFeedback(openedTrack, 'neutral'), 'feedback'))}
        <Text style={styles.section}>Sincronização manual opcional</Text>
        <Text style={styles.text}>Clipe começa {(offset / 1000).toFixed(1)} s depois do áudio. Use valores negativos se começar antes. O ajuste vale somente para este par de vídeos.</Text>
        {button('minus', '− 1 segundo no clipe', () => { offsetDirty.current = true; setOffset(value => Math.max(-120000, value - 1000)); }, !pair)}
        {button('plus', '+ 1 segundo no clipe', () => { offsetDirty.current = true; setOffset(value => Math.min(120000, value + 1000)); }, !pair)}
        {button('save-offset', 'Salvar alinhamento deste par', () => { offsetDirty.current = false; return perform(() => setPairOffset(openedTrack, audio, video, offset), 'offset'); }, !pair)}
        {button('reset-offset', 'Zerar alinhamento', () => { offsetDirty.current = false; return perform(() => setPairOffset(openedTrack, audio, video, 0), 'offset'); }, !pair)}
        <Text style={styles.section}>Dados móveis</Text>
        {button('data', settings?.dataSaver ? 'Economia ativada — preparar clipes também' : 'Ativar economia — clipes só ao escolher', () => perform(() => setDataSaver(!settings?.dataSaver), 'settings'))}
        {button('sync', 'Tentar sincronizar preferências', () => perform(() => retryMusicPreferenceSync(openedTrack), 'sync'))}
        <Text accessibilityLiveRegion="polite" style={styles.text}>{message}</Text>
        {button('close', 'Fechar', onClose)}
      </ScrollView>
    </View>
  );
}
const styles = StyleSheet.create({
  overlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 100, backgroundColor: 'rgba(0,0,0,0.92)', alignItems: 'center', justifyContent: 'center', padding: 20 },
  panel: { width: '100%', maxWidth: 850, maxHeight: '95%', backgroundColor: '#181818', borderRadius: 16 },
  content: { padding: 20, gap: 10 }, title: { fontSize: 24, color: '#fff', fontWeight: 'bold' },
  text: { color: '#ccc', fontSize: 15 }, section: { color: '#1DB954', fontSize: 18, fontWeight: 'bold', marginTop: 12 },
  button: { padding: 14, borderRadius: 10, backgroundColor: '#303030' },
  buttonText: { color: '#fff', fontSize: 15 }, disabled: { opacity: 0.4 },
});
