import AsyncStorage from '@react-native-async-storage/async-storage';
import { profileScopedKey, onProfileChange } from './profileService';

/**
 * Player settings, per profile.
 *
 * Two independent transitions live here:
 * - LomaMix visual lead (`transitionLeadMs`): how long before the
 *   track ends the current cover/backdrop start fading to reveal
 *   the next track underneath. Default 1.5 s for new profiles (a stored
 * choice is always preserved); 0 turns the lead fade
 *   off (skip fade still runs).
 * - Audio transition (`audioTransitionMode`): 'crossfade'
 *   (default for new profiles, fixed overlap,
 *   `crossfadeDurationMs`), 'automix' (engine picks the overlap,
 *   capped by `autoMixMaxDurationMs`) or 'off'. Changing one
 *   never changes the other.
 *
 * Migration: only an unset field gets its default -- a stored
 * explicit choice (including 'off' / lead 0) is always
 * preserved, so existing profiles that turned a transition off
 * stay off. Older payloads only carry `transitionLeadMs` /
 * `audioEngineEnabled`; normalizing fills the audio-transition
 * defaults and every setter persists the full normalized object,
 * so the old fields are preserved verbatim (same storage key).
 */
const KEY = '@loma_player_settings_v1';
export const TRANSITION_LEAD_DEFAULT_MS = 1500;
export const TRANSITION_LEAD_MAX_MS = 10000;
export const TRANSITION_LEAD_STEP_MS = 500;

export const AUDIO_TRANSITION_MODES = ['off', 'crossfade', 'automix'];
export const AUDIO_TRANSITION_MODE_DEFAULT = 'crossfade';
export const CROSSFADE_DURATION_DEFAULT_MS = 4000;
export const CROSSFADE_DURATION_MIN_MS = 1000;
export const CROSSFADE_DURATION_MAX_MS = 12000;
export const CROSSFADE_DURATION_STEP_MS = 500;
export const AUTOMIX_MAX_DURATION_DEFAULT_MS = 12000;
export const AUTOMIX_MAX_DURATION_MIN_MS = 4000;
export const AUTOMIX_MAX_DURATION_MAX_MS = 20000;
export const AUTOMIX_MAX_DURATION_STEP_MS = 500;

let cached; // undefined = not loaded yet
let loading = null; // in-flight load for the current profile
let cacheGeneration = 0; // bumped on profile change
const listeners = new Set();

onProfileChange(() => {
  cacheGeneration += 1;
  cached = undefined;
  loading = null;
  // Notify the safe not-loaded state immediately (never the
  // new-profile Crossfade default: the incoming profile may
  // have stored 'off'), then load and notify the real values.
  notify();
  const generation = cacheGeneration;
  getPlayerSettings().then(() => {
    if (generation === cacheGeneration && cached !== undefined) notify();
  });
});

function normalizeSteppedMs(value, { fallback, min, max, step }) {
  if (value == null || value === '') return fallback;
  const ms = Number(value);
  if (!Number.isFinite(ms)) return fallback;
  const stepped = Math.round(ms / step) * step;
  return Math.min(max, Math.max(min, stepped));
}

export function normalizeTransitionLeadMs(value) {
  return normalizeSteppedMs(value, {
    fallback: TRANSITION_LEAD_DEFAULT_MS,
    min: 0,
    max: TRANSITION_LEAD_MAX_MS,
    step: TRANSITION_LEAD_STEP_MS,
  });
}

export function normalizeAudioTransitionMode(value) {
  if (AUDIO_TRANSITION_MODES.includes(value)) return value;
  // Only an unset mode (new profile / older payload) gets the
  // Crossfade default; a stored value we do not recognize is not
  // an explicit choice, so it falls back to off rather than
  // turning a transition on from corrupt data.
  return value == null || value === ''
    ? AUDIO_TRANSITION_MODE_DEFAULT : 'off';
}

export function normalizeCrossfadeDurationMs(value) {
  return normalizeSteppedMs(value, {
    fallback: CROSSFADE_DURATION_DEFAULT_MS,
    min: CROSSFADE_DURATION_MIN_MS,
    max: CROSSFADE_DURATION_MAX_MS,
    step: CROSSFADE_DURATION_STEP_MS,
  });
}

export function normalizeAutoMixMaxDurationMs(value) {
  return normalizeSteppedMs(value, {
    fallback: AUTOMIX_MAX_DURATION_DEFAULT_MS,
    min: AUTOMIX_MAX_DURATION_MIN_MS,
    max: AUTOMIX_MAX_DURATION_MAX_MS,
    step: AUTOMIX_MAX_DURATION_STEP_MS,
  });
}

export function normalizePlayerSettings(value) {
  return {
    transitionLeadMs: normalizeTransitionLeadMs(value?.transitionLeadMs),
    // LomaAudioEngine (Testing opt-in): off by default, per profile.
    audioEngineEnabled: value?.audioEngineEnabled === true,
    audioTransitionMode: normalizeAudioTransitionMode(value?.audioTransitionMode),
    crossfadeDurationMs: normalizeCrossfadeDurationMs(value?.crossfadeDurationMs),
    autoMixMaxDurationMs: normalizeAutoMixMaxDurationMs(value?.autoMixMaxDurationMs),
  };
}

// Safe state before the stored settings are known (or when
// they are corrupt/unreadable): no transition is enabled.
// Crossfade by default is only for a genuinely new profile
// (no stored payload) or an older payload whose mode field
// is unset -- never inferred from corrupt data or from a
// notify that races the load.
function notLoadedSettings() {
  return {
    ...normalizePlayerSettings(null),
    transitionLeadMs: 0,
    audioTransitionMode: 'off',
  };
}

function notify() {
  const settings = cached || notLoadedSettings();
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
  if (loading) return loading;
  const generation = cacheGeneration;
  const key = profileScopedKey(KEY);
  loading = (async () => {
    let settings;
    try {
      const raw = await AsyncStorage.getItem(key);
      if (raw == null) {
        // No stored payload: genuinely new profile, defaults
        // (Crossfade on) apply.
        settings = normalizePlayerSettings(null);
      } else {
        const parsed = JSON.parse(raw);
        // A stored payload that is not a settings object is
        // corrupt, not new: never enable Crossfade from it.
        settings = parsed && typeof parsed === 'object'
          && !Array.isArray(parsed)
          ? normalizePlayerSettings(parsed)
          : notLoadedSettings();
      }
    } catch (_) {
      // Corrupt JSON or unreadable storage: safe off state,
      // not the new-profile default.
      settings = notLoadedSettings();
    }
    // A profile switch during the load must not cache the
    // previous profile's settings under the new one.
    if (generation === cacheGeneration) cached = settings;
    return settings;
  })();
  try {
    return await loading;
  } finally {
    if (loading && generation === cacheGeneration) loading = null;
  }
}

async function updatePlayerSettings(patch) {
  const current = await getPlayerSettings();
  // Normalize the merged object so a partial patch can never drop
  // or corrupt the fields it does not mention (migration safety).
  cached = normalizePlayerSettings({ ...current, ...patch });
  try {
    await AsyncStorage.setItem(profileScopedKey(KEY), JSON.stringify(cached));
  } catch (_) {}
  notify();
  return cached;
}

export async function setTransitionLeadMs(value) {
  return updatePlayerSettings({ transitionLeadMs: value });
}

export async function setAudioEngineEnabled(enabled) {
  return updatePlayerSettings({ audioEngineEnabled: enabled === true });
}

export async function setAudioTransitionMode(mode) {
  return updatePlayerSettings({ audioTransitionMode: mode });
}

export async function setCrossfadeDurationMs(value) {
  return updatePlayerSettings({ crossfadeDurationMs: value });
}

export async function setAutoMixMaxDurationMs(value) {
  return updatePlayerSettings({ autoMixMaxDurationMs: value });
}
