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
  const [hotUpdateRestart, setHotUpdateRestart] = useState(false);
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
                    runHotUpdate((onStatus) => applyCheckedUpdate(decision, onStatus));
                  }}>
                  <TouchableOpacity focusable={false} style={styles.updatePromptButton}
                    disabled={hotUpdateBusy} onPress={() => {
                      const decision = pendingUpdate;
                      setPendingUpdate(null);
                      runHotUpdate((onStatus) => applyCheckedUpdate(decision, onStatus));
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
          {!!hotUpdateStatus && !pendingUpdate && (
            <Text accessibilityLiveRegion="polite" style={styles.infoText}>{hotUpdateStatus}</Text>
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
