import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, PermissionsAndroid, Platform, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import useAppLayout from '../layout/useAppLayout';
import Focusable from '../components/Focusable';
import {
  boxState, forgetBox, pairBox, pairWithPhoneCode, refreshBoxCatalog, searchBoxMusic, sendTrackToBox, setBoxBackground, subscribeBox,
} from '../services/boxCompanion';

function Action({ scrollProps, id, order, label, onPress, disabled }) {
  return (
    <Focusable {...scrollProps} id={id} group="boxcompanion" order={order} onPress={onPress} focusable={!disabled}>
      <TouchableOpacity accessibilityRole="button" focusable={false} disabled={disabled}
        onPress={onPress} style={[styles.action, disabled && styles.disabled]}>
        <Text style={styles.actionText}>{label}</Text>
      </TouchableOpacity>
    </Focusable>
  );
}

export default function BoxCompanionScreen() {
  const { pageStyle, isTV, verticalInset } = useAppLayout();
  const page = useRef(null);
  const offset = useRef(0);
  const scrollProps = { scrollRef: page, scrollOffsetRef: offset };

  const box = useSyncExternalStore(subscribeBox, boxState, boxState);
  const [address, setAddress] = useState('');
  const [pin, setPin] = useState('');
  const [phonePin, setPhonePin] = useState('');
  const connection = useRef(null);
  useEffect(() => () => connection.current?.abort(), []);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [status, setStatus] = useState('');
  const [pairing, setPairing] = useState(false);
  const [searching, setSearching] = useState(false);
  const addressInput = useRef(null);
  const pinInput = useRef(null);
  const searchInput = useRef(null);

  async function connect() {
    setPairing(true);
    setStatus('');
    try {
      await pairBox(address || box.address, pin);
      setPin('');
    } catch (error) { setStatus(error.message); }
    finally { setPairing(false); }
  }

  async function generateCode() {
    const active = new AbortController();
    connection.current = active;
    setPairing(true);
    setStatus('');
    try { await pairWithPhoneCode(address || box.address, setPhonePin, active.signal); }
    catch (error) { if (!active.signal.aborted) setStatus(error.message); }
    finally {
      if (!active.signal.aborted) { setPhonePin(''); setPairing(false); }
    }
  }

  async function toggleBackground() {
    setStatus('');
    try {
      if (!box.background && Platform.Version >= 33) {
        await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
      }
      await setBoxBackground(!box.background);
    } catch (error) { setStatus(error.message); }
  }

  async function search() {
    const term = query.trim();
    if (!term || searching) return;
    setSearching(true);
    setStatus('');
    setResults([]);
    try {
      const tracks = await searchBoxMusic(term);
      setResults(tracks);
      if (!tracks.length) setStatus('Nenhuma música encontrada.');
    } catch (error) { setStatus(error.message); }
    finally { setSearching(false); }
  }

  function forget() {
    setStatus('');
    forgetBox().catch(error => setStatus(error.message));
  }

  async function send(track) {
    setStatus('');
    try { await sendTrackToBox(track); }
    catch (error) { setStatus(error.message); }
  }

  return (
    <ScrollView ref={page} onScroll={event => { offset.current = event.nativeEvent.contentOffset.y; }} scrollEventThrottle={16}
      style={styles.screen} contentContainerStyle={[styles.content, pageStyle, { maxWidth: isTV ? 1000 : 760, paddingVertical: Math.max(20, verticalInset) }]} keyboardShouldPersistTaps="handled">
      <Text style={[styles.status, box.online && styles.online]}>
        {box.online ? `Conectado · ${box.address}` : 'Caixa indisponível'}
      </Text>

      <View style={styles.card}>
        <Text style={styles.label}>Parear celular</Text>
        <Text style={styles.text}>Na caixa, abra Perfil → Rede, pareamento e diagnóstico → Parear celular. Digite o IP exibido na caixa e gere um código para digitar nela.</Text>
        <Focusable {...scrollProps} id="box-ip" group="boxcompanion" order={0} onPress={() => addressInput.current?.focus()}>
          <TextInput ref={addressInput} accessibilityLabel="IP da caixa" value={address}
            style={styles.input} placeholder={box.address || 'IP da caixa'}
            keyboardType="decimal-pad" maxLength={15} autoCorrect={false} placeholderTextColor="#9fb8ac"
            onChangeText={setAddress} />
        </Focusable>
        <Action scrollProps={scrollProps} id="box-generate" order={0.5} label={phonePin ? 'Aguardando confirmação na caixa…' : 'Gerar código no app'}
          onPress={generateCode} disabled={pairing || !(address || box.address)} />
        {!!phonePin && <Text style={styles.label} accessibilityLiveRegion="polite">Código para digitar na caixa: {phonePin}</Text>}
        <Text style={styles.text}>Firmware anterior: digite abaixo o código que aparece na caixa.</Text>
        <Focusable {...scrollProps} id="box-pin" group="boxcompanion" order={1} onPress={() => pinInput.current?.focus()}>
          <TextInput ref={pinInput} accessibilityLabel="Código de seis dígitos" value={pin}
            style={styles.input} placeholder="Código de seis dígitos" keyboardType="number-pad"
            maxLength={6} autoCorrect={false} placeholderTextColor="#9fb8ac" onChangeText={setPin} />
        </Focusable>
        <Action scrollProps={scrollProps} id="box-pair" order={2} label={pairing ? 'Pareando…' : 'Parear'} onPress={connect}
          disabled={pairing || pin.length !== 6 || !(address || box.address)} />
        {!!box.address && (
          <Focusable {...scrollProps} id="box-forget" group="boxcompanion" order={3} onPress={forget} focusable={!pairing}>
            <TouchableOpacity accessibilityRole="button" focusable={false} style={styles.secondary} disabled={pairing}
              onPress={forget}>
              <Text style={styles.text}>Esquecer caixa</Text>
            </TouchableOpacity>
          </Focusable>
        )}
      </View>

      {!!box.address && (
        <View style={styles.card}>
          <Text style={styles.label}>Conexão em segundo plano</Text>
          <Text style={styles.text}>
            Ative para a caixa continuar recebendo buscas, músicas e letras quando você sair desta tela ou apagar a tela do celular.
          </Text>
          <Action scrollProps={scrollProps} id="box-background" order={4} label={box.background ? 'Desativar segundo plano' : 'Ativar segundo plano'} onPress={toggleBackground} />
          <Action scrollProps={scrollProps} id="box-sync" order={5} label={box.syncing ? 'Sincronizando…' : 'Sincronizar telas'} onPress={refreshBoxCatalog}
            disabled={!box.online || box.syncing} />
          {!!box.contentError && <Text style={styles.status}>{box.contentError}</Text>}
        </View>
      )}

      <View style={styles.card}>
        <Text style={styles.label}>Buscar música</Text>
        <Focusable {...scrollProps} id="box-query" group="boxcompanion" order={6} onPress={() => searchInput.current?.focus()}>
          <TextInput ref={searchInput} accessibilityLabel="Nome da música" value={query} style={styles.input}
            placeholder="Nome da música ou artista" placeholderTextColor="#9fb8ac"
            onChangeText={setQuery} onSubmitEditing={search} returnKeyType="search" maxLength={100} />
        </Focusable>
        <Action scrollProps={scrollProps} id="box-search" order={7} label="Buscar" onPress={search} disabled={searching || !query.trim()} />
        {searching && <ActivityIndicator color="#75e0b3" />}
        {results.map((track, index) => {
          const disabled = !box.online || !!box.sending || box.card === false;
          const select = () => send(track);
          return (
            <Focusable {...scrollProps} key={track.id} id={`box-track-${track.id}`} group="boxcompanion"
              order={8 + index} focusable={!disabled} onPress={select}>
              <TouchableOpacity accessibilityRole="button" focusable={false} onPress={select}
                disabled={disabled} style={styles.track}>
                <View style={styles.trackText}>
                  <Text numberOfLines={1} style={styles.trackName}>{track.title}</Text>
                  <Text numberOfLines={1} style={styles.text}>{track.artist}</Text>
                </View>
                <Text style={styles.online}>Tocar na caixa</Text>
              </TouchableOpacity>
            </Focusable>
          );
        })}
      </View>
      {box.card === false && <Text style={styles.status}>Insira um microSD FAT32 e reinicie a caixa.</Text>}
      {box.audio === false && <Text style={styles.status}>A saída de áudio da caixa está indisponível.</Text>}
      {!!box.sending && <Text style={styles.text}>Enviando {box.sending}…</Text>}
      {!!(status || box.notice) && <Text accessibilityLiveRegion="polite" style={styles.text}>{status || box.notice}</Text>}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#101619' },
  content: { width: '100%', maxWidth: 650, alignSelf: 'center', padding: 20, gap: 14 },
  status: { color: '#f2bb78' },
  online: { color: '#75e0b3' },
  card: { padding: 16, gap: 12, backgroundColor: '#1b2426', borderRadius: 14 },
  label: { color: '#f3fbf6', fontWeight: '600', fontSize: 18 },
  text: { color: '#aac0b9' },
  input: { color: '#f3fbf6', backgroundColor: '#101619', minHeight: 46, borderRadius: 8, paddingHorizontal: 12 },
  action: { minHeight: 44, justifyContent: 'center', alignItems: 'center', backgroundColor: '#75e0b3', borderRadius: 8 },
  disabled: { opacity: 0.5 },
  actionText: { color: '#101619', fontWeight: '700' },
  secondary: { minHeight: 40, justifyContent: 'center' },
  track: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10, borderTopWidth: 1, borderTopColor: '#2e3b3c' },
  trackText: { flex: 1 },
  trackName: { color: '#f3fbf6', fontWeight: '600' },
});
