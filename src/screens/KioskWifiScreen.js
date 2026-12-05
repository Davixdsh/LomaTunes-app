import React, { useCallback, useRef, useState } from 'react';
import {
  Keyboard, NativeModules, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import useAppLayout from '../layout/useAppLayout';
import Focusable from '../components/Focusable';

const wifi = NativeModules.LomaKioskWifi;
const securityOptions = [
  { value: 'wpa2', label: 'WPA2' },
  { value: 'wpa3', label: 'WPA3' },
  { value: 'open', label: 'Aberta' },
];

function WifiButton({ scrollProps, id, order, onPress, selected, disabled, children }) {
  return (
    <Focusable {...scrollProps} id={id} group="kioskwifi" order={order} onPress={onPress} focusable={!disabled}>
      <TouchableOpacity accessibilityRole="button" accessibilityState={{ selected, disabled }}
        onPress={onPress} disabled={disabled} focusable={false}
        style={[styles.button, selected && styles.selected, disabled && styles.disabled]}>
        <Text style={styles.buttonText}>{children}</Text>
      </TouchableOpacity>
    </Focusable>
  );
}

export default function KioskWifiScreen() {
  const { pageStyle, isTV, verticalInset } = useAppLayout();
  const page = useRef(null);
  const offset = useRef(0);
  const scrollProps = { scrollRef: page, scrollOffsetRef: offset };

  const [ssid, setSsid] = useState('');
  const [password, setPassword] = useState('');
  const [security, setSecurity] = useState('wpa2');
  const [hidden, setHidden] = useState(false);
  const [status, setStatus] = useState(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const active = useRef(false);
  const operation = useRef(false);
  const nameInput = useRef(null);
  const passwordInput = useRef(null);

  useFocusEffect(useCallback(() => {
    if (!wifi) return undefined;
    active.current = true;
    let alive = true;
    const refresh = async () => {
      try {
        const result = await wifi.status();
        if (alive) setStatus(result);
      } catch (error) {
        if (alive) setMessage(error.message);
      }
    };
    refresh();
    const timer = setInterval(refresh, 2500);
    return () => {
      active.current = false;
      alive = false;
      clearInterval(timer);
      setPassword('');
    };
  }, []));

  async function connect() {
    if (!status?.managed || !ssid || operation.current) return;
    operation.current = true;
    setPending(true);
    setMessage('');
    Keyboard.dismiss();
    try {
      await wifi.connect(ssid, security === 'open' ? '' : password, security, hidden);
      if (active.current) {
        setPassword('');
        setMessage('Conexão solicitada. Aguarde o estado da internet acima.');
      }
    } catch (error) {
      if (active.current) setMessage(error.message || 'O Android não conseguiu solicitar a conexão.');
    } finally {
      operation.current = false;
      if (active.current) setPending(false);
    }
  }

  const networkLabel = status?.internet
    ? 'Internet disponível pelo Wi-Fi'
    : status?.wifi ? 'Wi-Fi conectado, sem internet confirmada' : 'Wi-Fi desconectado';

  return (
    <ScrollView ref={page} onScroll={event => { offset.current = event.nativeEvent.contentOffset.y; }} scrollEventThrottle={16}
      contentContainerStyle={[styles.page, pageStyle, { maxWidth: isTV ? 1000 : 760, paddingVertical: Math.max(16, verticalInset) }]} keyboardShouldPersistTaps="handled">
      <Text style={styles.status}>{status ? networkLabel : 'Consultando a conexão…'}</Text>
      {!!status && !status.locked && (
        <Text style={styles.body}>{status.policyError || 'A ativação do modo quiosque está pendente.'}</Text>
      )}
      <Text style={styles.body}>Nome da rede Wi-Fi</Text>
      <Focusable {...scrollProps} id="wifi-ssid" group="kioskwifi" order={0} onPress={() => nameInput.current?.focus()}>
        <TextInput ref={nameInput} style={styles.input} value={ssid} onChangeText={setSsid}
          accessibilityLabel="Nome da rede Wi-Fi" autoCapitalize="none" autoCorrect={false} />
      </Focusable>
      <View style={styles.row}>
        {securityOptions.map(({ value, label }, index) => (
          <WifiButton scrollProps={scrollProps} key={value} id={`wifi-security-${value}`} order={1 + index}
            selected={security === value} onPress={() => setSecurity(value)}>{label}</WifiButton>
        ))}
        <WifiButton scrollProps={scrollProps} id="wifi-hidden" order={4} selected={hidden}
          onPress={() => setHidden(value => !value)}>Rede oculta</WifiButton>
      </View>
      {security !== 'open' && (
        <>
          <Text style={styles.body}>Senha</Text>
          <Focusable {...scrollProps} id="wifi-password" group="kioskwifi" order={5} onPress={() => passwordInput.current?.focus()}>
            <TextInput ref={passwordInput} style={styles.input} value={password} onChangeText={setPassword}
              accessibilityLabel="Senha do Wi-Fi" secureTextEntry autoComplete="off" importantForAutofill="no"
              autoCapitalize="none" autoCorrect={false}
              returnKeyType="go" onSubmitEditing={connect} />
          </Focusable>
        </>
      )}
      <WifiButton scrollProps={scrollProps} id="wifi-connect" order={6} disabled={!ssid || !status?.managed || pending}
        onPress={connect}>{pending ? 'Configurando…' : 'Conectar'}</WifiButton>
      {!!message && <Text style={styles.body} accessibilityLiveRegion="polite">{message}</Text>}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { flexGrow: 1, backgroundColor: '#121212', padding: 16, gap: 12 },
  status: { color: '#ffffff', fontSize: 19, fontWeight: '700' },
  body: { color: '#e2e2e2', fontSize: 15 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  input: { minHeight: 46, backgroundColor: '#292929', color: '#ffffff', borderRadius: 8, paddingHorizontal: 12 },
  button: { minHeight: 46, justifyContent: 'center', backgroundColor: '#283b32', borderRadius: 8, paddingHorizontal: 12 },
  selected: { backgroundColor: '#1e6240' },
  disabled: { opacity: 0.4 },
  buttonText: { color: '#ffffff', fontWeight: '600' },
});
