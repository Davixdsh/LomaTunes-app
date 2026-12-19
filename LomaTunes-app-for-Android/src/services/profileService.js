/**
 * Local profiles ("Quem está ouvindo?") - LomaTunes
 *
 * Netflix-style local profiles on one device. The first profile
 * (DEFAULT_PROFILE_ID) keeps every legacy storage key exactly as it
 * was, so existing playlists/history/accounts stay where they are and
 * nothing migrates. Every extra profile gets its own namespace:
 * user-data keys gain a `::profile:<id>` suffix, playlist/preference
 * scopes gain a `profile:<id>:` prefix, and the Python side stores
 * that profile's Google/YouTube session in its own file. A Google
 * account connected in one profile therefore never appears in
 * another, and a brand-new profile starts signed out everywhere.
 *
 * Disposable caches (lyrics, covers, media files) stay shared: they
 * carry no identity and clearing them is already a separate action.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

export const DEFAULT_PROFILE_ID = 'principal';
const REGISTRY_KEY = '@loma_profiles_v1';

let registry = null; // { profiles: [{id,name,avatarUrl,createdAt}], activeId }
let loadPromise = null;
const listeners = new Set();

function blankRegistry() {
  return {
    profiles: [{ id: DEFAULT_PROFILE_ID, name: 'Principal', avatarUrl: '', createdAt: 0 }],
    activeId: DEFAULT_PROFILE_ID,
  };
}

function normalizeRegistry(raw) {
  const base = blankRegistry();
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.profiles)) return base;
  const seen = new Set();
  const profiles = [];
  for (const entry of raw.profiles) {
    const id = String(entry?.id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    profiles.push({
      id,
      name: String(entry?.name || '').trim().slice(0, 40) || 'Perfil',
      avatarUrl: String(entry?.avatarUrl || ''),
      createdAt: Number(entry?.createdAt) || 0,
    });
  }
  if (!profiles.some(p => p.id === DEFAULT_PROFILE_ID)) {
    profiles.unshift(base.profiles[0]);
  }
  const activeId = profiles.some(p => p.id === raw.activeId)
    ? raw.activeId : DEFAULT_PROFILE_ID;
  return { profiles, activeId };
}

async function persist() {
  try {
    await AsyncStorage.setItem(REGISTRY_KEY, JSON.stringify(registry));
  } catch (_) { /* profile registry is best-effort; in-memory state rules */ }
}

function notify() {
  const snapshot = getProfilesSnapshot();
  for (const listener of listeners) {
    try { listener(snapshot); } catch (_) { /* listener errors never break switching */ }
  }
}

/** Load the registry once; App gates the main menu on this. */
export function loadProfiles() {
  if (registry) return Promise.resolve(getProfilesSnapshot());
  if (!loadPromise) {
    loadPromise = (async () => {
      let raw = null;
      try { raw = JSON.parse(await AsyncStorage.getItem(REGISTRY_KEY) || 'null'); }
      catch (_) { raw = null; }
      registry = normalizeRegistry(raw);
      return getProfilesSnapshot();
    })().finally(() => { loadPromise = null; });
  }
  return loadPromise;
}

export function getProfilesSnapshot() {
  const current = registry || blankRegistry();
  return {
    profiles: current.profiles.map(p => ({ ...p })),
    activeId: current.activeId,
    active: { ...(current.profiles.find(p => p.id === current.activeId) || current.profiles[0]) },
  };
}

export function getActiveProfileId() {
  return (registry || blankRegistry()).activeId;
}

export function isDefaultProfile() {
  return getActiveProfileId() === DEFAULT_PROFILE_ID;
}

/**
 * Namespace a user-data storage key for the active profile. The
 * default profile returns the key untouched (legacy data); extra
 * profiles are fully isolated under their own suffix.
 */
export function profileScopedKey(key) {
  const id = getActiveProfileId();
  return id === DEFAULT_PROFILE_ID ? key : `${key}::profile:${id}`;
}

/** Namespace an account scope (playlists/preferences) the same way. */
export function profileScopedScope(scope) {
  const id = getActiveProfileId();
  return id === DEFAULT_PROFILE_ID ? scope : `profile:${id}:${scope}`;
}

export function onProfileChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function setActiveProfile(id) {
  await loadProfiles();
  if (!registry.profiles.some(p => p.id === id)) return getProfilesSnapshot();
  if (registry.activeId !== id) {
    registry = { ...registry, activeId: id };
    await persist();
    notify();
  }
  return getProfilesSnapshot();
}

/**
 * Create a new local profile and switch to it. It starts empty and
 * signed out: no Google account, playlists or history carry over.
 */
export async function createProfile(name) {
  await loadProfiles();
  const clean = String(name || '').trim().slice(0, 40);
  const id = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const profile = {
    id,
    name: clean || `Perfil ${registry.profiles.length + 1}`,
    avatarUrl: '',
    createdAt: Date.now(),
  };
  registry = { profiles: [...registry.profiles, profile], activeId: id };
  await persist();
  notify();
  return { ...profile };
}

/**
 * Remember the active profile's display identity (Google/Firebase
 * name + photo) so the picker can show photo and name for every
 * profile without signing into each one first.
 */
export async function updateActiveProfileIdentity({ name, avatarUrl } = {}) {
  await loadProfiles();
  const active = registry.profiles.find(p => p.id === registry.activeId);
  if (!active) return;
  const nextName = String(name || '').trim().slice(0, 40);
  const nextAvatar = String(avatarUrl || '');
  // Never blank out a known identity with an empty status read.
  const merged = {
    ...active,
    name: nextName || active.name,
    avatarUrl: nextAvatar || active.avatarUrl,
  };
  if (merged.name === active.name && merged.avatarUrl === active.avatarUrl) return;
  registry = {
    ...registry,
    profiles: registry.profiles.map(p => (p.id === active.id ? merged : p)),
  };
  await persist();
  notify();
}

/** Back to a single default profile in memory (app-wide clear). */
export function resetProfilesMemory() {
  registry = blankRegistry();
  notify();
}

/** Forget the active profile's account photo (Google sign-out). */
export async function clearActiveProfileIdentity() {
  await loadProfiles();
  registry = { ...registry, profiles: registry.profiles.map(p =>
    p.id === registry.activeId ? { ...p, avatarUrl: '' } : p) };
  await persist();
  notify();
}

export default {
  DEFAULT_PROFILE_ID,
  loadProfiles,
  getProfilesSnapshot,
  getActiveProfileId,
  isDefaultProfile,
  profileScopedKey,
  profileScopedScope,
  onProfileChange,
  setActiveProfile,
  createProfile,
  updateActiveProfileIdentity,
};
