/**
 * Update pop-up over Home (Davi 2026-12-29): entering the app
 * checks once (with a breathing space between checks); when an
 * update is available a grey #282828 pop-up -- the spirit of the
 * Verificar atualizações box -- offers Atualizar agora /
 * Atualizar depois side by side. Atualizar agora enters the
 * existing updater flow (native/JS/Python) and, once applied,
 * the app restarts and reopens by itself -- never a restart
 * question/button (Davi 2026-12-29 17:40). Atualizar depois
 * dismisses only for this opening: close and reopen and the
 * same pop-up shows again for the same version; inside one
 * opening it never repeats. No update or no network: total
 * silence, normal Home. Mounted only on Home, never over the
 * Player.
 *
 * Real modal from the moment it opens (Davi video 2026-12-29:
 * he scrolled Home and navigated to Profile behind it): the
 * background dims a little and cannot be touched or scrolled
 * while the pop-up is open. While downloading/applying the
 * Atualizar agora/depois buttons disappear and progress/state
 * takes their place. Finished: closes and reopens by itself.
 * Failed: honest error, buttons come back; the background
 * stays locked until Atualizar depois dismisses the pop-up.
 */
import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ActivityIndicator,
} from 'react-native';
import {
  isHotUpdateAvailable, checkForUpdates, applyCheckedUpdate,
  restartForHotUpdate,
} from '../services/hotUpdateService';
import {
  isApkUpdateAvailable, checkForApkUpdates, applyApkUpdate,
} from '../services/apkUpdateService';
import {
  shouldCheckForUpdate, shouldShowUpdatePrompt, updateVersionOf,
  setUpdatePromptOpen,
} from '../services/updatePromptPolicy';
import { logEvent } from '../services/diagnosticsService';

// Session-only state (module lifetime = one app opening): one
// automatic check per opening however often Home remounts, and
// Atualizar depois dismisses only until the app closes. Nothing
// is persisted, so reopening checks and shows again.
let checkedThisOpening = false;
let lastCheckAt = 0;
let dismissedThisOpeningVersion = '';
// The shown decision survives Home remounts (loading branch
// -> shelves branch mounts a fresh UpdatePrompt): without
// this, a pop-up that arrived during loading vanished when
// loading finished and the one-check rule hid it all opening.
let pendingDecision = null;

export default function UpdatePrompt() {
  const [decision, setDecisionState] = useState(pendingDecision);
  const setDecision = (next) => {
    pendingDecision = next;
    setDecisionState(next);
  };
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [applied, setApplied] = useState(false);
  // Davi 2026-12-30: the pop-up trapped the whole screen while
  // invisible, and random clicks hit the unseen Atualizar
  // agora. The overlay may only take touches once its box has
  // really laid out with a real size; before that it neither
  // dims nor blocks, and the buttons are not pressable.
  const [boxLaidOut, setBoxLaidOut] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    if (!isHotUpdateAvailable() && !isApkUpdateAvailable()) {
      return undefined;
    }
    (async () => {
      try {
        if (!shouldCheckForUpdate({
          alreadyCheckedThisOpening: checkedThisOpening,
          lastCheckAt,
        })) return;
        checkedThisOpening = true;
        lastCheckAt = Date.now();
        // Windows Testing: hot update. Android: APK update
        // (Davi 2027-01-01), same pop-up and policy.
        const result = isHotUpdateAvailable()
          ? await checkForUpdates(() => {})
          : await checkForApkUpdates(() => {});
        if (mountedRef.current
          && shouldShowUpdatePrompt(
            result, dismissedThisOpeningVersion)) {
          setDecision(result);
        }
        // Up to date / unavailable / network failure: silence.
      } catch (_) { /* silence: Home stays normal */ }
    })();
    return () => { mountedRef.current = false; };
  }, []);

  const version = updateVersionOf(decision);
  // boxLaidOut is per-decision: a previous pop-up's layout
  // must never make a new decision touchable before its own
  // box has laid out (invisible-modal clicks, Davi
  // 2026-12-30). Reset synchronously when the decision
  // identity changes, and publish modal-open for the shell.
  const [seenDecision, setSeenDecision] = useState(null);
  if (seenDecision !== decision) {
    setSeenDecision(decision);
    if (boxLaidOut) setBoxLaidOut(false);
  }
  useEffect(() => {
    setUpdatePromptOpen(Boolean(decision) && boxLaidOut);
    return () => setUpdatePromptOpen(false);
  }, [decision, boxLaidOut]);
  if (!decision) return null;

  const onBoxLayout = (event) => {
    const {width, height} = event?.nativeEvent?.layout || {};
    if (width > 0 && height > 0 && !boxLaidOut) {
      logEvent('UI', 'Pop-up de atualização visível', {
        detail: {width: Math.round(width),
          height: Math.round(height), version},
      });
      setBoxLaidOut(true);
    }
  };

  const later = () => {
    if (!boxLaidOut) return;
    // Dismisses only this opening; reopening shows it again.
    dismissedThisOpeningVersion = version;
    setDecision(null);
  };

  const now = async () => {
    if (!boxLaidOut || busy || applied) return;
    setBusy(true);
    setStatus('Baixando e aplicando a atualização…');
    try {
      const result = decision?.source === 'android-apk'
        ? await applyApkUpdate(decision, setStatus)
        : await applyCheckedUpdate(decision, setStatus);
      if (result?.kind === 'applied') {
        // No restart question (Davi 2026-12-29 17:40): applied
        // means close and reopen by itself on the new version.
        setApplied(true);
        setStatus('Atualização aplicada. Reiniciando o '
          + 'aplicativo…');
        try {
          await restartForHotUpdate();
        } catch (e) {
          // Honest failure: buttons and background use return,
          // app stays usable on this version.
          setApplied(false);
          setStatus('Atualização aplicada, mas não consegui '
            + 'reiniciar sozinho. Feche e abra o LomaTunes '
            + 'Testing para usar a nova versão.');
        }
      } else if (result?.kind === 'up-to-date') {
        setStatus(result.label
          || 'Você já está na versão mais recente.');
      } else if (result?.kind === 'native-launched') {
        setApplied(true);
        setStatus('O aplicativo vai fechar, atualizar e reabrir '
          + 'sozinho.');
      } else if (result?.kind === 'installer-launched') {
        // Android: the system installer is open and asks the
        // person to confirm; the app is replaced over itself.
        // Buttons stay: cancelling the installer must not trap
        // the person behind this pop-up.
        setStatus(result.label
          || 'O instalador do Android abriu: confirme para '
          + 'atualizar.');
      } else if (result?.kind === 'needs-permission') {
        // Buttons return below; after granting, Atualizar
        // agora continues from here.
        setStatus(result.label
          || 'Permita o LomaTunes instalar aplicativos e toque '
          + 'em Atualizar agora de novo.');
      } else {
        // Nothing was applied: honest state, buttons return.
        setStatus('Não consegui atualizar agora. O aplicativo '
          + 'continua utilizável nesta versão; tente de novo em '
          + 'Perfil > Verificar atualizações.');
      }
    } catch (e) {
      setApplied(false);
      // Honest reason from the updater when it sent one (stage +
      // message), buttons return below.
      setStatus(String(e?.message || '')
        || 'Não consegui atualizar agora. O aplicativo '
        + 'continua utilizável nesta versão; tente de novo em '
        + 'Perfil > Verificar atualizações.');
    } finally {
      setBusy(false);
    }
  };

  // Real modal while open, before any click too: dimmed
  // background that takes every touch, so Home cannot scroll
  // and the tab bar cannot navigate behind it. Downloading/
  // applying only swaps the buttons for progress/state.
  const modal = busy || applied;
  return (
    <View
      style={[styles.overlay, styles.overlayModal]}
      pointerEvents={boxLaidOut ? 'auto' : 'none'}
      accessibilityViewIsModal>
      <View style={styles.box} onLayout={onBoxLayout}>
        <Text style={styles.title}>
          Há uma nova atualização disponível!
        </Text>
        <Text style={styles.text}>
          {decision?.remote?.label
            || (version
              ? `Versão ${version} do LomaTunes Testing.`
              : 'Nova versão do LomaTunes Testing.')}
        </Text>
        {modal ? (
          <View style={styles.progress}>
            <ActivityIndicator color="#1DB954" />
            <Text style={[styles.text, styles.progressText]}>
              {status || 'Baixando e aplicando a atualização…'}
            </Text>
          </View>
        ) : (
          <>
            {!!status && <Text style={styles.text}>{status}</Text>}
            <View style={styles.actions}>
              <TouchableOpacity style={styles.button} onPress={now} disabled={!boxLaidOut}>
                <Text style={styles.buttonText}>
                  Atualizar agora
                </Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.button} onPress={later} disabled={!boxLaidOut}>
                <Text style={styles.buttonText}>Atualizar depois</Text>
              </TouchableOpacity>
            </View>
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    zIndex: 1000,
    opacity: 1,
  },
  overlayModal: {
    // A little dim while the pop-up is open; with
    // pointerEvents="auto" over the whole app frame the
    // background cannot be scrolled, touched or navigated.
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
  },
  progress: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 52,
  },
  progressText: {
    flex: 1,
    marginBottom: 0,
  },
  box: {
    width: '100%',
    maxWidth: 480,
    backgroundColor: '#282828',
    borderRadius: 12,
    padding: 20,
  },
  title: {
    fontSize: 18,
    fontWeight: '600',
    color: '#fff',
    marginBottom: 8,
  },
  text: {
    fontSize: 14,
    color: '#b3b3b3',
    lineHeight: 20,
    marginBottom: 16,
  },
  actions: {
    flexDirection: 'row',
    gap: 12,
  },
  button: {
    backgroundColor: '#1DB954',
    paddingVertical: 15,
    paddingHorizontal: 8,
    borderRadius: 25,
    alignItems: 'center',
    justifyContent: 'center',
    flex: 1,
    minHeight: 52,
  },
  buttonText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
    textAlign: 'center',
  },
});
