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
const recentActions = new Map();

// Actions arrive twice by design (event bridge + queue drained on the
// position tick); deliver each physical click once.
function dispatchAction(parsed) {
  if (!parsed) return;
  const key = `${parsed.action}:${parsed.positionMs || ''}`;
  const now = Date.now();
  if (now - (recentActions.get(key) || 0) < 700) return;
  recentActions.set(key, now);
  actionListeners.forEach((cb) => cb(parsed));
}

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
  const handler = (raw) => dispatchAction(parseMiniPlayerAction(raw));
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
    const result = await mod.updatePosition(
      Math.max(0, Math.round(Number(positionMs) || 0)),
      Math.max(0, Math.round(Number(durationMs) || 0)),
      isPlaying === true,
    );
    // Native queues actions and drains them here ("visible|{...}|{...}"):
    // play/next/previous/seek must work even if the event bridge never
    // delivered (0.3.0: only the native X responded).
    const parts = String(result || '').split('|');
    for (const raw of parts.slice(1)) {
      dispatchAction(parseMiniPlayerAction(raw));
    }
    return parts[0] === 'visible';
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
