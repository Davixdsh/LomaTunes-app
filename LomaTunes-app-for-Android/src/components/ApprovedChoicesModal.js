import React, { useEffect, useRef, useState } from 'react';
import { View, Text, TextInput, ScrollView, TouchableOpacity, StyleSheet, BackHandler } from 'react-native';
import Focusable from './Focusable';
import FocusManager from '../native/FocusManager';
import { listApprovedChoices, clearSavedChoice } from '../services/musicPreferencesService';
import { normalizeName } from '../services/artistService';

export default function ApprovedChoicesModal({ visible, onClose }) {
  const [records, setRecords] = useState([]), [query, setQuery] = useState(''), [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  const scroll = useRef(null), offset = useRef(0), request = useRef(0), input = useRef(null);
  useEffect(() => {
    if (!visible) return undefined;
    FocusManager.setActiveGroups(['approved-choices'], 'approved-choices'); refresh();
    const close = () => { onClose(); return true; };
    const remove = FocusManager.pushBackHandler(close);
    const hardware = BackHandler.addEventListener('hardwareBackPress', close);
    return () => { request.current++; remove(); hardware.remove(); FocusManager.setActiveGroups(['profile', 'default'], 'profile'); setTimeout(() => FocusManager.focus('profile-approvals'), 0); };
  }, [visible]);
  async function refresh() {
    const generation = ++request.current; setBusy(true); setMessage('Consultando Firebase…');
    try {
      const result = await listApprovedChoices();
      if (generation !== request.current) return;
      setRecords(result.records); setMessage(result.cloudError ? `Exibindo dados locais; Firebase pendente: ${result.cloudError}` : 'Catálogo atualizado do Firebase.');
    } catch (error) { if (generation === request.current) setMessage(error.message); }
    finally { if (generation === request.current) setBusy(false); }
  }
  async function remove(id, type) {
    setBusy(true);
    try { await clearSavedChoice(id, type); await refresh(); }
    catch (error) { setMessage(error.message); setBusy(false); }
  }
  if (!visible) return null;
  let order = 0;
  const button = (id, label, action) => <Focusable key={id} id={`approvals-${id}`} group="approved-choices" order={order++} scrollRef={scroll} scrollOffsetRef={offset} focusable={!busy || id === 'close'} onPress={action}>
    <TouchableOpacity focusable={false} disabled={busy && id !== 'close'} style={styles.button} onPress={action}><Text style={styles.text}>{label}</Text></TouchableOpacity>
  </Focusable>;
  const filtered = records.filter(item => normalizeName(`${item.artist} ${item.title} ${item.approvedLyrics?.title || ''}`).includes(normalizeName(query)));
  return <View style={styles.overlay}><ScrollView ref={scroll} style={styles.panel} contentContainerStyle={styles.content} onScroll={event => { offset.current = event.nativeEvent.contentOffset.y; }} scrollEventThrottle={16}>
    <Text style={styles.title}>Letras e versões aprovadas</Text>
    <Text style={styles.text}>Catálogo compartilhado, inclusive para visitantes. Remover uma aprovação altera a escolha compartilhada em todos os aparelhos.</Text>
    <Focusable id="approvals-query" group="approved-choices" order={order++} scrollRef={scroll} scrollOffsetRef={offset} onPress={() => input.current?.focus()}><TextInput ref={input} value={query} onChangeText={setQuery} placeholder="Buscar música ou artista" placeholderTextColor="#aaa" style={styles.input} /></Focusable>
    {button('refresh', 'Atualizar do Firebase', refresh)}
    <Text style={styles.text}>{filtered.length} registro(s) · {message}</Text>
    {filtered.map(item => <View key={item.id} style={styles.card}>
      <Text style={styles.title}>{item.artist || item.approved?.artist || 'Artista'} — {item.title || item.approvedLyrics?.title || item.approved?.title || 'Música'}</Text>
      {item.approved && <Text style={styles.text}>Estúdio: {item.approved.channel || item.approved.title} · {item.approved.videoId}</Text>}
      {item.approvedLyrics && <Text style={styles.text}>Letra LRCLIB: {item.approvedLyrics.id} · {item.approvedLyrics.title}</Text>}
      <Text style={styles.text}>Rejeições de áudio: {item.rejectedAudioIds.length} · {item.cloud === 'synced' ? 'Sincronizado' : 'Pendente'}</Text>
      {item.approved && button(`${item.id}-audio`, 'Excluir aprovação de estúdio', () => remove(item.id, 'audio'))}
      {item.approvedLyrics && button(`${item.id}-lyrics`, 'Excluir aprovação da letra', () => remove(item.id, 'lyrics'))}
      {button(`${item.id}-all`, 'Excluir escolhas deste registro', () => remove(item.id))}
    </View>)}
    {button('close', 'Fechar', onClose)}
  </ScrollView></View>;
}
const styles = StyleSheet.create({
  overlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 120, padding: 20, backgroundColor: 'rgba(0,0,0,0.96)', alignItems: 'center', justifyContent: 'center' },
  panel: { width: '100%', maxWidth: 950, maxHeight: '96%', borderRadius: 14, backgroundColor: '#181818' }, content: { padding: 18, gap: 12 },
  title: { fontSize: 20, color: '#fff', fontWeight: 'bold' }, text: { color: '#ddd', fontSize: 15 },
  button: { backgroundColor: '#303030', padding: 13, borderRadius: 10 }, card: { padding: 14, borderRadius: 12, backgroundColor: '#242424', gap: 10 }, input: { padding: 14, borderRadius: 10, color: '#fff', backgroundColor: '#303030' },
});
