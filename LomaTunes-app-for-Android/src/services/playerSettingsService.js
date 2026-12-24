import AsyncStorage from '@react-native-async-storage/async-storage';
import { profileScopedKey, onProfileChange } from './profileService';

/**
 * Player settings (Davi 2026-12-24), per profile. LomaMix visual
 * transition lead: how long before the track ends the current
 * cover/backdrop start fading to reveal the next track underneath.
 * Default 3 s; 0 turns the lead fade off (skip fade still runs).
 * The same lead is the fade duration, and the TransitionPlan it
 * drives is the contract the future LomaAudioEngine crossfade
 * will share.
 */
const KEY = '@loma_player_settings_v1';
export const TRANSITION_LEAD_DEFAULT_MS = 3000;
export const TRANSITION_LEAD_MAX_MS = 10000;
export const TRANSITION_LEAD_STEP_MS = 500;
let cached; // undefined = not loaded yet
const listeners = new Set();

onProfileChange(() => { cached = undefined; notify(); });

export function normalizeTransitionLeadMs(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms)) return TRANSITION_LEAD_DEFAULT_MS;
  const stepped = Math.round(ms / TRANSITION_LEAD_STEP_MS)
    * TRANSITION_LEAD_STEP_MS;
  return Math.min(TRANSITION_LEAD_MAX_MS, Math.max(0, stepped));
}

export function normalizePlayerSettings(value) {
  return {
    transitionLeadMs: normalizeTransitionLeadMs(value?.transitionLeadMs),
    // LomaAudioEngine (Testing opt-in): off by default, per profile.
    audioEngineEnabled: value?.audioEngineEnabled === true,
  };
}

function notify() {
  const settings = cached || normalizePlayerSettings(null);
  listeners.forEach((listener) => {
    try { listener(settings); } catch (_) {}
  });
}

export function onPlayerSettingsChange(callback) {
  if (typeof callback === 'function') listeners.add(callback);
  return () => listeners.delete(callback);
}

export async function getPlayerSettings() {
  if (cached !== undefined) return cached;
  try {
    const raw = await AsyncStorage.getItem(profileScopedKey(KEY));
    cached = normalizePlayerSettings(raw ? JSON.parse(raw) : null);
  } catch (_) {
    cached = normalizePlayerSettings(null);
  }
  return cached;
}

export async function setTransitionLeadMs(value) {
  const current = await getPlayerSettings();
  cached = { ...current, transitionLeadMs: normalizeTransitionLeadMs(value) };
  try {
    await AsyncStorage.setItem(profileScopedKey(KEY), JSON.stringify(cached));
  } catch (_) {}
  notify();
  return cached;
}

export async function setAudioEngineEnabled(enabled) {
  const current = await getPlayerSettings();
  cached = { ...current, audioEngineEnabled: enabled === true };
  try {
    await AsyncStorage.setItem(profileScopedKey(KEY), JSON.stringify(cached));
  } catch (_) {}
  notify();
  return cached;
}
