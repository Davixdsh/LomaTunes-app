/**
 * Bridge to the native Windows floating miniplayer (always-on-top Win32
 * window, LomaTunesMiniPlayer TurboModule). Windows-only by design: on
 * Android the module does not exist, availability is false and the Player
 * never renders the button, so Android behavior is untouched.
 */
import { Platform, TurboModuleRegistry } from 'react-native';
import { parseMiniPlayerAction } from '../utils/miniPlayerState';

let cachedModule;
let moduleResolved = false;
let actionListeners = new Set();
let bridgeSubscribed = false;

function nativeModule() {
  if (Platform.OS !== 'windows') return null;
  if (!moduleResolved) {
    moduleResolved = true;
    try {
      cachedModule = TurboModuleRegistry.get('LomaTunesMiniPlayer');
    } catch (_) {
      cachedModule = null;
    }
  }
  return cachedModule || null;
}

export function isMiniPlayerAvailable() {
  return nativeModule() != null;
}

function ensureActionBridge() {
  const mod = nativeModule();
  if (!mod || bridgeSubscribed) return;
  const handler = (raw) => {
    const parsed = parseMiniPlayerAction(raw);
    if (parsed) actionListeners.forEach((cb) => cb(parsed));
  };
  // Codegen EventEmitters are exposed directly on the TurboModule (same
  // pattern as the Windows expo-av adapter).
  const emitter = mod.onMiniPlayerAction;
  if (emitter && typeof emitter.addListener === 'function') {
    emitter.addListener(handler);
    bridgeSubscribed = true;
  } else if (typeof mod.addListener === 'function') {
    mod.addListener('onMiniPlayerAction', handler);
    bridgeSubscribed = true;
  }
}

/** Subscribe to miniplayer actions (toggle/next/previous/seek/close/open). */
export function onMiniPlayerAction(callback) {
  ensureActionBridge();
  actionListeners.add(callback);
  return () => actionListeners.delete(callback);
}

export async function showMiniPlayer(state) {
  const mod = nativeModule();
  if (!mod) return false;
  ensureActionBridge();
  try {
    return (await mod.show(JSON.stringify(state))) === 'visible';
  } catch (_) {
    return false;
  }
}

export async function updateMiniPlayer(state) {
  const mod = nativeModule();
  if (!mod) return false;
  try {
    return (await mod.update(JSON.stringify(state))) === 'visible';
  } catch (_) {
    return false;
  }
}

/** Lightweight position tick; the native window interpolates between ticks. */
export async function updateMiniPlayerPosition(positionMs, durationMs, isPlaying) {
  const mod = nativeModule();
  if (!mod) return false;
  try {
    return (await mod.updatePosition(
      Math.max(0, Math.round(Number(positionMs) || 0)),
      Math.max(0, Math.round(Number(durationMs) || 0)),
      isPlaying === true,
    )) === 'visible';
  } catch (_) {
    return false;
  }
}

export async function hideMiniPlayer() {
  const mod = nativeModule();
  if (!mod) return false;
  try {
    await mod.hide();
    return true;
  } catch (_) {
    return false;
  }
}
