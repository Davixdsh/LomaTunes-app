/**
 * Profile Screen - LomaTunes Mobile
 *
 * User profile screen.
 *
 * Features:
 * - Show user information
 * - Login (navigates to the authentication screen)
 * - Logout
 * - Usage statistics
 * - "Diagnóstico e Logs" button below About, opening its own screen
 * - Working vertical scrolling + D-pad support (focus scrolls the page)
 *
 * Thin composition: data in ./profile/useProfileData, header in
 * ./profile/ProfileHeader, actions in ./profile/ProfileActions and
 * styles in ./profile/Profile.styles. Diagnostics live in ./Logs.
 */

import React, { useState, useRef, useEffect } from 'react';
import {
  View,
  Text,
  ScrollView,
  ActivityIndicator,
  TouchableOpacity,
} from 'react-native';

import ApprovedChoicesModal from '../components/ApprovedChoicesModal';
import LyricsPickerModal from '../components/LyricsPickerModal';
import { getCurrentTrack, getLastPlaybackTrack } from '../services/mediaService';
import ProfileHeader from './profile/ProfileHeader';
import ProfileActions, { WifiEntry } from './profile/ProfileActions';
import Focusable from '../components/Focusable';
import useProfileData from './profile/useProfileData';
import styles from './profile/Profile.styles';
import {
  isHotUpdateAvailable, getInstalledHotUpdateLine,
} from '../services/hotUpdateService';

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
  const [hotUpdateLine, setHotUpdateLine] = useState('');
  useEffect(() => {
    if (isHotUpdateAvailable()) {
      getInstalledHotUpdateLine().then(setHotUpdateLine).catch(() => {});
    }
  }, []);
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

    {/* Information */}
    <View style={styles.infoSection}>
      <Text style={styles.infoTitle}>Sobre o LomaTunes</Text>
      <Text style={styles.infoText}>
        Versão {runtimeInfo?.appVersion || '1.0.65'}
        {!!hotUpdateLine && <>{'\n'}{hotUpdateLine}</>}
        {runtimeInfo?.available ? (
          <>
            {'\n'}
            Processamento: LOCAL{`\n`}
            InnerTube {runtimeInfo.providerVersion || 'v?'} • Python {String(runtimeInfo.pythonVersion || '').split(' ')[0] || '?'}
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

      {/* Logs: a button below About opening its own screen, instead of
          the giant diagnostics section at the end of this page. */}
      <Focusable id="profile-logs" group="profile" order={6} scrollRef={pageScrollRef}
        scrollOffsetRef={pageOffsetRef} onPress={() => navigation.navigate('Logs')}>
        <TouchableOpacity focusable={false} style={styles.logsButton}
          onPress={() => navigation.navigate('Logs')}>
          <Text style={styles.loginButtonText}>Diagnóstico e Logs</Text>
        </TouchableOpacity>
      </Focusable>
    </ScrollView>
    <ApprovedChoicesModal visible={approvalsVisible} onClose={() => setApprovalsVisible(false)} />
    <LyricsPickerModal visible={lyricsSettingsVisible} track={lyricsTrack} returnGroup="profile" returnFocusId="profile-lyrics-settings" onClose={() => setLyricsSettingsVisible(false)} />
    </View>
  );
}
