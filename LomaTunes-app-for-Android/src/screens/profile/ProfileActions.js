import React, { useState } from 'react';
import {
  View,
  Text,
  NativeModules,
  TouchableOpacity,
} from 'react-native';

import Focusable from '../../components/Focusable';
import styles from './Profile.styles';
import { clearLyricsCache } from '../../services/lyricsService';
import { clearMediaCache } from '../../services/cacheMaintenanceService';
import { clearCoverCache } from '../../services/coverCacheService';

const CACHE_BUTTONS = [
  { id: 'lyrics', label: 'Limpar cache de letras', run: clearLyricsCache },
  { id: 'audio', label: 'Limpar cache de músicas', run: () => clearMediaCache('audio') },
  { id: 'video', label: 'Limpar cache de videoclipes', run: () => clearMediaCache('video') },
  // Covers survive version updates; only this button clears them.
  { id: 'covers', label: 'Limpar cache de capas', run: clearCoverCache },
];

function CacheButtons({ pageScrollRef, pageOffsetRef }) {
  const [confirming, setConfirming] = useState(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const execute = async (button) => {
    setBusy(true); setConfirming(null);
    try {
      const result = await button.run();
      setStatus(result?.success === false
        ? `${button.label}: ${result.error || 'falhou.'}`
        : `${button.label}: concluído${result?.removed != null ? ` (${result.removed} arquivo(s))` : ''}.`);
    } catch (error) {
      setStatus(`${button.label}: erro — ${error?.message || error}`);
    } finally { setBusy(false); }
  };
  return (
    <>
      <Text style={styles.infoText}>Gerenciamento de cache</Text>
      {CACHE_BUTTONS.map((button, index) => (
        <Focusable key={button.id} id={`profile-clear-cache-${button.id}`} group="profile" order={5 + index}
          scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
          onPress={() => { if (!busy) setConfirming(button.id); }}>
          <TouchableOpacity focusable={false} style={styles.loginButton} disabled={busy}
            onPress={() => { if (!busy) setConfirming(button.id); }}>
            <Text style={styles.loginButtonText}>{button.label}</Text>
          </TouchableOpacity>
        </Focusable>
      ))}
      {confirming && (() => {
        const button = CACHE_BUTTONS.find(b => b.id === confirming);
        return (
          <View>
            <Text style={styles.infoText}>{`Apagar somente: ${button.label.replace('Limpar ', '')}? Os outros caches e seus dados permanecem.`}</Text>
            <Focusable id="profile-clear-cache-confirm" group="profile" order={9} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => execute(button)}>
              <TouchableOpacity focusable={false} style={styles.logoutButton} onPress={() => execute(button)}>
                <Text style={styles.logoutButtonText}>Confirmar limpeza</Text>
              </TouchableOpacity>
            </Focusable>
            <Focusable id="profile-clear-cache-cancel" group="profile" order={10} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => setConfirming(null)}>
              <TouchableOpacity focusable={false} style={styles.loginButton} onPress={() => setConfirming(null)}>
                <Text style={styles.loginButtonText}>Cancelar</Text>
              </TouchableOpacity>
            </Focusable>
          </View>
        );
      })()}
      {!!status && <Text accessibilityLiveRegion="polite" style={styles.infoText}>{status}</Text>}
    </>
  );
}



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

      <Focusable id="profile-firebase-check" group="profile" order={4} scrollRef={pageScrollRef}
        scrollOffsetRef={pageOffsetRef} onPress={probeFirebase}>
        <TouchableOpacity focusable={false} style={styles.loginButton} onPress={probeFirebase} disabled={checkingFirebase}>
          <Text style={styles.loginButtonText}>Testar Firebase</Text>
        </TouchableOpacity>
      </Focusable>
      {!!firebaseStatus && <Text accessibilityLiveRegion="polite" style={styles.infoText}>{firebaseStatus}</Text>}
      <CacheButtons pageScrollRef={pageScrollRef} pageOffsetRef={pageOffsetRef} />
    </>
  );
}
