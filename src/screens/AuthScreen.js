import React, { useRef, useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet,
  KeyboardAvoidingView, Platform, ScrollView, ActivityIndicator, StatusBar,
} from 'react-native';
import { loginUser, registerUser } from '../services/userService';
import { translateFirebaseError } from '../utils/errors';
import Focusable from '../components/Focusable';

export default function AuthScreen({ onGuest }) {
  const [mode, setMode] = useState('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const nameRef = useRef(null);
  const emailRef = useRef(null);
  const passwordRef = useRef(null);
  const confirmRef = useRef(null);

  const clearForm = () => {
    setName(''); setEmail(''); setPassword(''); setConfirmPassword(''); setError('');
  };
  const toggleMode = () => { clearForm(); setMode(previous => previous === 'login' ? 'register' : 'login'); };
  const validEmail = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

  const submit = async () => {
    setError('');
    if (mode === 'register' && !name.trim()) return setError('Digite seu nome');
    if (!email.trim()) return setError('Digite seu email');
    if (!validEmail(email.trim())) return setError('Email inválido');
    if (password.length < 6) return setError('A senha deve ter pelo menos 6 caracteres');
    if (mode === 'register' && password !== confirmPassword) return setError('As senhas não coincidem');

    setLoading(true);
    try {
      const result = mode === 'login'
        ? await loginUser(email.trim(), password)
        : await registerUser(email.trim(), password, name.trim());
      if (!result.success) setError(translateFirebaseError(result.error));
      // App.js observes Firebase's auth state and switches to Main. We do not
      // manually reset navigation here, avoiding a race with the listener.
    } catch (requestError) {
      setError(translateFirebaseError(requestError.message) || 'Erro de autenticação.');
    } finally {
      setLoading(false);
    }
  };

  const input = (ref, value, setter, props = {}) => (
    <TextInput
      ref={ref}
      style={styles.input}
      value={value}
      onChangeText={setter}
      placeholderTextColor="#727272"
      autoCorrect={false}
      {...props}
    />
  );

  return (
    <KeyboardAvoidingView style={styles.container} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
      <StatusBar barStyle="light-content" backgroundColor="#121212" />
      <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
        <View style={styles.header}>
          <View style={styles.logo}><Text style={styles.logoText}>♪</Text></View>
          <Text style={styles.appName}>LomaTunes</Text>
          <Text style={styles.tagline}>Descubra sua música.</Text>
        </View>
        {error ? <View style={styles.errorContainer}><Text style={styles.errorText}>{error}</Text></View> : null}

        <View style={styles.form}>
          {mode === 'register' ? (
            <Focusable id="auth-name" group="auth" order={0} onPress={() => nameRef.current?.focus()}>
              <View style={styles.inputGroup}><Text style={styles.label}>Nome</Text>{input(nameRef, name, setName, { placeholder: 'Seu nome', autoCapitalize: 'words' })}</View>
            </Focusable>
          ) : null}
          <Focusable id="auth-email" group="auth" order={mode === 'register' ? 1 : 0} onPress={() => emailRef.current?.focus()}>
            <View style={styles.inputGroup}><Text style={styles.label}>Email</Text>{input(emailRef, email, setEmail, { placeholder: 'seu@email.com', keyboardType: 'email-address', autoCapitalize: 'none' })}</View>
          </Focusable>
          <Focusable id="auth-password" group="auth" order={mode === 'register' ? 2 : 1} onPress={() => passwordRef.current?.focus()}>
            <View style={styles.inputGroup}><Text style={styles.label}>Senha</Text>{input(passwordRef, password, setPassword, { placeholder: 'Mínimo 6 caracteres', secureTextEntry: true })}</View>
          </Focusable>
          {mode === 'register' ? (
            <Focusable id="auth-confirm-password" group="auth" order={3} onPress={() => confirmRef.current?.focus()}>
              <View style={styles.inputGroup}><Text style={styles.label}>Confirmar senha</Text>{input(confirmRef, confirmPassword, setConfirmPassword, { placeholder: 'Digite a senha novamente', secureTextEntry: true })}</View>
            </Focusable>
          ) : null}

          <Focusable id="auth-submit" group="auth" order={mode === 'register' ? 4 : 2} onPress={submit}>
            <TouchableOpacity style={[styles.primaryButton, loading && styles.primaryButtonDisabled]} onPress={submit} disabled={loading} activeOpacity={0.8}>
              {loading ? <ActivityIndicator size="small" color="#fff" /> : <Text style={styles.primaryButtonText}>{mode === 'login' ? 'Entrar' : 'Criar conta'}</Text>}
            </TouchableOpacity>
          </Focusable>
          <Focusable id="auth-toggle" group="auth" order={mode === 'register' ? 5 : 3} onPress={toggleMode}>
            <TouchableOpacity onPress={toggleMode} style={styles.toggleLink}><Text style={styles.toggleText}>{mode === 'login' ? 'Não tem conta? Criar conta' : 'Já tem conta? Fazer login'}</Text></TouchableOpacity>
          </Focusable>
          <View style={styles.divider}><View style={styles.dividerLine} /><Text style={styles.dividerText}>ou</Text><View style={styles.dividerLine} /></View>
          <Focusable id="auth-skip" group="auth" order={mode === 'register' ? 6 : 4} onPress={onGuest}>
            <TouchableOpacity style={styles.skipButton} onPress={onGuest} activeOpacity={0.8}><Text style={styles.skipButtonText}>Continuar como visitante</Text></TouchableOpacity>
          </Focusable>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#121212' },
  scrollContent: { flexGrow: 1, justifyContent: 'center', paddingHorizontal: 30, paddingVertical: 32 },
  header: { alignItems: 'center', marginBottom: 28 },
  logo: { width: 72, height: 72, borderRadius: 36, backgroundColor: '#1DB954', justifyContent: 'center', alignItems: 'center', marginBottom: 12 },
  logoText: { fontSize: 36, color: '#fff' },
  appName: { fontSize: 30, fontWeight: 'bold', color: '#fff', marginBottom: 6 },
  tagline: { fontSize: 16, color: '#b3b3b3' },
  errorContainer: { backgroundColor: 'rgba(255,107,107,.15)', borderWidth: 1, borderColor: 'rgba(255,107,107,.3)', borderRadius: 8, padding: 12, marginBottom: 16 },
  errorText: { color: '#ff6b6b', fontSize: 14, textAlign: 'center' },
  form: { width: '100%' },
  inputGroup: { marginBottom: 14 },
  label: { color: '#b3b3b3', fontSize: 14, marginBottom: 7, fontWeight: '500' },
  input: { backgroundColor: '#282828', borderRadius: 10, padding: 16, color: '#fff', fontSize: 16, borderWidth: 1, borderColor: '#3d3d3d', minHeight: 54 },
  primaryButton: { backgroundColor: '#1DB954', borderRadius: 27, padding: 16, minHeight: 54, alignItems: 'center', justifyContent: 'center', marginTop: 8 },
  primaryButtonDisabled: { backgroundColor: '#1a7a3a' },
  primaryButtonText: { color: '#fff', fontSize: 18, fontWeight: '600' },
  toggleLink: { alignItems: 'center', marginTop: 16, padding: 10, minHeight: 44, justifyContent: 'center' },
  toggleText: { color: '#1DB954', fontSize: 14 },
  divider: { flexDirection: 'row', alignItems: 'center', marginVertical: 18 },
  dividerLine: { flex: 1, height: 1, backgroundColor: '#3d3d3d' },
  dividerText: { color: '#727272', marginHorizontal: 16, fontSize: 14 },
  skipButton: { borderWidth: 1, borderColor: '#3d3d3d', borderRadius: 27, padding: 16, minHeight: 54, alignItems: 'center', justifyContent: 'center' },
  skipButtonText: { color: '#b3b3b3', fontSize: 16 },
});
