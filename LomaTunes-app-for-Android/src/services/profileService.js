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
    profiles: [{
      id: DEFAULT_PROFILE_ID,
      name: 'Principal',
      localName: 'Principal',
      avatarUrl: '',
      googleName: false,
      googleAvatar: false,
      accountName: '',
      nameEdited: false,
      webName: '',
      webAvatar: '',
      createdAt: 0,
    }],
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
    // Identity provenance: googleName/googleAvatar mark a name/photo
    // that really came from the connected Google account. Registries
    // written before this existed have no provenance, and their
    // snapshot could be a wrong identity (another login's name, or a
    // name picked from the wrong account item). Migrate safely: keep
    // the profile and all its data, keep a user-chosen local name,
    // but drop the unverified snapshot -- the default profile goes
    // back to "Principal" and any unverified photo is cleared. The
    // next successful account read re-snapshots the real identity.
    const storedName = String(entry?.name || '').trim().slice(0, 40);
    const googleName = entry?.googleName === true && !!storedName;
    const localName = String(entry?.localName || '').trim().slice(0, 40)
      || (id === DEFAULT_PROFILE_ID
        ? 'Principal'
        : (!googleName && storedName) || 'Perfil');
    const googleAvatar = entry?.googleAvatar === true && !!entry?.avatarUrl;
    // A manually edited name wins over the account name and is never
    // silently overwritten by a later account read; the account name
    // snapshot stays available for "usar nome do YouTube".
    const nameEdited = entry?.nameEdited === true;
    profiles.push({
      id,
      name: nameEdited ? localName : (googleName ? storedName : localName),
      localName,
      avatarUrl: googleAvatar ? String(entry.avatarUrl) : '',
      googleName: nameEdited ? false : googleName,
      googleAvatar,
      accountName: String(entry?.accountName || '').trim().slice(0, 40)
        || (googleName ? storedName : ''),
      nameEdited,
      webName: String(entry?.webName || '').trim().slice(0, 40),
      webAvatar: String(entry?.webAvatar || ''),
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
    return true;
  } catch (_) { /* profile registry is best-effort; in-memory state rules */
    return false;
  }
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
  return profileScopedKeyFor(getActiveProfileId(), key);
}

/** Namespace a user-data key for a specific (not necessarily active) profile. */
export function profileScopedKeyFor(id, key) {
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
  const localName = clean || `Perfil ${registry.profiles.length + 1}`;
  const profile = {
    id,
    name: localName,
    localName,
    avatarUrl: '',
    googleName: false,
    googleAvatar: false,
    webName: '',
    webAvatar: '',
    createdAt: Date.now(),
  };
  registry = { profiles: [...registry.profiles, profile], activeId: id };
  await persist();
  notify();
  return { ...profile };
}

/**
 * Remove a profile from the registry. The default profile can never
 * be removed. Removing the active profile falls back to the default
 * one; listeners (App) swap the Python session and remount. The
 * caller deletes the profile's data first (dataManagementService);
 * this only drops the record, name/photo and identities with it.
 */
export async function removeProfile(id) {
  await loadProfiles();
  if (id === DEFAULT_PROFILE_ID) {
    return { success: false, error: 'O perfil principal não pode ser excluído.' };
  }
  if (!registry.profiles.some(p => p.id === id)) {
    return { success: false, error: 'Perfil não encontrado.' };
  }
  const wasActive = registry.activeId === id;
  const previous = registry;
  registry = {
    profiles: registry.profiles.filter(p => p.id !== id),
    activeId: wasActive ? DEFAULT_PROFILE_ID : registry.activeId,
  };
  if (!(await persist())) {
    registry = previous;
    return { success: false, error: 'Não foi possível salvar a exclusão do perfil.' };
  }
  notify();
  return { success: true, wasActive, ...getProfilesSnapshot() };
}

/**
 * Rename a profile (the default one included; it just cannot be
 * deleted). A manual name is the person's choice: later account
 * reads keep the account snapshot aside but never overwrite it.
 * With fromYouTube, the connected account's name becomes the
 * displayed one again, by the person's explicit choice.
 */
export async function renameProfile(id, name, { fromYouTube = false } = {}) {
  await loadProfiles();
  const clean = String(name || '').trim().slice(0, 40);
  if (!clean) return { success: false, error: 'O nome do perfil não pode ficar vazio.' };
  const target = registry.profiles.find(p => p.id === id);
  if (!target) return { success: false, error: 'Perfil não encontrado.' };
  const previous = registry;
  registry = {
    ...registry,
    profiles: registry.profiles.map(p => (p.id === id
      ? {
        ...p,
        name: clean,
        localName: fromYouTube ? p.localName : clean,
        googleName: fromYouTube && !!p.accountName && clean === p.accountName,
        nameEdited: !fromYouTube,
      }
      : p)),
  };
  if (!(await persist())) {
    registry = previous;
    return { success: false, error: 'Não foi possível salvar o nome do perfil.' };
  }
  notify();
  return { success: true, ...getProfilesSnapshot() };
}

/**
 * Remember the active profile's connected-Google identity so the
 * picker can show photo and name for every profile without signing
 * into each one first. Callers pass only what the connected account
 * itself reported -- never the LomaTunes/Firebase login, whose name
 * appearing here is how a profile ended up labelled with the wrong
 * person's name.
 *
 * A non-authoritative empty field (a status refresh that came back
 * blank) never blanks a verified identity. An authoritative sync --
 * right after a login completes -- does: a newly connected account
 * that reports no name/photo must not inherit the previous account's
 * snapshot; the profile falls back to its local name and no photo.
 */
export async function updateActiveProfileIdentity(
  { name, avatarUrl } = {},
  { authoritative = false, profileId = null } = {},
) {
  await loadProfiles();
  // Identity read under one profile must never be written into
  // another if the person switched profiles while it was in flight.
  if (profileId && registry.activeId !== profileId) return;
  const active = registry.profiles.find(p => p.id === registry.activeId);
  if (!active) return;
  const nextName = String(name || '').trim().slice(0, 40);
  const nextAvatar = String(avatarUrl || '');
  const merged = { ...active };
  if (nextName) {
    merged.accountName = nextName;
    if (!active.nameEdited) {
      merged.name = nextName;
      merged.googleName = true;
    }
  } else if (authoritative) {
    merged.accountName = '';
    if (active.googleName && !active.nameEdited) {
      merged.name = active.localName || 'Perfil';
    }
    merged.googleName = false;
  }
  if (nextAvatar) {
    merged.avatarUrl = nextAvatar;
    merged.googleAvatar = true;
  } else if (authoritative && active.googleAvatar) {
    merged.avatarUrl = '';
    merged.googleAvatar = false;
  }
  if (merged.name === active.name && merged.avatarUrl === active.avatarUrl
    && merged.googleName === active.googleName
    && merged.accountName === active.accountName
    && merged.googleAvatar === active.googleAvatar) return;
  registry = {
    ...registry,
    profiles: registry.profiles.map(p => (p.id === active.id ? merged : p)),
  };
  await persist();
  notify();
}

/**
 * Web-session identity snapshot, with its own provenance. It never
 * overwrites the OAuth/Google identity above: when both accounts are
 * connected (possibly different people), each surface shows the one
 * it belongs to.
 */
export async function updateActiveProfileWebIdentity({name, avatarUrl} = {}, {profileId = null} = {}) {
  await loadProfiles();
  if (profileId && registry.activeId !== profileId) return;
  const active = registry.profiles.find(p => p.id === registry.activeId);
  if (!active) return;
  const webName = String(name || '').trim().slice(0, 40);
  const webAvatar = String(avatarUrl || '');
  if (!webName && !webAvatar) return;
  if (active.webName === webName && active.webAvatar === webAvatar) return;
  registry = {
    ...registry,
    profiles: registry.profiles.map(p => (p.id === active.id
      ? {...p, webName: webName || p.webName, webAvatar: webAvatar || p.webAvatar}
      : p)),
  };
  await persist();
  notify();
}

export async function clearActiveProfileWebIdentity() {
  await loadProfiles();
  registry = {
    ...registry,
    profiles: registry.profiles.map(p => (p.id === registry.activeId
      ? {
        ...p,
        name: (!p.nameEdited && !p.googleName && p.webName && p.name === p.webName)
          ? (p.localName || 'Perfil') : p.name,
        webName: '',
        webAvatar: '',
      } : p)),
  };
  await persist();
  notify();
}

/** OAuth sign-out only: web-session identity stays. */
export async function clearActiveProfileOAuthIdentity() {
  await loadProfiles();
  registry = { ...registry, profiles: registry.profiles.map(p =>
    p.id === registry.activeId
      ? {
        ...p,
        name: (p.googleName && !p.nameEdited) ? (p.localName || 'Perfil') : p.name,
        avatarUrl: '',
        googleName: false,
        googleAvatar: false,
        accountName: '',
      }
      : p) };
  await persist();
  notify();
}

/** Back to a single default profile in memory (app-wide clear). */
export function resetProfilesMemory() {
  registry = blankRegistry();
  notify();
}

/**
 * Forget the active profile's Google identity (sign-out / data
 * clear): photo goes away and a Google-sourced name returns to the
 * profile's local name, so a disconnected profile never keeps
 * presenting the previous account. A user-chosen local name stays.
 */
export async function clearActiveProfileIdentity() {
  await loadProfiles();
  registry = { ...registry, profiles: registry.profiles.map(p =>
    p.id === registry.activeId
      ? {
        ...p,
        name: (p.googleName && !p.nameEdited) ? (p.localName || 'Perfil') : p.name,
        avatarUrl: '',
        googleName: false,
        googleAvatar: false,
        accountName: '',
      }
      : p) };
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
  removeProfile,
  renameProfile,
  profileScopedKeyFor,
  updateActiveProfileIdentity,
  clearActiveProfileIdentity,
};
