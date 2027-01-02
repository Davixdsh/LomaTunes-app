import React, { useState, useRef, useEffect } from 'react';
import { View, Text, TextInput, ScrollView, TouchableOpacity, StyleSheet, BackHandler } from 'react-native';
import Focusable from './Focusable';
import FocusManager from '../native/FocusManager';
import { searchLyricsVersions } from '../services/lyricsService';
import { approveLyricsVersion, clearApprovedLyrics, getPlayerPreferences, getPreferenceScope, setLyricsDisplay } from '../services/musicPreferencesService';
import { normalizeLyricsDisplay } from '../utils/lyricsPreferences';
import { TRANSLATION_LANGUAGES, translationLanguageName } from '../services/lyricsTranslation';
import { cleanArtistName } from '../services/artistService';

export default function LyricsPickerModal({ visible, track, currentLyrics, onClose, onChanged, returnGroup = 'player', returnFocusId = 'player-lyrics-toggle' }) {
  const [openedTrack, setOpenedTrack] = useState(null), [query, setQuery] = useState('');
  const [records, setRecords] = useState([]), [selected, setSelected] = useState(null);
  const [loading, setLoading] = useState(false), [saving, setSaving] = useState(false), [message, setMessage] = useState('');
  const [display, setDisplay] = useState(normalizeLyricsDisplay());
  const generation = useRef(0), session = useRef(0), scope = useRef('guest');
  const scroll = useRef(null), offset = useRef(0), preview = useRef(null), previewOffset = useRef(0);
  const versions = useRef(null), versionsOffset = useRef(0);
  const input = useRef(null), previewHeight = useRef(0), previewContent = useRef(0);
  useEffect(() => {
    if (!visible) return undefined;
    const currentSession = ++session.current;
    scope.current = getPreferenceScope();
    setOpenedTrack(track); setRecords([]); setSelected(currentLyrics || null); setMessage(''); setSaving(false);
    const text = `${cleanArtistName(track?.artist)} ${track?.title || ''}`.trim(); setQuery(text);
    FocusManager.setActiveGroups(['lyrics-picker'], 'lyrics-picker');
    getPlayerPreferences().then(value => { if (session.current === currentSession) setDisplay(normalizeLyricsDisplay(value.lyricsDisplay)); }).catch(error => { if (session.current === currentSession) setMessage(error.message); });
    if (track) search(text, track);
    else setLoading(false);
    const close = () => { onClose(); return true; };
    const removeBack = FocusManager.pushBackHandler(close);
    const hardwareBack = BackHandler.addEventListener('hardwareBackPress', close);
    return () => {
      session.current++; generation.current++;
      removeBack(); hardwareBack.remove();
      FocusManager.setActiveGroups(returnGroup === 'player' ? ['player'] : [returnGroup, 'default'], returnGroup);
      setTimeout(() => FocusManager.focus(returnFocusId), 0);
    };
  }, [visible]);
  async function search(text = query, song = openedTrack) {
    const request = ++generation.current;
    setLoading(true); setMessage('Consultando versões…');
    try {
      const result = await searchLyricsVersions(song, { query: text });
      if (request !== generation.current) return;
      setRecords(result.records || []);
      setMessage(result.ok ? `${result.records.length} versão(ões). Selecione uma para conferir antes de aprovar.` : result.error);
    } catch (error) { if (request === generation.current) setMessage(error.message); }
    finally { if (request === generation.current) setLoading(false); }
  }
  async function save(action, type = 'lyrics') {
    if (saving) return;
    const currentSession = session.current;
    setSaving(true);
    try {
      if (scope.current !== getPreferenceScope()) throw new Error('O perfil mudou. Feche e reabra esta janela.');
      await action();
      if (currentSession !== session.current) return;
      setMessage('Salvo neste aparelho.');
      await onChanged?.(openedTrack, { type });
    } catch (error) { if (currentSession === session.current) setMessage(`Não foi possível salvar: ${error.message}`); }
    finally { if (currentSession === session.current) setSaving(false); }
  }
  const changeDisplay = patch => save(async () => {
    const value = normalizeLyricsDisplay({ ...display, ...patch });
    const result = await setLyricsDisplay(value); setDisplay(value); return result;
  }, 'display');
  if (!visible) return null;
  let order = 0;
  const button = (id, text, action, disabled = false, inList = false) => <Focusable key={id} id={`lyrics-picker-${id}`} group="lyrics-picker" order={order++} scrollRef={inList ? versions : scroll} scrollOffsetRef={inList ? versionsOffset : offset} scrollRefs={inList ? [{ ref: scroll, offsetRef: offset }] : []} focusable={!saving && !disabled} onPress={action}>
    <TouchableOpacity focusable={false} disabled={saving || disabled} onPress={action} style={[styles.button, (saving || disabled) && { opacity: 0.4 }]}><Text style={styles.text}>{text}</Text></TouchableOpacity>
  </Focusable>;
  return <View style={styles.overlay}><ScrollView ref={scroll} style={styles.panel} contentContainerStyle={styles.content} onScroll={event => { offset.current = event.nativeEvent.contentOffset.y; }} scrollEventThrottle={16}>
    <Text style={styles.title}>Configurar letras</Text>
    {track && openedTrack ? <>
    <Text style={styles.text}>{openedTrack.artist} — {openedTrack.title}</Text>
    <Text style={styles.hint}>Pesquise pelo título, artista ou álbum. A busca do LRCLIB não pesquisa trechos do texto da letra.</Text>
    <Focusable id="lyrics-picker-query" group="lyrics-picker" order={order++} scrollRef={scroll} scrollOffsetRef={offset} onPress={() => input.current?.focus()}>
      <TextInput ref={input} style={styles.input} value={query} placeholder="Título ou artista" placeholderTextColor="#aaa" onChangeText={text => { generation.current++; setLoading(false); setQuery(text); }} onSubmitEditing={() => search()} />
    </Focusable>
    {button('search', loading ? 'Buscando…' : 'Pesquisar letras', () => search(), loading || !query.trim())}
    <Text style={styles.hint}>{records.length} opções · role esta lista para ver mais</Text>
    <ScrollView ref={versions} style={styles.versions} nestedScrollEnabled persistentScrollbar showsVerticalScrollIndicator onScroll={event => { versionsOffset.current = event.nativeEvent.contentOffset.y; }} scrollEventThrottle={16}>
      {records.map(record => button(`version-${record.id}`, `${selected?.id === record.id ? '✓ ' : ''}${record.artist} — ${record.title} · ${record.album || 'sem álbum'} · ${record.duration || '?'} s · ${record.synced ? 'sincronizada' : 'texto simples'}`, () => { setSelected(record); previewOffset.current = 0; preview.current?.scrollTo({ y: 0, animated: false }); }, false, true))}
    </ScrollView>
    {selected && <>
      <Text style={styles.title}>Prévia · {selected.artist} — {selected.title}</Text>
      <Focusable id="lyrics-picker-preview" group="lyrics-picker" order={order++} onDirection={direction => {
        const normalized = String(direction).toUpperCase();
        if (!['UP', 'DOWN'].includes(normalized)) return false;
        const next = Math.max(0, Math.min(previewContent.current - previewHeight.current, previewOffset.current + (normalized === 'DOWN' ? 160 : -160)));
        if (next === previewOffset.current) return false;
        previewOffset.current = next;
        preview.current?.scrollTo({ y: previewOffset.current, animated: true }); return true;
      }} scrollRef={scroll} scrollOffsetRef={offset}>
        <ScrollView ref={preview} style={[styles.preview, display.contrast === 'high' && { backgroundColor: '#000' }]} onLayout={event => { previewHeight.current = event.nativeEvent.layout.height; }} onContentSizeChange={(_width, height) => { previewContent.current = height; }} nestedScrollEnabled onScroll={event => { previewOffset.current = event.nativeEvent.contentOffset.y; }} scrollEventThrottle={16}>
          <Text style={[styles.text, { fontSize: Math.round(18 * display.fontScale), lineHeight: Math.round(28 * display.fontScale) }]}>{selected.lines?.length ? selected.lines.map(line => line.text).join('\n') : selected.plainText}</Text>
        </ScrollView>
      </Focusable>
      {button('approve', 'Aprovar esta letra para esta música', () => save(() => approveLyricsVersion(openedTrack, selected)), !selected.id)}
    </>}
    {button('automatic', 'Remover aprovação e usar seleção automática', () => save(() => clearApprovedLyrics(openedTrack)))}
    </> : <Text style={styles.hint}>Estas opções de aparência valem para todas as músicas. Depois de tocar uma faixa, abra esta tela novamente para escolher ou aprovar a letra dela.</Text>}
    <Text style={styles.text}>Tamanho: {Math.round(display.fontScale * 100)}% · Contraste: {display.contrast === 'high' ? 'alto' : 'normal'}</Text>
    {button('smaller', 'A− Diminuir letra', () => changeDisplay({ fontScale: display.fontScale - 0.1 }), display.fontScale <= 0.75)}
    {button('larger', 'A+ Aumentar letra', () => changeDisplay({ fontScale: display.fontScale + 0.1 }), display.fontScale >= 1.8)}
    {button('contrast', display.contrast === 'high' ? 'Usar contraste normal' : 'Usar alto contraste', () => changeDisplay({ contrast: display.contrast === 'high' ? 'normal' : 'high' }))}
    {button('script', `Texto: ${display.script === 'both' ? 'original + romanização' : display.script === 'romanized' ? 'romanização' : 'original'}`, () => changeDisplay({ script: display.script === 'both' ? 'original' : display.script === 'original' ? 'romanized' : 'both' }))}
    {button('subtle-animation', `Animação sutil das letras: ${display.subtleAnimation ? 'ligada' : 'desligada'}`, () => changeDisplay({ subtleAnimation: !display.subtleAnimation }))}
    {button('translation', `Tradução abaixo do original: ${display.showTranslation ? 'ligada' : 'desligada'}`, () => changeDisplay({ showTranslation: !display.showTranslation }))}
    {button('translation-language', `Traduzir para: ${translationLanguageName(display.translationLanguage)} (Google Tradutor)`, () => changeDisplay({ translationLanguage: TRANSLATION_LANGUAGES[(TRANSLATION_LANGUAGES.findIndex(l => l.code === display.translationLanguage) + 1) % TRANSLATION_LANGUAGES.length].code, showTranslation: true }))}
    {button('language', `Idioma da romanização: ${{ auto: 'automático', ko: 'coreano', ja: 'japonês', zh: 'chinês' }[display.language]}`, () => changeDisplay({ language: ['auto', 'ko', 'ja', 'zh'][(['auto', 'ko', 'ja', 'zh'].indexOf(display.language) + 1) % 4] }))}
    <Text style={styles.hint} accessibilityLiveRegion="polite">{message}</Text>
    {button('close', 'Fechar', onClose)}
  </ScrollView></View>;
}
const styles = StyleSheet.create({
  overlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 110, backgroundColor: 'rgba(0,0,0,0.95)', padding: 16, alignItems: 'center', justifyContent: 'center' },
  panel: { width: '100%', maxWidth: 900, maxHeight: '96%', borderRadius: 14, backgroundColor: '#181818' },
  content: { padding: 18, gap: 10 }, title: { color: '#fff', fontSize: 21, fontWeight: 'bold' },
  text: { color: '#fff', fontSize: 16 }, hint: { color: '#ccc', fontSize: 14 },
  input: { color: '#fff', backgroundColor: '#303030', padding: 14, borderRadius: 10 },
  button: { padding: 14, backgroundColor: '#303030', borderRadius: 10 }, preview: { maxHeight: 230, backgroundColor: '#222', padding: 12, borderRadius: 10 },
  versions: { maxHeight: 240, flexGrow: 0, borderWidth: 1, borderColor: '#444', borderRadius: 10 },
});
