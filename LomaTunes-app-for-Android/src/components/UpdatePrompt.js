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
 * While downloading/applying (Davi 2026-12-29 19:31) it is a
 * real modal: the Atualizar agora/depois buttons disappear,
 * progress/state takes their place, the background dims a
 * little and cannot be touched. Finished: closes and reopens
 * by itself. Failed: honest error, buttons and background use
 * come back.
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
  shouldCheckForUpdate, shouldShowUpdatePrompt, updateVersionOf,
} from '../services/updatePromptPolicy';

// Session-only state (module lifetime = one app opening): one
// automatic check per opening however often Home remounts, and
// Atualizar depois dismisses only until the app closes. Nothing
// is persisted, so reopening checks and shows again.
let checkedThisOpening = false;
let dismissedThisOpeningVersion = '';

export default function UpdatePrompt() {
  const [decision, setDecision] = useState(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [applied, setApplied] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    if (!isHotUpdateAvailable()) return undefined;
    (async () => {
      try {
        if (!shouldCheckForUpdate({
          alreadyCheckedThisOpening: checkedThisOpening,
        })) return;
        checkedThisOpening = true;
        const result = await checkForUpdates(() => {});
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

  if (!decision) return null;
  const version = updateVersionOf(decision);

  const later = () => {
    // Dismisses only this opening; reopening shows it again.
    dismissedThisOpeningVersion = version;
    setDecision(null);
  };

  const now = async () => {
    if (busy || applied) return;
    setBusy(true);
    setStatus('Baixando e aplicando a atualização…');
    try {
      const result = await applyCheckedUpdate(decision, setStatus);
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
      } else if (result?.kind === 'native-launched') {
        setApplied(true);
        setStatus('O aplicativo vai fechar, atualizar e reabrir '
          + 'sozinho.');
      } else {
        // Nothing was applied: honest state, buttons return.
        setStatus('Não consegui atualizar agora. O aplicativo '
          + 'continua utilizável nesta versão; tente de novo em '
          + 'Perfil > Verificar atualizações.');
      }
    } catch (e) {
      setApplied(false);
      setStatus('Não consegui atualizar agora. O aplicativo '
        + 'continua utilizável nesta versão; tente de novo em '
        + 'Perfil > Verificar atualizações.');
    } finally {
      setBusy(false);
    }
  };

  // Downloading/applying (or waiting for the automatic close):
  // a real modal -- dimmed background that takes every touch,
  // no buttons, progress/state in their place.
  const modal = busy || applied;
  return (
    <View
      style={[styles.overlay, modal && styles.overlayModal]}
      pointerEvents={modal ? 'auto' : 'box-none'}
      accessibilityViewIsModal={modal}>
      <View style={styles.box}>
        <Text style={styles.title}>
          Há uma nova atualização disponível!
        </Text>
        <Text style={styles.text}>
          {version
            ? `Versão ${version} do LomaTunes Testing.`
            : 'Nova versão do LomaTunes Testing.'}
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
              <TouchableOpacity style={styles.button} onPress={now}>
                <Text style={styles.buttonText}>
                  Atualizar agora
                </Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.button} onPress={later}>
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
    zIndex: 50,
  },
  overlayModal: {
    // A little dim while the update runs; with
    // pointerEvents="auto" the background cannot be used.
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
