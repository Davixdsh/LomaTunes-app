import AsyncStorage from '@react-native-async-storage/async-storage';
import { profileScopedKey, profileScopedKeyFor, onProfileChange } from './profileService';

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
 * Migration: Crossfade + visual lead ship ON (Davi
 * 2026-12-26). A pre-migration payload (no defaultsVersion)
 * gets 'off' -> Crossfade and lead 0 -> 1.5 s once; AutoMix
 * and a positive lead are deliberate and survive. After the
 * migration every stored choice, including 'off' / lead 0,
 * is preserved. Older payloads only carry `transitionLeadMs` /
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
// Setters are serialized on this chain: concurrent setters
// must merge onto each other's result and write in call order,
// never race two read-modify-write cycles where the last
// storage write silently drops the other patch.
let updateQueue = Promise.resolve();
// Newest settings each profile key has been set to in this
// session, including a write still queued/in flight. A setter
// merges onto this (not a possibly stale cache/storage read)
// so a patch queued before a profile switch -- and a switch
// back before its write landed -- is never lost or reverted.
const lastUpdateByKey = new Map();
// Data clears (profile/app/delete) drop setters queued or in
// flight for the cleared key: a patch made before the clear
// must never write the cleared settings back. Each setter
// takes a serial; a reset records the highest serial it drops
// (per key, or all keys for an app-wide clear). Setters made
// after the reset get a higher serial and run normally.
let updateSerial = 0;
let droppedThroughAll = 0;
const droppedThroughByKey = new Map();
const listeners = new Set();

function isDroppedByReset(key, serial) {
  return serial <= droppedThroughAll
    || serial <= (droppedThroughByKey.get(key) || 0);
}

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

// One-time defaults migration (Davi 2026-12-26): Crossfade and
// the visual transition ship ON. Profiles created before that
// default existed may carry an explicit-looking 'off' written
// by any historical setter (every setter persists the full
// object), indistinguishable from a deliberate choice. A
// payload without defaultsVersion gets Crossfade + 1.5 s lead
// once and the flag is persisted with the next write; choices
// made after the migration are preserved as before.
export const PLAYER_SETTINGS_DEFAULTS_VERSION = 2;

export function normalizePlayerSettings(value) {
  const migrated = !(Number(value?.defaultsVersion)
    >= PLAYER_SETTINGS_DEFAULTS_VERSION);
  return {
    defaultsVersion: PLAYER_SETTINGS_DEFAULTS_VERSION,
    transitionLeadMs: migrated && value != null
        && !(Number(value.transitionLeadMs) > 0)
      ? TRANSITION_LEAD_DEFAULT_MS
      : normalizeTransitionLeadMs(value?.transitionLeadMs),
    // LomaAudioEngine (Testing opt-in): off by default, per profile.
    audioEngineEnabled: value?.audioEngineEnabled === true,
    audioTransitionMode: migrated && value != null
        && value.audioTransitionMode === 'off'
      ? AUDIO_TRANSITION_MODE_DEFAULT
      : normalizeAudioTransitionMode(value?.audioTransitionMode),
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

/**
 * Forget in-memory player settings after a data clear removed
 * them from storage, so the next setter cannot merge onto (and
 * write back) the cleared values. With a profileId only that
 * profile's last update is dropped -- other profiles keep
 * theirs; without one (app-wide clear) every profile's goes.
 * When the active profile is affected the cache is dropped,
 * listeners get the safe not-loaded state, and the real
 * (post-clear) settings reload and notify, like a profile
 * switch. Setters queued or in flight for a cleared key are
 * dropped instead of resurrecting the cleared settings.
 */
export function resetPlayerSettingsMemory(profileId) {
  if (profileId == null) {
    droppedThroughAll = updateSerial;
    lastUpdateByKey.clear();
  } else {
    const key = profileScopedKeyFor(profileId, KEY);
    droppedThroughByKey.set(key, updateSerial);
    lastUpdateByKey.delete(key);
    if (key !== profileScopedKey(KEY)) return;
  }
  cacheGeneration += 1;
  cached = undefined;
  loading = null;
  notify();
  const generation = cacheGeneration;
  getPlayerSettings().then(() => {
    if (generation === cacheGeneration && cached !== undefined) notify();
  });
}

async function loadStoredSettings(key) {
  try {
    const raw = await AsyncStorage.getItem(key);
    if (raw == null) {
      // No stored payload: genuinely new profile, defaults
      // (Crossfade on) apply.
      return normalizePlayerSettings(null);
    }
    const parsed = JSON.parse(raw);
    // A stored payload that is not a settings object is
    // corrupt, not new: never enable Crossfade from it.
    return parsed && typeof parsed === 'object'
      && !Array.isArray(parsed)
      ? normalizePlayerSettings(parsed)
      : notLoadedSettings();
  } catch (_) {
    // Corrupt JSON or unreadable storage: safe off state,
    // not the new-profile default.
    return notLoadedSettings();
  }
}

export async function getPlayerSettings() {
  if (cached !== undefined) return cached;
  if (loading) return loading;
  const generation = cacheGeneration;
  const key = profileScopedKey(KEY);
  // A setter queued before a switch away and back may not have
  // written this profile yet; reading storage before it lands
  // would cache (and notify) the pre-patch settings. Wait for
  // the writes queued so far -- setters never call this, so
  // the chain cannot deadlock on itself.
  const pendingWrites = updateQueue;
  loading = (async () => {
    await pendingWrites;
    const settings = await loadStoredSettings(key);
    // A profile switch during the load must not cache the
    // previous profile's settings under the new one, and a
    // setter that landed during the load must not be reverted
    // by the older read: the cache already holds newer values.
    if (generation === cacheGeneration) {
      if (cached === undefined) cached = settings;
      return cached;
    }
    return settings;
  })();
  try {
    return await loading;
  } finally {
    if (loading && generation === cacheGeneration) loading = null;
  }
}

function updatePlayerSettings(patch) {
  // Capture the profile at call time: a switch while this
  // update is queued/loading/writing must not redirect the
  // patch into the incoming profile's storage or cache. The
  // write still lands under the profile it was made for.
  const generation = cacheGeneration;
  const key = profileScopedKey(KEY);
  const serial = ++updateSerial;
  const run = updateQueue.then(async () => {
    // Queued before a data clear of this profile: the clear
    // wins, the patch is dropped rather than written back.
    if (isDroppedByReset(key, serial)) {
      return normalizePlayerSettings(null);
    }
    // Base for the merge, newest first: this profile's last
    // queued/applied update, then the loaded cache (only when
    // still on that profile), then its stored payload. Reading
    // storage directly -- not getPlayerSettings -- keeps a
    // setter for the outgoing profile from loading (or joining
    // a load of) the incoming profile's settings.
    let current = lastUpdateByKey.get(key);
    if (!current && generation === cacheGeneration
      && cached !== undefined) {
      current = cached;
    }
    if (!current) current = await loadStoredSettings(key);
    // Cleared while this setter was loading: same drop, the
    // pre-clear read must not be merged and written back.
    if (isDroppedByReset(key, serial)) {
      return normalizePlayerSettings(null);
    }
    // Normalize the merged object so a partial patch can never drop
    // or corrupt the fields it does not mention (migration safety).
    const next = normalizePlayerSettings({ ...current, ...patch });
    lastUpdateByKey.set(key, next);
    if (generation === cacheGeneration) cached = next;
    try {
      await AsyncStorage.setItem(key, JSON.stringify(next));
    } catch (_) {}
    if (isDroppedByReset(key, serial)) {
      // Cleared while the write was in flight and it landed
      // after the clear removed the key: remove it again so
      // the cleared settings do not come back, and forget the
      // in-memory copies if they still hold this patch. The
      // reset already notified the safe state and its reload
      // (queued behind this write) notifies the real values.
      try { await AsyncStorage.removeItem(key); } catch (_) {}
      if (lastUpdateByKey.get(key) === next) lastUpdateByKey.delete(key);
      if (generation === cacheGeneration && cached === next) {
        cached = undefined;
      }
      return normalizePlayerSettings(null);
    }
    // Notify only while still on the profile the patch belongs
    // to: listeners must never receive the outgoing profile's
    // settings as the incoming profile's.
    if (generation === cacheGeneration) notify();
    return next;
  });
  // Keep the chain alive for the next setter whatever happens.
  updateQueue = run.then(() => undefined, () => undefined);
  return run;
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
