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
import {
  getPlayerSettings, setTransitionLeadMs, setAudioEngineEnabled,
  TRANSITION_LEAD_STEP_MS,
} from '../../services/playerSettingsService';
import { isAudioEngineToggleVisible } from '../../services/audioEngineService';
import {
  isHotUpdateAvailable, checkAndApplyHotUpdate,
  rollbackHotUpdate, restartForHotUpdate, getInstalledHotUpdateLine,
} from '../../services/hotUpdateService';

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
  const [transitionLeadMs, setLeadState] = useState(3000);
  const [audioEngineEnabled, setAudioEngineState] = useState(false);
  useEffect(() => {
    let alive = true;
    getPlayerSettings().then((settings) => {
      if (alive) {
        setLeadState(settings.transitionLeadMs);
        setAudioEngineState(settings.audioEngineEnabled === true);
      }
    }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const toggleAudioEngine = async () => {
    const settings = await setAudioEngineEnabled(!audioEngineEnabled);
    setAudioEngineState(settings.audioEngineEnabled === true);
  };
  const changeTransitionLead = async (delta) => {
    const settings = await setTransitionLeadMs(transitionLeadMs + delta);
    setLeadState(settings.transitionLeadMs);
  };
  const [hotUpdateStatus, setHotUpdateStatus] = useState('');
  const [hotUpdateBusy, setHotUpdateBusy] = useState(false);
  const [hotUpdateRestart, setHotUpdateRestart] = useState(false);
  const [hotUpdateInstalled, setHotUpdateInstalled] = useState('');
  const refreshHotUpdateInstalled = () => {
    getInstalledHotUpdateLine().then(setHotUpdateInstalled).catch(() => {});
  };
  useEffect(() => {
    if (isHotUpdateAvailable()) refreshHotUpdateInstalled();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const runHotUpdate = async (action) => {
    if (hotUpdateBusy) return;
    setHotUpdateBusy(true);
    try {
      const result = await action(setHotUpdateStatus);
      if (result?.kind === 'applied' || result?.kind === 'rolled-back') {
        setHotUpdateRestart(true);
      }
    } catch (e) {
      setHotUpdateStatus('Falhou: ' + String(e?.message ?? e));
    } finally {
      setHotUpdateBusy(false);
      refreshHotUpdateInstalled();
    }
  };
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

      {/* Player settings: LomaMix lead transition (Davi 2026-12-24).
          Current cover/backdrop fade revealing the next track,
          starting this long before the track ends. 0 = off. */}
      <Text style={styles.infoText}>Player</Text>
      <Text style={styles.infoText}>{transitionLeadMs > 0
        ? `Transição LomaMix: começa ${(transitionLeadMs / 1000).toFixed(1).replace('.', ',')} s antes do fim`
        : 'Transição LomaMix: desligada'}</Text>
      <Focusable id="profile-transition-lead-minus" group="profile" order={3.6} scrollRef={pageScrollRef}
        scrollOffsetRef={pageOffsetRef} onPress={() => changeTransitionLead(-TRANSITION_LEAD_STEP_MS)}>
        <TouchableOpacity focusable={false} style={styles.loginButton}
          onPress={() => changeTransitionLead(-TRANSITION_LEAD_STEP_MS)}>
          <Text style={styles.loginButtonText}>Transição: −0,5 s</Text>
        </TouchableOpacity>
      </Focusable>
      <Focusable id="profile-transition-lead-plus" group="profile" order={3.7} scrollRef={pageScrollRef}
        scrollOffsetRef={pageOffsetRef} onPress={() => changeTransitionLead(TRANSITION_LEAD_STEP_MS)}>
        <TouchableOpacity focusable={false} style={styles.loginButton}
          onPress={() => changeTransitionLead(TRANSITION_LEAD_STEP_MS)}>
          <Text style={styles.loginButtonText}>Transição: +0,5 s</Text>
        </TouchableOpacity>
      </Focusable>

      {/* LomaAudioEngine (Testing opt-in, default off): visible
          only in Testing builds; failure falls back to the
          default player automatically. */}
      {isAudioEngineToggleVisible() && (
        <Focusable id="profile-audio-engine" group="profile" order={3.75} scrollRef={pageScrollRef}
          scrollOffsetRef={pageOffsetRef} onPress={toggleAudioEngine}>
          <TouchableOpacity focusable={false} style={styles.loginButton}
            onPress={toggleAudioEngine}>
            <Text style={styles.loginButtonText}>{audioEngineEnabled
              ? 'Motor de áudio LomaAudioEngine (Testing): ligado'
              : 'Motor de áudio LomaAudioEngine (Testing): desligado'}</Text>
          </TouchableOpacity>
        </Focusable>
      )}

      {/* Hot update ("git pull"): LomaTunes Testing on Windows only.
          Hidden in the main app and on Android by isHotUpdateAvailable. */}
      {isHotUpdateAvailable() && (
        <>
          <Text style={styles.infoText}>Atualização de arquivos (Testing)</Text>
          {!!hotUpdateInstalled && (
            <Text style={styles.infoText}>{hotUpdateInstalled}</Text>
          )}
          <Focusable id="profile-hot-update" group="profile" order={3.8} scrollRef={pageScrollRef}
            scrollOffsetRef={pageOffsetRef} onPress={() => runHotUpdate(checkAndApplyHotUpdate)}>
            <TouchableOpacity focusable={false} style={styles.loginButton}
              onPress={() => runHotUpdate(checkAndApplyHotUpdate)} disabled={hotUpdateBusy}>
              <Text style={styles.loginButtonText}>Pegar arquivos do GitHub</Text>
            </TouchableOpacity>
          </Focusable>
          <Focusable id="profile-hot-update-rollback" group="profile" order={3.9} scrollRef={pageScrollRef}
            scrollOffsetRef={pageOffsetRef} onPress={() => runHotUpdate(rollbackHotUpdate)}>
            <TouchableOpacity focusable={false} style={styles.loginButton}
              onPress={() => runHotUpdate(rollbackHotUpdate)} disabled={hotUpdateBusy}>
              <Text style={styles.loginButtonText}>Reverter atualização</Text>
            </TouchableOpacity>
          </Focusable>
          {hotUpdateRestart && (
            <Focusable id="profile-hot-update-restart" group="profile" order={3.95} scrollRef={pageScrollRef}
              scrollOffsetRef={pageOffsetRef} onPress={() => {
                setHotUpdateStatus('Reiniciando o aplicativo…');
                restartForHotUpdate().catch((e) => setHotUpdateStatus(
                  'Falhou ao reiniciar: ' + String(e?.message ?? e) +
                  '. Feche e abra o LomaTunes Testing manualmente.'));
              }}>
              <TouchableOpacity focusable={false} style={styles.loginButton}
                onPress={() => {
                  setHotUpdateStatus('Reiniciando o aplicativo…');
                  restartForHotUpdate().catch((e) => setHotUpdateStatus(
                    'Falhou ao reiniciar: ' + String(e?.message ?? e) +
                    '. Feche e abra o LomaTunes Testing manualmente.'));
                }}>
                <Text style={styles.loginButtonText}>Reiniciar agora</Text>
              </TouchableOpacity>
            </Focusable>
          )}
          {!!hotUpdateStatus && (
            <Text accessibilityLiveRegion="polite" style={styles.infoText}>{hotUpdateStatus}</Text>
          )}
        </>
      )}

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
