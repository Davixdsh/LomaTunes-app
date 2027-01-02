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
import { isAudioEngineToggleVisible } from '../../services/audioEngineService';
import {
  isHotUpdateAvailable, checkForUpdates, applyCheckedUpdate,
  rollbackHotUpdate, restartForHotUpdate, getInstalledHotUpdateLine,
} from '../../services/hotUpdateService';
import {
  isApkUpdateAvailable, checkForApkUpdates, applyApkUpdate,
} from '../../services/apkUpdateService';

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
 * Profile action buttons: Google login, approved lyrics, configure
 * lyrics, LomaTunesBox and Wi-Fi.
 */
export default function ProfileActions({
  navigation,
  openLogin,
  onOpenApprovals,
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
  const [hotUpdateStatus, setHotUpdateStatus] = useState('');
  const [hotUpdateBusy, setHotUpdateBusy] = useState(false);
  const [hotUpdateInstalled, setHotUpdateInstalled] = useState('');
  const [pendingUpdate, setPendingUpdate] = useState(null);
  const refreshHotUpdateInstalled = () => {
    getInstalledHotUpdateLine().then(setHotUpdateInstalled).catch(() => {});
  };
  useEffect(() => {
    if (isHotUpdateAvailable()) refreshHotUpdateInstalled();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const checkUpdates = async () => {
    if (hotUpdateBusy) return;
    setHotUpdateBusy(true);
    setPendingUpdate(null);
    try {
      const decision = await checkForUpdates(setHotUpdateStatus);
      setHotUpdateStatus(decision.label || '');
      if (decision.kind === 'update'
          || decision.kind === 'native-update') {
        setPendingUpdate(decision);
      }
    } catch (e) {
      setHotUpdateStatus('Falhou: ' + String(e?.message ?? e));
    } finally {
      setHotUpdateBusy(false);
    }
  };
  const runHotUpdate = async (action, decision = null) => {
    if (hotUpdateBusy) return;
    setHotUpdateBusy(true);
    try {
      const result = await action(setHotUpdateStatus);
      if (result?.kind === 'up-to-date') {
        setHotUpdateStatus(result.label
          || 'Você já está na versão mais recente.');
      }
      if (result?.kind === 'applied' || result?.kind === 'rolled-back') {
        // No restart question (Davi 2026-12-29 17:40): once the
        // update finishes the app closes and reopens by itself.
        setHotUpdateStatus('Reiniciando o aplicativo…');
        try {
          await restartForHotUpdate();
        } catch (e) {
          setHotUpdateStatus(
            'Não consegui reiniciar sozinho: '
            + String(e?.message ?? e)
            + '. O aplicativo continua utilizável; feche e abra '
            + 'o LomaTunes Testing para usar a nova versão.');
        }
      }
    } catch (e) {
      // Honest failure with the box and buttons back, so the
      // person can retry or dismiss instead of a dead end.
      setHotUpdateStatus(String(e?.message ?? e));
      if (decision) setPendingUpdate(decision);
    } finally {
      setHotUpdateBusy(false);
      refreshHotUpdateInstalled();
    }
  };
  // Android APK update (Davi 2027-01-01): same Verificar
  // atualizações spirit as Windows, through the system
  // installer. Separate state so the Windows flow is untouched.
  const [apkUpdateStatus, setApkUpdateStatus] = useState('');
  const [apkUpdateBusy, setApkUpdateBusy] = useState(false);
  const [apkPendingUpdate, setApkPendingUpdate] = useState(null);
  const checkApkUpdates = async () => {
    if (apkUpdateBusy) return;
    setApkUpdateBusy(true);
    setApkPendingUpdate(null);
    try {
      const decision = await checkForApkUpdates(setApkUpdateStatus);
      setApkUpdateStatus(decision.label || '');
      if (decision.kind === 'update') setApkPendingUpdate(decision);
    } catch (e) {
      setApkUpdateStatus('Não consegui verificar agora: '
        + String(e?.message ?? e)
        + ' O aplicativo continua utilizável nesta versão.');
    } finally {
      setApkUpdateBusy(false);
    }
  };
  const runApkUpdate = async (decision) => {
    if (apkUpdateBusy) return;
    setApkUpdateBusy(true);
    try {
      const result = await applyApkUpdate(decision, setApkUpdateStatus);
      setApkUpdateStatus(result.label || '');
      if (result.kind === 'needs-permission') {
        // Keep the offer: after granting, Atualizar agora
        // continues without checking again.
        setApkPendingUpdate(decision);
      }
    } catch (e) {
      setApkUpdateStatus(String(e?.message ?? e));
      setApkPendingUpdate(decision);
    } finally {
      setApkUpdateBusy(false);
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
        <Focusable id="profile-login" group="profile" order={0} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={openLogin}>
          <TouchableOpacity focusable={false} style={styles.loginButton} onPress={openLogin}>
            <Text style={styles.loginButtonText}>Fazer Login</Text>
          </TouchableOpacity>
        </Focusable>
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

      {/* LomaAudioEngine is the only audio mechanism in Testing
          (no toggle, no fallback); main app never shows this. */}
      {isAudioEngineToggleVisible() && (
        <Text style={styles.infoText}>Motor de áudio: LomaAudioEngine (Testing)</Text>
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
            scrollOffsetRef={pageOffsetRef} onPress={checkUpdates}>
            <TouchableOpacity focusable={false} style={styles.loginButton}
              onPress={checkUpdates} disabled={hotUpdateBusy}>
              <Text style={styles.loginButtonText}>Verificar atualizações</Text>
            </TouchableOpacity>
          </Focusable>
          {!!pendingUpdate && (
            <View style={styles.updatePrompt}>
              <Text style={styles.updatePromptTitle}>
                Atualizar para a nova versão?
              </Text>
              {!!pendingUpdate.label && (
                <Text style={styles.updatePromptText}>
                  {pendingUpdate.label.replace(/\s*Atualizar agora\?$/, '')}
                </Text>
              )}
              <View style={styles.updatePromptActions}>
                <Focusable id="profile-update-now" group="profile" order={3.85}
                  style={styles.updatePromptAction}
                  scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
                  onPress={() => {
                    const decision = pendingUpdate;
                    setPendingUpdate(null);
                    runHotUpdate((onStatus) => applyCheckedUpdate(decision, onStatus), decision);
                  }}>
                  <TouchableOpacity focusable={false} style={styles.updatePromptButton}
                    disabled={hotUpdateBusy} onPress={() => {
                      const decision = pendingUpdate;
                      setPendingUpdate(null);
                      runHotUpdate((onStatus) => applyCheckedUpdate(decision, onStatus), decision);
                    }}>
                    <Text style={styles.loginButtonText}>Atualizar agora</Text>
                  </TouchableOpacity>
                </Focusable>
                <Focusable id="profile-update-later" group="profile" order={3.87}
                  style={styles.updatePromptAction}
                  scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
                  onPress={() => {
                    setPendingUpdate(null);
                    setHotUpdateStatus('Atualização adiada.');
                  }}>
                  <TouchableOpacity focusable={false} style={styles.updatePromptButton}
                    onPress={() => {
                      setPendingUpdate(null);
                      setHotUpdateStatus('Atualização adiada.');
                    }}>
                    <Text style={styles.loginButtonText}>Atualizar depois</Text>
                  </TouchableOpacity>
                </Focusable>
              </View>
            </View>
          )}
          <Focusable id="profile-hot-update-rollback" group="profile" order={3.9} scrollRef={pageScrollRef}
            scrollOffsetRef={pageOffsetRef} onPress={() => runHotUpdate(rollbackHotUpdate)}>
            <TouchableOpacity focusable={false} style={styles.loginButton}
              onPress={() => runHotUpdate(rollbackHotUpdate)} disabled={hotUpdateBusy}>
              <Text style={styles.loginButtonText}>Reverter atualização</Text>
            </TouchableOpacity>
          </Focusable>
          {!!hotUpdateStatus && (
            <Text accessibilityLiveRegion="polite" style={styles.infoText}>{hotUpdateStatus}</Text>
          )}
        </>
      )}

      {/* Android: Verificar atualizações downloads the new APK
          (hash checked) and opens the system installer over
          this app; Android asks permission and confirmation. */}
      {isApkUpdateAvailable() && !isHotUpdateAvailable() && (
        <>
          <Focusable id="profile-apk-update" group="profile" order={3.95} scrollRef={pageScrollRef}
            scrollOffsetRef={pageOffsetRef} onPress={checkApkUpdates}>
            <TouchableOpacity focusable={false} style={styles.loginButton}
              onPress={checkApkUpdates} disabled={apkUpdateBusy}>
              <Text style={styles.loginButtonText}>Verificar atualizações</Text>
            </TouchableOpacity>
          </Focusable>
          {!!apkPendingUpdate && (
            <View style={styles.updatePrompt}>
              <Text style={styles.updatePromptTitle}>
                Há uma nova atualização disponível!
              </Text>
              {!!apkPendingUpdate.remote?.label && (
                <Text style={styles.updatePromptText}>
                  {apkPendingUpdate.remote.label}
                </Text>
              )}
              <View style={styles.updatePromptActions}>
                <Focusable id="profile-apk-update-now" group="profile" order={3.96}
                  style={styles.updatePromptAction}
                  scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
                  onPress={() => {
                    const decision = apkPendingUpdate;
                    setApkPendingUpdate(null);
                    runApkUpdate(decision);
                  }}>
                  <TouchableOpacity focusable={false} style={styles.updatePromptButton}
                    disabled={apkUpdateBusy} onPress={() => {
                      const decision = apkPendingUpdate;
                      setApkPendingUpdate(null);
                      runApkUpdate(decision);
                    }}>
                    <Text style={styles.loginButtonText}>Atualizar agora</Text>
                  </TouchableOpacity>
                </Focusable>
                <Focusable id="profile-apk-update-later" group="profile" order={3.97}
                  style={styles.updatePromptAction}
                  scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
                  onPress={() => {
                    setApkPendingUpdate(null);
                    setApkUpdateStatus('Atualização adiada.');
                  }}>
                  <TouchableOpacity focusable={false} style={styles.updatePromptButton}
                    onPress={() => {
                      setApkPendingUpdate(null);
                      setApkUpdateStatus('Atualização adiada.');
                    }}>
                    <Text style={styles.loginButtonText}>Atualizar depois</Text>
                  </TouchableOpacity>
                </Focusable>
              </View>
            </View>
          )}
          {!!apkUpdateStatus && (
            <Text accessibilityLiveRegion="polite" style={styles.infoText}>{apkUpdateStatus}</Text>
          )}
        </>
      )}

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
