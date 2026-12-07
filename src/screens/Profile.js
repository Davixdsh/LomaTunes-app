/**
 * Profile Screen - LomaTunes Mobile
 *
 * Tela de perfil do usuário.
 *
 * Funcionalidades:
 * - Exibir informações do usuário
 * - Login (navega para a tela de autenticação)
 * - Logout
 * - Estatísticas de uso
 * - Diagnóstico e Logs (filtros por categoria, copiar, limpar, atualizar,
 *   detalhes) — sempre no fim da página
 * - Rolagem vertical funcional + suporte a D-pad (o foco rola a página)
 *
 * Composição fina: dados em ./profile/useProfileData, cabeçalho em
 * ./profile/ProfileHeader, ações em ./profile/ProfileActions, diagnóstico
 * em ./profile/ProfileDiagnostics e estilos em ./profile/Profile.styles.
 */

import React, { useState, useRef } from 'react';
import {
  View,
  Text,
  ScrollView,
  ActivityIndicator,
} from 'react-native';

import ApprovedChoicesModal from '../components/ApprovedChoicesModal';
import LyricsPickerModal from '../components/LyricsPickerModal';
import { getCurrentTrack, getLastPlaybackTrack } from '../services/mediaService';
import ProfileHeader from './profile/ProfileHeader';
import ProfileActions, { WifiEntry } from './profile/ProfileActions';
import ProfileDiagnostics from './profile/ProfileDiagnostics';
import useProfileData from './profile/useProfileData';
import styles from './profile/Profile.styles';

export default function ProfileScreen({ navigation }) {
  const {
    user,
    stats,
    loading,
    runtimeInfo,
    firebaseStatus,
    checkingFirebase,
    probeFirebase,
    openLogin,
    handleLogout,
  } = useProfileData(navigation);
  const [approvalsVisible, setApprovalsVisible] = useState(false);
  const [lyricsSettingsVisible, setLyricsSettingsVisible] = useState(false);
  const [lyricsTrack, setLyricsTrack] = useState(null);
  const openLyricsSettings = () => {
    setLyricsTrack(getCurrentTrack() || getLastPlaybackTrack());
    setLyricsSettingsVisible(true);
  };
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);

  if (loading) {
    return (
      <View style={styles.loadingContainer}>
        <WifiEntry navigation={navigation} pageScrollRef={pageScrollRef} pageOffsetRef={pageOffsetRef} />
        <ActivityIndicator size="large" color="#1DB954" />
      </View>
    );
  }

  return (
    <View style={styles.container}>
    <ScrollView
      ref={pageScrollRef}
      style={styles.container}
      contentContainerStyle={styles.content}
      onScroll={event => { pageOffsetRef.current = event.nativeEvent.contentOffset.y; }}
      scrollEventThrottle={16}
      nestedScrollEnabled
      showsVerticalScrollIndicator
      persistentScrollbar
      keyboardShouldPersistTaps="handled"
    >
      <ProfileHeader user={user} stats={stats} />

      <ProfileActions
        user={user}
        navigation={navigation}
        firebaseStatus={firebaseStatus}
        checkingFirebase={checkingFirebase}
        probeFirebase={probeFirebase}
        openLogin={openLogin}
        handleLogout={handleLogout}
        onOpenApprovals={() => setApprovalsVisible(true)}
        onOpenLyricsSettings={openLyricsSettings}
        pageScrollRef={pageScrollRef}
        pageOffsetRef={pageOffsetRef}
      />

    {/* Informações */}
    <View style={styles.infoSection}>
      <Text style={styles.infoTitle}>Sobre o LomaTunes</Text>
      <Text style={styles.infoText}>
        Versão 1.0.65
        {runtimeInfo?.available ? (
          <>
            {'\n'}
            Processamento: LOCAL{`\n`}
            yt-dlp {runtimeInfo.ytDlpVersion || 'v?'} • Python {String(runtimeInfo.pythonVersion || '').split(' ')[0] || '?'}
          </>
        ) : (
          <>
            {'\n'}
            Processamento: NÃO DISPONÍVEL NESTE BUILD
          </>
        )}
        {'\n'}
        Seu ID: {user?.uid || 'N/A'}
      </Text>
    </View>

      <ProfileDiagnostics pageScrollRef={pageScrollRef} pageOffsetRef={pageOffsetRef} />
    </ScrollView>
    <ApprovedChoicesModal visible={approvalsVisible} onClose={() => setApprovalsVisible(false)} />
    <LyricsPickerModal visible={lyricsSettingsVisible} track={lyricsTrack} returnGroup="profile" returnFocusId="profile-lyrics-settings" onClose={() => setLyricsSettingsVisible(false)} />
    </View>
  );
}
