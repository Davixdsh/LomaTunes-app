import React, { useEffect, useRef, useState } from 'react';
import { Text, TextInput, TouchableOpacity, View, StyleSheet } from 'react-native';
import Focusable from './Focusable';
import FocusManager from '../native/FocusManager';
import { importPlaylist, playlistSources } from '../services/playlistImport';

export default function PlaylistImporter({ onDone, onClose, scrollRef, scrollOffsetRef }) {
  const [source, setSource] = useState(null);
  const [id, setId] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef(null);
  const pending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => FocusManager.focus(source ? 'import-id' : 'import-youtube'), 0);
    return () => clearTimeout(timer);
  }, [source]);

  async function submit() {
    if (pending.current || !source) return;
    pending.current = true;
    setBusy(true);
    setStatus('Localizando as faixas…');
    try {
      const result = await importPlaylist(source.key, id, (count, total) => {
        if (mounted.current) setStatus(`Salvando ${count} de ${total} faixas…`);
      });
      if (mounted.current) onDone(result);
    } catch (err) {
      if (mounted.current) setStatus(err.message || 'Falha ao importar. Tente novamente com o mesmo ID.');
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  const focus = { group: 'library', scrollRef, scrollOffsetRef };
  function button(key, label, action, order) {
    return (
      <Focusable key={key} {...focus} id={key} order={order} accessibilityLabel={label} focusable={!busy} onPress={action}>
        <TouchableOpacity accessibilityRole="button" disabled={busy} focusable={false} onPress={action} style={styles.button}>
          <Text style={styles.buttonText}>{label}</Text>
        </TouchableOpacity>
      </Focusable>
    );
  }
  return (
    <View style={styles.container}>
      <Text style={styles.heading}>{source ? source.name : 'De onde quer importar a playlist?'}</Text>
      <Text style={styles.text}>A playlist precisa ser pública ou não listada, se a plataforma oferecer essa opção.</Text>
      {source ? (
        <>
          <Text selectable style={styles.prefix}>{source.prefix}</Text>
          <Focusable {...focus} id="import-id" order={3} focusable={!busy} onPress={() => input.current?.focus()}>
            <TextInput ref={input} accessibilityLabel="ID da playlist" placeholder="ID da playlist"
              placeholderTextColor="#aaa" value={id} onChangeText={setId} onSubmitEditing={submit}
              autoCorrect={false} autoCapitalize="none" editable={!busy} returnKeyType="go" style={styles.input} />
          </Focusable>
          <View style={styles.actions}>
            {button('import-submit', 'Importar', submit, 4)}
            {button('import-platform', 'Trocar plataforma', () => { setId(''); setStatus(''); setSource(null); }, 5)}
          </View>
        </>
      ) : (
        <View style={styles.actions}>
          {playlistSources.map((p, i) => button('import-' + p.key, p.name, () => setSource(p), 2 + i))}
        </View>
      )}
      {!!status && <Text accessibilityLiveRegion="polite" style={styles.text}>{status}</Text>}
      {!busy && button('import-cancel', 'Cancelar', onClose, 8)}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { backgroundColor: '#202020', borderRadius: 10, padding: 15, marginBottom: 12, gap: 10 },
  heading: { color: '#fff', fontSize: 18, fontWeight: '600' },
  text: { color: '#ddd' },
  prefix: { color: '#b3b3b3', fontSize: 15 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  button: { minHeight: 48, justifyContent: 'center', paddingHorizontal: 13, paddingVertical: 10, borderRadius: 6, backgroundColor: '#303030' },
  buttonText: { color: '#fff', fontWeight: '600' },
  input: { minHeight: 48, color: '#fff', borderRadius: 6, padding: 10, backgroundColor: '#303030' },
});
