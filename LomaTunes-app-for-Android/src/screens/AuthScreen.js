/**
 * AuthScreen - LomaTunes Mobile
 * 
 * Full authentication screen with Login and Register.
 * 
 * Features:
 * - Login form (email + password)
 * - Register form (name + email + password + confirmation)
 * - Field validation
 * - Discreet red error messages
 * - Switching between Login and Register
 * - Anonymous mode (skip login)
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  ActivityIndicator,
  StatusBar,
  Linking,
  Image,
} from 'react-native';

import { loginUser, registerUser } from '../services/userService';
import Focusable from '../components/Focusable';
import { translateFirebaseError } from '../utils/errors';
import { youtubeAuthStart, youtubeAuthPoll, youtubeAuthLogout, youtubeWebSessionConnect, youtubeWebSessionDisconnect } from '../native/YtDlpBridge';
import { clearPlayerQueueSession } from '../services/playerQueueSession';
import { getYouTubeHistoryChoice, setYouTubeHistoryChoice } from '../services/youtubeHistoryService';
import { notifyYouTubeAccountChanged, getYouTubeAccountStatus } from '../services/youtubeAccountService';
import { WEB_SESSION_TITLE, WEB_SESSION_TRANSPARENCY, WEB_SESSION_CONSENT_VERSION, setWebSessionConsent, clearWebSessionConsent } from '../services/youtubeWebSessionService';
import { updateActiveProfileIdentity, clearActiveProfileOAuthIdentity, updateActiveProfileWebIdentity, clearActiveProfileWebIdentity, getActiveProfileId } from '../services/profileService';

export default function AuthScreen({ navigation }) {
  // Mode: 'login' or 'register'
  const [mode, setMode] = useState('login');
  
  // Form data
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  
  // State
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [ytAccount, setYtAccount] = useState(null);
  const [ytOpen, setYtOpen] = useState(false);
  const [ytCode, setYtCode] = useState('');
  const [ytStatus, setYtStatus] = useState('');
  const [ytStatusError, setYtStatusError] = useState(false);
  const [ytHistoryChoice, setYtHistoryChoiceState] = useState(undefined);
  const [webOpen, setWebOpen] = useState(false);
  const [webBusy, setWebBusy] = useState(false);
  const [webStatus, setWebStatus] = useState('');
  const [webStatusError, setWebStatusError] = useState(false);
  const ytPollRef = useRef(null);
  const ytPollingRef = useRef(false);
  useEffect(() => {
    // Fresh name/avatar on open, announced so Profile/tab update too.
    getYouTubeAccountStatus(true).then((status) => {
      setYtAccount(status);
      if (status?.signedIn) notifyYouTubeAccountChanged(status);
    }).catch(() => {});
  }, []);
  useEffect(() => { getYouTubeHistoryChoice().then(setYtHistoryChoiceState).catch(() => {}); }, []);
  const chooseYouTubeHistory = async (enabled) => {
    setYtHistoryChoiceState(await setYouTubeHistoryChoice(enabled));
    setYtStatusError(false);
    setYtStatus(enabled
      ? 'Histórico do YouTube: salvando o progresso real das músicas ouvidas.'
      : 'Histórico do YouTube: não salvando.');
  };
  useEffect(() => () => { if (ytPollRef.current) clearTimeout(ytPollRef.current); ytPollingRef.current = false; }, []);
  const finishYouTubeLogin = async (result) => {
    // Fill name/avatar from a fresh status read, but a completed login
    // stays completed even if that read comes back empty.
    let account = result;
    if (!result?.oauth?.accountName && !result?.oauth?.avatarUrl) {
      const status = await getYouTubeAccountStatus(true).catch(() => null);
      if (status) account = {...status, signedIn: true};
    }
    setYtAccount(account); setYtOpen(false); setYtCode('');
    setYtStatusError(false);
    setYtStatus('YouTube conectado. Recomendações da sua conta ativas.');
    notifyYouTubeAccountChanged(account);
    // The connected Google identity becomes this local profile's
    // photo/name on the "Quem está ouvindo?" picker. Authoritative:
    // if this account reports no name/photo, a previous account's
    // snapshot is dropped instead of being presented as this one's.
    updateActiveProfileIdentity({
      name: account?.oauth?.accountName,
      avatarUrl: account?.oauth?.avatarUrl,
    }, { authoritative: true, profileId: getActiveProfileId() }).catch(() => {});
    // Inline prompt below (not Alert.alert: its buttons are unreliable
    // on React Native Windows, so the choice never saved and history
    // never sent). Shown while no choice exists.
    setYtHistoryChoiceState(await getYouTubeHistoryChoice());
  };
  const startYouTube = async () => {
    if (ytPollingRef.current) return;
    setYtStatus(''); setYtStatusError(false);
    const start = await youtubeAuthStart().catch(() => null);
    if (!start?.success) {
      setYtStatusError(true);
      setYtStatus(start?.error || 'Não foi possível iniciar o login do Google.');
      return;
    }
    ytPollingRef.current = true;
    setYtCode(start.userCode || '');
    Linking.openURL(start.verificationUrl || 'https://www.google.com/device').catch(() => {});
    const deadline = Date.now() + Math.max(60, start.expiresIn || 1800) * 1000;
    const poll = async () => {
      if (!ytPollingRef.current) return;
      const result = await youtubeAuthPoll().catch(() => null);
      if (result?.signedIn) { ytPollingRef.current = false; finishYouTubeLogin(result); return; }
      const terminal = result && !result.pending &&
        ['OAUTH_DENIED', 'OAUTH_EXPIRED', 'OAUTH_NO_FLOW', 'OAUTH_NOT_CONFIGURED'].includes(result.code);
      if (!terminal && Date.now() < deadline) {
        // Pending, or a transient bridge/network failure: keep asking
        // until the code expires. Stopping at the first hiccup left an
        // already-approved device reported as "não concluído".
        const wait = Math.max(3, result?.interval || start.interval || 5) * 1000;
        ytPollRef.current = setTimeout(poll, wait);
        return;
      }
      ytPollingRef.current = false;
      // Last word is the stored session itself: if the account connected
      // (approved while a poll was failing), show connected, not failure.
      const status = await getYouTubeAccountStatus(true).catch(() => null);
      if (status?.oauth?.signedIn) { finishYouTubeLogin(status); return; }
      setYtCode('');
      setYtStatusError(true);
      setYtStatus(result?.error || 'Login do YouTube não concluído.');
    };
    ytPollRef.current = setTimeout(poll, Math.max(3, start.interval || 5) * 1000);
  };
  const logoutYouTube = async () => {
    const result = await youtubeAuthLogout().catch(() => null);
    if (result && result.success === false) {
      setYtStatusError(true);
      setYtStatus(result.error || 'Não foi possível desconectar. Tente de novo.');
      return;
    }
    // OAuth only: a connected web session stays connected.
    setYtAccount(result || {signedIn: false});
    setYtOpen(false); setYtCode('');
    setYtStatusError(false);
    setYtStatus('Conta oficial do YouTube desconectada. A sessão web, se existir, continua como está.');
    clearActiveProfileOAuthIdentity().catch(() => {});
    notifyYouTubeAccountChanged(result || {signedIn: false});
  };
  const connectWebSession = async () => {
    if (webBusy) return;
    setWebBusy(true); setWebStatus(''); setWebStatusError(false);
    try {
      // Consent is recorded only from this explicit confirmation,
      // after the transparency text above was shown.
      await setWebSessionConsent();
      const result = await youtubeWebSessionConnect(
        getActiveProfileId(), WEB_SESSION_CONSENT_VERSION);
      if (!result?.success || !result?.web?.signedIn) {
        setWebStatusError(true);
        setWebStatus(result?.error ||
          'Não foi possível conectar a sessão web. O Google pode bloquear o login dentro do aplicativo em algumas contas; o resto do LomaTunes continua funcionando.');
        const status = await getYouTubeAccountStatus(true).catch(() => null);
        if (status) setYtAccount(status);
        return;
      }
      // The saved queue was built without this account; drop it so
      // returning to the Player rebuilds from the account radio
      // instead of restoring pre-login recommendations.
      clearPlayerQueueSession(getActiveProfileId());
      setYtAccount(result);
      setWebOpen(false);
      setWebStatus(`Sessão web conectada${result.web.accountName ? ` como ${result.web.accountName}` : ''}. Tela inicial, fila e busca de músicas do seu YouTube Music ativas.`);
      updateActiveProfileWebIdentity({
        name: result.web.accountName, avatarUrl: result.web.avatarUrl,
      }, { profileId: getActiveProfileId() }).catch(() => {});
      notifyYouTubeAccountChanged(result);
    } catch (_) {
      setWebStatusError(true);
      setWebStatus('Não foi possível abrir o login web. O resto do aplicativo continua funcionando.');
    } finally {
      setWebBusy(false);
    }
  };
  const disconnectWebSession = async () => {
    if (webBusy) return;
    setWebBusy(true); setWebStatus(''); setWebStatusError(false);
    try {
      const result = await youtubeWebSessionDisconnect();
      await clearWebSessionConsent();
      await clearActiveProfileWebIdentity().catch(() => {});
      clearPlayerQueueSession(getActiveProfileId());
      setYtAccount(result);
      setWebOpen(false);
      setWebStatus('Sessão web apagada deste aparelho. Isso não revoga a sessão no Google.');
      notifyYouTubeAccountChanged(result);
    } catch (_) {
      setWebStatusError(true);
      setWebStatus('Não foi possível apagar a sessão web. Tente de novo.');
    } finally {
      setWebBusy(false);
    }
  };
  const nameInputRef = useRef(null);
  const emailInputRef = useRef(null);
  const passwordInputRef = useRef(null);
  const confirmPasswordInputRef = useRef(null);
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);
  
  // Clear form
  const clearForm = () => {
    setName('');
    setEmail('');
    setPassword('');
    setConfirmPassword('');
    setError('');
  };
  
  // Switch mode
  const toggleMode = () => {
    clearForm();
    setMode(mode === 'login' ? 'register' : 'login');
  };
  
  // Validate email
  const isValidEmail = (email) => {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
  };
  
  // Validate login form
  const validateLoginForm = () => {
    if (!email.trim()) {
      setError('Digite seu email');
      return false;
    }
    if (!isValidEmail(email)) {
      setError('Email inválido');
      return false;
    }
    if (!password) {
      setError('Digite sua senha');
      return false;
    }
    if (password.length < 6) {
      setError('A senha deve ter pelo menos 6 caracteres');
      return false;
    }
    return true;
  };
  
  // Validate register form
  const validateRegisterForm = () => {
    if (!name.trim()) {
      setError('Digite seu nome');
      return false;
    }
    if (!email.trim()) {
      setError('Digite seu email');
      return false;
    }
    if (!isValidEmail(email)) {
      setError('Email inválido');
      return false;
    }
    if (!password) {
      setError('Digite uma senha');
      return false;
    }
    if (password.length < 6) {
      setError('A senha deve ter pelo menos 6 caracteres');
      return false;
    }
    if (password !== confirmPassword) {
      setError('As senhas não coincidem');
      return false;
    }
    return true;
  };
  
  // Log in
  const handleLogin = async () => {
    setError('');
    
    if (!validateLoginForm()) return;
    
    setLoading(true);
    try {
      const result = await loginUser(email.trim(), password);
      
      if (!result.success) {
        // Translate common Firebase errors into friendly messages
        const errorMessage = translateFirebaseError(result.error);
        setError(errorMessage);
      } else {
        // Login done: go back to the previous screen (Profile).
        navigation.goBack();
      }
    } catch (err) {
      setError('Erro ao fazer login. Tente novamente.');
    } finally {
      setLoading(false);
    }
  };
  
  // Register new user
  const handleRegister = async () => {
    setError('');
    
    if (!validateRegisterForm()) return;
    
    setLoading(true);
    try {
      const result = await registerUser(email.trim(), password, name.trim());
      
      if (!result.success) {
        // Translate common Firebase errors
        const errorMessage = translateFirebaseError(result.error);
        setError(errorMessage);
      } else {
        // Sign-up done: go back to the previous screen (Profile).
        navigation.goBack();
      }
    } catch (err) {
      setError('Erro ao criar conta. Tente novamente.');
    } finally {
      setLoading(false);
    }
  };
  
  // Skip login (anonymous mode)
  const handleSkip = () => {
    // The app already starts in guest mode; the login screen is just a route.
    // Continuing as a guest only goes back to the previous screen.
    navigation.goBack();
  };
  

  
  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <StatusBar barStyle="light-content" backgroundColor="#121212" />
      
      <ScrollView
        ref={pageScrollRef}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
        onScroll={(event) => { pageOffsetRef.current = event.nativeEvent.contentOffset.y; }}
        scrollEventThrottle={16}
        nestedScrollEnabled
        scrollEnabled
        showsVerticalScrollIndicator
        persistentScrollbar
      >
        {/* Logo and Title */}
        <View style={styles.header}>
          <View style={styles.logo}>
            <Text style={styles.logoText}>♪</Text>
          </View>
          <Text style={styles.appName}>LomaTunes</Text>
          <Text style={styles.tagline}>Descubra sua música.</Text>
        </View>
        
        {/* Error Message */}
        {error ? (
          <View style={styles.errorContainer}>
            <Text style={styles.errorText}>{error}</Text>
          </View>
        ) : null}
        
        {/* Form */}
        <View style={styles.form}>
          {/* Name Field (register only) */}
          {mode === 'register' && (
            <View style={styles.inputGroup}>
              <Text style={styles.label}>Nome</Text>
              <Focusable id="auth-name" group="auth" order={0} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => nameInputRef.current?.focus()}>
                <TextInput
                  ref={nameInputRef}
                  style={styles.input}
                  placeholder="Seu nome"
                placeholderTextColor="#727272"
                value={name}
                onChangeText={setName}
                autoCapitalize="words"
                  autoCorrect={false}
                />
              </Focusable>
            </View>
          )}
          
          {/* Email Field */}
          <View style={styles.inputGroup}>
            <Text style={styles.label}>Email</Text>
            <Focusable id="auth-email" group="auth" order={mode === 'register' ? 1 : 0} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => emailInputRef.current?.focus()}>
              <TextInput
                ref={emailInputRef}
                style={styles.input}
                placeholder="seu@email.com"
              placeholderTextColor="#727272"
              value={email}
              onChangeText={setEmail}
              keyboardType="email-address"
              autoCapitalize="none"
                autoCorrect={false}
              />
            </Focusable>
          </View>
          
          {/* Password Field */}
          <View style={styles.inputGroup}>
            <Text style={styles.label}>Senha</Text>
            <Focusable id="auth-password" group="auth" order={mode === 'register' ? 2 : 1} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => passwordInputRef.current?.focus()}>
              <TextInput
                ref={passwordInputRef}
                style={styles.input}
                placeholder="Mínimo 6 caracteres"
              placeholderTextColor="#727272"
              value={password}
              onChangeText={setPassword}
                secureTextEntry
              />
            </Focusable>
          </View>
          
          {/* Confirm Password Field (register only) */}
          {mode === 'register' && (
            <View style={styles.inputGroup}>
              <Text style={styles.label}>Confirmar Senha</Text>
              <Focusable id="auth-confirm-password" group="auth" order={3} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => confirmPasswordInputRef.current?.focus()}>
              <TextInput
                ref={confirmPasswordInputRef}
                style={styles.input}
                placeholder="Digite a senha novamente"
                placeholderTextColor="#727272"
                value={confirmPassword}
                onChangeText={setConfirmPassword}
                  secureTextEntry
                />
              </Focusable>
            </View>
          )}
          
          {/* Main Button */}
          <Focusable
            id="auth-submit"
            group="auth"
            order={mode === 'register' ? 4 : 2}
            focusable={!loading}
            scrollRef={pageScrollRef}
            scrollOffsetRef={pageOffsetRef}
            onPress={mode === 'login' ? handleLogin : handleRegister}
          >
            <TouchableOpacity
              focusable={false}
              style={[styles.primaryButton, loading && styles.primaryButtonDisabled]}
            onPress={mode === 'login' ? handleLogin : handleRegister}
            disabled={loading}
              activeOpacity={0.8}
            >
              {loading ? (
              <ActivityIndicator size="small" color="#fff" />
            ) : (
              <Text style={styles.primaryButtonText}>
                {mode === 'login' ? 'Entrar' : 'Criar Conta'}
              </Text>
              )}
            </TouchableOpacity>
          </Focusable>
          
          {/* Switch-mode link */}
          <Focusable id="auth-toggle-mode" group="auth" order={mode === 'register' ? 5 : 3} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={toggleMode}>
            <TouchableOpacity focusable={false} onPress={toggleMode} style={styles.toggleLink}>
            <Text style={styles.toggleText}>
              {mode === 'login' 
                ? 'Não tem conta? Criar conta' 
                : 'Já tem conta? Fazer login'}
            </Text>
            </TouchableOpacity>
          </Focusable>
          
          {/* Official YouTube account option, inside this login screen */}
          <View style={styles.divider}><View style={styles.dividerLine} /><Text style={styles.dividerText}>conta oficial</Text><View style={styles.dividerLine} /></View>
          <Focusable id="auth-youtube-official" group="auth" order={10} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
            onPress={() => (ytAccount?.oauth?.signedIn ? logoutYouTube() : setYtOpen(!ytOpen))}>
            <TouchableOpacity focusable={false} style={styles.skipButton} activeOpacity={0.8}
              onPress={() => (ytAccount?.oauth?.signedIn ? logoutYouTube() : setYtOpen(!ytOpen))}>
              <Text style={styles.skipButtonText}>{ytAccount?.oauth?.signedIn ? `YouTube: ${ytAccount.oauth.accountName || 'conectado'} — desconectar` : 'Entrar com conta oficial do YouTube'}</Text>
            </TouchableOpacity>
          </Focusable>
          {ytOpen && !ytAccount?.oauth?.signedIn && (
            <View style={{width: '100%', marginTop: 12}}>
              <Text style={{color: '#b3b3b3', marginBottom: 8}}>Como nos aplicativos do Google para TV: toque no botão, aprove o código na página oficial do Google (senha e verificação em duas etapas ficam lá) e volte — o LomaTunes conecta sozinho.</Text>
              {!ytCode ? (
                <TouchableOpacity focusable={false} style={styles.primaryButton} activeOpacity={0.8} onPress={startYouTube}>
                  <Text style={styles.primaryButtonText}>Entrar com o Google</Text>
                </TouchableOpacity>
              ) : (
                <View>
                  <Text style={{color: '#fff', fontSize: 28, fontWeight: 'bold', textAlign: 'center', letterSpacing: 3, marginVertical: 8}}>{ytCode}</Text>
                  <Text style={{color: '#b3b3b3', textAlign: 'center'}}>Digite este código em google.com/device e aprove. Aguardando…</Text>
                  <TouchableOpacity focusable={false} style={[styles.skipButton, {marginTop: 10}]} activeOpacity={0.8}
                    onPress={() => Linking.openURL('https://www.google.com/device').catch(() => {})}>
                    <Text style={styles.skipButtonText}>Abrir google.com/device</Text>
                  </TouchableOpacity>
                </View>
              )}
            </View>
          )}
          {!!ytStatus && <Text style={{color: ytStatusError ? '#ff6b6b' : '#1db954', marginTop: 8}}>{ytStatus}</Text>}
          {ytAccount?.oauth?.signedIn && (
            <View style={{width: '100%', marginTop: 12}}>
              <Text style={{color: '#fff', fontWeight: '700', marginBottom: 6}}>
                {ytHistoryChoice == null
                  ? 'Salvar no histórico do YouTube?'
                  : ytHistoryChoice === 'yes'
                    ? 'Histórico do YouTube: salvando o progresso real'
                    : 'Histórico do YouTube: não salvando'}
              </Text>
              <Text style={{color: '#b3b3b3', marginBottom: 8}}>
                As músicas ouvidas aqui entram no histórico da sua conta do YouTube com o progresso real assistido. Isso também melhora suas recomendações.
              </Text>
              {ytHistoryChoice == null ? (
                <>
                  <TouchableOpacity focusable={false} style={styles.primaryButton} activeOpacity={0.8}
                    onPress={() => chooseYouTubeHistory(true)}>
                    <Text style={styles.primaryButtonText}>Sim, salvar no histórico</Text>
                  </TouchableOpacity>
                  <TouchableOpacity focusable={false} style={[styles.skipButton, {marginTop: 10}]} activeOpacity={0.8}
                    onPress={() => chooseYouTubeHistory(false)}>
                    <Text style={styles.skipButtonText}>Não salvar</Text>
                  </TouchableOpacity>
                </>
              ) : (
                /* After choosing, one toggle button only: Sim becomes
                   Desativar (no separate Não button). */
                <TouchableOpacity focusable={false} style={styles.primaryButton} activeOpacity={0.8}
                  onPress={() => chooseYouTubeHistory(ytHistoryChoice !== 'yes')}>
                  <Text style={styles.primaryButtonText}>
                    {ytHistoryChoice === 'yes' ? 'Desativar salvamento no histórico' : 'Salvar no histórico'}
                  </Text>
                </TouchableOpacity>
              )}
            </View>
          )}

          {/* Optional web session: separate from the official code
              login above, off by default, transparency first. */}
          <View style={styles.divider}><View style={styles.dividerLine} /><Text style={styles.dividerText}>opcional</Text><View style={styles.dividerLine} /></View>
          {ytAccount?.web?.signedIn ? (
            <View style={{width: '100%'}}>
              <View style={{flexDirection: 'row', alignItems: 'center', marginBottom: 10}}>
                {!!ytAccount.web.avatarUrl && (
                  <Image source={{uri: ytAccount.web.avatarUrl}}
                    style={{width: 40, height: 40, borderRadius: 20, marginRight: 10}} />
                )}
                <Text style={{color: '#fff', fontWeight: '700', flex: 1}}>
                  {`${WEB_SESSION_TITLE}: conectado${ytAccount.web.accountName ? ` como ${ytAccount.web.accountName}` : ''}`}
                </Text>
              </View>
              <Text style={{color: '#b3b3b3', marginBottom: 10}}>
                Todos os dados da sessão ficam no próprio dispositivo e não vão para nenhum outro lugar. Ela é usada na tela inicial, na fila de próximas músicas, na busca de músicas do seu YouTube Music e, só quando o YouTube bloqueia a reprodução sem conta, como reserva para tocar a música ou o videoclipe — nunca para salvar histórico.
              </Text>
              <Focusable id="auth-web-disconnect" group="auth" order={20} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={disconnectWebSession}>
                <TouchableOpacity focusable={false} style={styles.skipButton} activeOpacity={0.8}
                  onPress={disconnectWebSession} disabled={webBusy}>
                  <Text style={styles.skipButtonText}>{webBusy ? 'Apagando…' : 'Desconectar e apagar sessão web deste aparelho'}</Text>
                </TouchableOpacity>
              </Focusable>
            </View>
          ) : (
            <View style={{width: '100%'}}>
              {ytAccount?.web?.state === 'expired' && (
                <Text style={{color: '#ffb86b', marginBottom: 10}}>
                  A sessão web expirou. Entre de novo para voltar a ter a tela inicial, a fila e a busca de músicas da sua conta; sem ela, o LomaTunes usa seu perfil local e a busca sem conta.
                </Text>
              )}
              <Focusable id="auth-web-open" group="auth" order={20} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => setWebOpen(!webOpen)}>
                <TouchableOpacity focusable={false} style={styles.skipButton} activeOpacity={0.8}
                  onPress={() => setWebOpen(!webOpen)}>
                  <Text style={styles.skipButtonText}>{WEB_SESSION_TITLE}</Text>
                </TouchableOpacity>
              </Focusable>
              {webOpen && (
                <View style={{width: '100%', marginTop: 12}}>
                  <Text style={{color: '#fff', fontWeight: '700', fontSize: 16, marginBottom: 8}}>
                    Antes de abrir: transparência total
                  </Text>
                  {WEB_SESSION_TRANSPARENCY.map((line) => (
                    <Text key={line} style={{color: '#e8e8e8', marginBottom: 8, lineHeight: 20}}>
                      {`• ${line}`}
                    </Text>
                  ))}
                  <Focusable id="auth-web-confirm" group="auth" order={21} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={connectWebSession}>
                    <TouchableOpacity focusable={false} style={styles.primaryButton} activeOpacity={0.8}
                      onPress={connectWebSession} disabled={webBusy}>
                      <Text style={styles.primaryButtonText}>
                        {webBusy ? 'Aguardando login na página do Google…' : 'Entendi — abrir página oficial do Google'}
                      </Text>
                    </TouchableOpacity>
                  </Focusable>
                  <Focusable id="auth-web-cancel" group="auth" order={22} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => setWebOpen(false)}>
                    <TouchableOpacity focusable={false} style={[styles.skipButton, {marginTop: 10}]} activeOpacity={0.8}
                      onPress={() => setWebOpen(false)} disabled={webBusy}>
                      <Text style={styles.skipButtonText}>Agora não</Text>
                    </TouchableOpacity>
                  </Focusable>
                </View>
              )}
            </View>
          )}
          {!!webStatus && (
            <Text style={{color: webStatusError ? '#ff6b6b' : '#1db954', marginTop: 8}}>{webStatus}</Text>
          )}

          {/* Divider */}
          <View style={styles.divider}>
            <View style={styles.dividerLine} />
            <Text style={styles.dividerText}>ou</Text>
            <View style={styles.dividerLine} />
          </View>
          
          {/* Skip Button */}
          <Focusable id="auth-guest" group="auth" order={30} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={handleSkip}>
            <TouchableOpacity
              focusable={false}
              style={styles.skipButton}
              onPress={handleSkip}
              activeOpacity={0.8}
            >
              <Text style={styles.skipButtonText}>Continuar como visitante</Text>
            </TouchableOpacity>
          </Focusable>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 30,
    paddingVertical: 32,
  },
  header: {
    alignItems: 'center',
    marginBottom: 40,
  },
  logo: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: '#1DB954',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 16,
  },
  logoText: {
    fontSize: 40,
    color: '#fff',
  },
  appName: {
    fontSize: 32,
    fontWeight: 'bold',
    color: '#fff',
    marginBottom: 8,
  },
  tagline: {
    fontSize: 16,
    color: '#b3b3b3',
  },
  errorContainer: {
    backgroundColor: 'rgba(255, 107, 107, 0.15)',
    borderWidth: 1,
    borderColor: 'rgba(255, 107, 107, 0.3)',
    borderRadius: 8,
    padding: 12,
    marginBottom: 20,
  },
  errorText: {
    color: '#ff6b6b',
    fontSize: 14,
    textAlign: 'center',
  },
  form: {
    width: '100%',
    maxWidth: 560,
  },
  inputGroup: {
    marginBottom: 16,
  },
  label: {
    color: '#b3b3b3',
    fontSize: 14,
    marginBottom: 8,
    fontWeight: '500',
  },
  input: {
    backgroundColor: '#282828',
    borderRadius: 10,
    padding: 16,
    color: '#fff',
    fontSize: 16,
    borderWidth: 1,
    borderColor: '#3d3d3d',
  },
  primaryButton: {
    backgroundColor: '#1DB954',
    borderRadius: 25,
    padding: 16,
    alignItems: 'center',
    marginTop: 10,
  },
  primaryButtonDisabled: {
    backgroundColor: '#1a7a3a',
  },
  primaryButtonText: {
    color: '#fff',
    fontSize: 18,
    fontWeight: '600',
  },
  toggleLink: {
    alignItems: 'center',
    marginTop: 20,
    padding: 10,
  },
  toggleText: {
    color: '#1DB954',
    fontSize: 14,
  },
  divider: {
    flexDirection: 'row',
    alignItems: 'center',
    marginVertical: 24,
  },
  dividerLine: {
    flex: 1,
    height: 1,
    backgroundColor: '#3d3d3d',
  },
  dividerText: {
    color: '#727272',
    marginHorizontal: 16,
    fontSize: 14,
  },
  skipButton: {
    borderWidth: 1,
    borderColor: '#3d3d3d',
    borderRadius: 25,
    padding: 16,
    alignItems: 'center',
  },
  skipButtonText: {
    color: '#b3b3b3',
    fontSize: 16,
  },
});
