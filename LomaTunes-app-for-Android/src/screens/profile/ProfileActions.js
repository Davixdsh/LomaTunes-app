import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  NativeModules,
  TouchableOpacity,
} from 'react-native';

import Focusable from '../../components/Focusable';
import styles from './Profile.styles';
import {
  getRecommendationSource, setRecommendationSource,
} from '../../services/recommendationSourceService';

/**
 * Internet / Wi-Fi shortcut (kiosk mode). Also used by the Profile loading
 * state, which is why it is a named export.
 */
export function WifiEntry({ navigation, pageScrollRef, pageOffsetRef }) {
  if (!NativeModules.LomaKioskWifi) return null;
  return (
    <Focusable id="profile-kiosk-wifi" group="profile" order={0.5} scrollRef={pageScrollRef}
      scrollOffsetRef={pageOffsetRef} onPress={() => navigation.navigate('KioskWifi')}>
      <TouchableOpacity focusable={false} style={styles.loginButton} onPress={() => navigation.navigate('KioskWifi')}>
        <Text style={styles.loginButtonText}>Internet / Wi-Fi</Text>
      </TouchableOpacity>
    </Focusable>
  );
}

/**
 * Profile action buttons: login/logout, approved lyrics, configure
 * lyrics, LomaTunesBox, test Firebase and Wi-Fi.
 */
export default function ProfileActions({
  user,
  navigation,
  firebaseStatus,
  checkingFirebase,
  probeFirebase,
  openLogin,
  handleLogout,
  onOpenApprovals,
  onOpenLyricsSettings,
  pageScrollRef,
  pageOffsetRef,
}) {
  const [recommendationSource, setSourceState] = useState('youtube-music');
  useEffect(() => {
    let alive = true;
    getRecommendationSource().then((value) => {
      if (alive) setSourceState(value);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const toggleRecommendationSource = async () => {
    const next = recommendationSource === 'youtube'
      ? 'youtube-music' : 'youtube';
    setSourceState(await setRecommendationSource(next));
  };
  return (
    <>
      {/* Action Buttons */}
      <View style={styles.actions}>
        {user?.isAnonymous ? (
          <Focusable id="profile-login" group="profile" order={0} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={openLogin}>
            <TouchableOpacity focusable={false} style={styles.loginButton} onPress={openLogin}>
              <Text style={styles.loginButtonText}>Fazer Login</Text>
            </TouchableOpacity>
          </Focusable>
        ) : (
          <Focusable id="profile-logout" group="profile" order={0} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={handleLogout}>
            <TouchableOpacity focusable={false} style={styles.logoutButton} onPress={handleLogout}>
              <Text style={styles.logoutButtonText}>Sair da Conta</Text>
            </TouchableOpacity>
          </Focusable>
        )}
      </View>

      {/* Local profiles: add right below login; switching lives on the
          same picker screen. A new profile starts empty/signed out. */}
      <Focusable id="profile-add-profile" group="profile" order={0.2} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => navigation.navigate('ProfilePicker')}>
        <TouchableOpacity focusable={false} style={styles.loginButton} onPress={() => navigation.navigate('ProfilePicker')}>
          <Text style={styles.loginButtonText}>Adicionar perfil</Text>
        </TouchableOpacity>
      </Focusable>
      <Focusable id="profile-switch-profile" group="profile" order={0.3} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => navigation.navigate('ProfilePicker')}>
        <TouchableOpacity focusable={false} style={styles.loginButton} onPress={() => navigation.navigate('ProfilePicker')}>
          <Text style={styles.loginButtonText}>Trocar de perfil</Text>
        </TouchableOpacity>
      </Focusable>

      <WifiEntry navigation={navigation} pageScrollRef={pageScrollRef} pageOffsetRef={pageOffsetRef} />

      <Focusable id="profile-approvals" group="profile" order={1} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={onOpenApprovals}>
        <TouchableOpacity focusable={false} style={styles.loginButton} onPress={onOpenApprovals}><Text style={styles.loginButtonText}>Gerenciar letras e versões aprovadas</Text></TouchableOpacity>
      </Focusable>

      <Focusable id="profile-lyrics-settings" group="profile" order={2} style={{ width: '100%', marginVertical: 16 }} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={onOpenLyricsSettings}>
        <TouchableOpacity focusable={false} style={styles.loginButton} onPress={onOpenLyricsSettings}><Text style={styles.loginButtonText}>Configurar letras</Text></TouchableOpacity>
      </Focusable>

      {NativeModules.LomaTunesBox && (
        <Focusable id="profile-box-companion" group="profile" order={3} scrollRef={pageScrollRef}
          scrollOffsetRef={pageOffsetRef} onPress={() => navigation.navigate('BoxCompanion')}>
          <TouchableOpacity focusable={false} style={styles.loginButton} onPress={() => navigation.navigate('BoxCompanion')}>
            <Text style={styles.loginButtonText}>Configurar LomaTunesBox</Text>
          </TouchableOpacity>
        </Focusable>
      )}

      <Focusable id="profile-recommendation-source" group="profile" order={3.5} scrollRef={pageScrollRef}
        scrollOffsetRef={pageOffsetRef} onPress={toggleRecommendationSource}>
        <TouchableOpacity focusable={false} style={styles.loginButton} onPress={toggleRecommendationSource}>
          <Text style={styles.loginButtonText}>{recommendationSource === 'youtube'
            ? 'Recomendações: YouTube' : 'Recomendações: YouTube Music'}</Text>
        </TouchableOpacity>
      </Focusable>

      <Focusable id="profile-firebase-check" group="profile" order={4} scrollRef={pageScrollRef}
        scrollOffsetRef={pageOffsetRef} onPress={probeFirebase}>
        <TouchableOpacity focusable={false} style={styles.loginButton} onPress={probeFirebase} disabled={checkingFirebase}>
          <Text style={styles.loginButtonText}>Testar Firebase</Text>
        </TouchableOpacity>
      </Focusable>
      {!!firebaseStatus && <Text accessibilityLiveRegion="polite" style={styles.infoText}>{firebaseStatus}</Text>}
      <Focusable id="profile-data-management" group="profile" order={5} scrollRef={pageScrollRef}
        scrollOffsetRef={pageOffsetRef} onPress={() => navigation.navigate('DataManagement')}>
        <TouchableOpacity focusable={false} style={styles.loginButton}
          onPress={() => navigation.navigate('DataManagement')}>
          <Text style={styles.loginButtonText}>Gerenciamento de dados e cache</Text>
        </TouchableOpacity>
      </Focusable>
    </>
  );
}
