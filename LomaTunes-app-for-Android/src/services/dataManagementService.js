/**
 * Data/cache management (Profile > Gerenciamento de dados e cache).
 *
 * Cache = disposable: lyrics, media files, covers. Clearing it never
 * touches user data. Data = local app data (playlists, favorites,
 * history/recommendation profile, preferences, offline registry,
 * diagnostics) plus every cache, the synced Firestore copies, and
 * the active profile's Google/YouTube session (signed out). Other
 * profiles and their accounts are untouched.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { clearLyricsCache } from './lyricsService';
import { clearMediaCache, mediaCacheStats } from './cacheMaintenanceService';
import { clearCoverCache } from './coverCacheService';
import { getActiveProfileId, DEFAULT_PROFILE_ID, clearActiveProfileIdentity, loadProfiles, resetProfilesMemory, profileScopedKeyFor, removeProfile } from './profileService';
import { getUserId, logoutUser } from './userService';
import { clearCloudUserData } from './musicService';
import { resetRecommendationProfileMemory } from './recommendationProfileService';
import { resetMusicPreferencesMemory } from './musicPreferencesService';
import { resetOfflineMemory, deleteUnreferencedOfflineFiles, getOfflineUsage } from './offlineService';
import { clearSearchCache } from './searchService';
import { clearAudioSourceCache } from './audioSourceService';
import { youtubeAuthClearAll, youtubeAuthSetProfile, deleteOfflineFiles } from '../native/YtDlpBridge';
import { clearWebSessionConsent } from './youtubeWebSessionService';
import { notifyYouTubeAccountChanged } from './youtubeAccountService';
import { clearPlayerQueueSession } from './playerQueueSession';

const CACHE_KEY_HINTS = ['cache', 'lyrics', 'cover', 'home', 'search'];

/**
 * Storage usage for the management screen. Downloads and the media
 * cache are FILES, so their bytes come from their registries; lyrics,
 * covers and search caches live in AsyncStorage keys. App data is the
 * non-cache AsyncStorage (playlists, favorites, preferences...), and
 * the total is everything known added once, without double counting.
 */
export async function getStorageUsage() {
  const downloads = await getOfflineUsage().catch(() => ({ count: 0, bytes: 0 }));
  const media = await mediaCacheStats().catch(() => ({
    audio: { files: 0, bytes: 0 }, video: { files: 0, bytes: 0 },
  }));
  let keyCacheBytes = 0;
  let storageBytes = 0;
  try {
    const keys = typeof AsyncStorage.getAllKeys === 'function'
      ? await AsyncStorage.getAllKeys() : [];
    const pairs = typeof AsyncStorage.multiGet === 'function'
      ? await AsyncStorage.multiGet(keys) : [];
    for (const [key, value] of pairs) {
      const bytes = String(key).length + String(value || '').length;
      storageBytes += bytes;
      const lower = String(key).toLowerCase();
      if (CACHE_KEY_HINTS.some(hint => lower.includes(hint))) keyCacheBytes += bytes;
    }
  } catch (_) {}
  const mediaCacheBytes = (Number(media.audio?.bytes) || 0)
    + (Number(media.video?.bytes) || 0);
  const cacheBytes = mediaCacheBytes + keyCacheBytes;
  const dataBytes = Math.max(0, storageBytes - keyCacheBytes);
  const totalBytes = downloads.bytes + mediaCacheBytes + storageBytes;
  return { downloads, media, keyCacheBytes, cacheBytes, dataBytes, totalBytes };
}

export async function clearAllCache() {
  clearAudioSourceCache();
  clearSearchCache();
  const results = await Promise.allSettled([
    clearLyricsCache(),
    clearMediaCache('audio'),
    clearMediaCache('video'),
    clearCoverCache(),
  ]);
  const removed = results.reduce(
    (sum, r) => sum + (r.status === 'fulfilled' ? Number(r.value?.removed) || 0 : 0), 0);
  const failed = results.filter(r => r.status === 'rejected').length;
  return { success: failed === 0, removed, failed };
}

const DATA_KEY_PREFIXES = ['@loma', '@lomatunes'];

export async function clearProfileData() {
  let removedKeys = 0;
  let cloudRemoved = 0;
  try {
    const activeId = getActiveProfileId();
    // Cloud first, while the account id is still stored: deleting only
    // local keys let Firestore History/Most-played/Playlists refill the
    // app on the next read/play. Extra profiles never synced, so their
    // clear must not touch the shared Firebase account data.
    if (activeId === DEFAULT_PROFILE_ID) {
      const userId = await getUserId().catch(() => null);
      const cloud = await clearCloudUserData(userId);
      if (cloud.success === false) {
        return { success: false, error: `Não foi possível apagar os dados da conta: ${cloud.error}` };
      }
      cloudRemoved = cloud.removed || 0;
    }
    // Both YouTube credentials (official code + web session) for the
    // ACTIVE profile only: its sessions
    // file is per-profile, other profiles stay connected.
    await youtubeAuthClearAll().catch(() => null);
    await clearWebSessionConsent().catch(() => {});
    notifyYouTubeAccountChanged({ signedIn: false });
    await clearActiveProfileIdentity().catch(() => {});
    const keys = typeof AsyncStorage.getAllKeys === 'function'
      ? await AsyncStorage.getAllKeys() : [];
    // Only the active profile's data goes: the profile registry and
    // other profiles' namespaced keys (and their scoped playlist /
    // preference records) stay untouched.
    const belongsToOtherProfile = (key) => {
      const text = String(key);
      if (text === '@loma_profiles_v1') return true;
      const suffix = text.match(/::profile:([A-Za-z0-9_-]+)$/);
      if (suffix) return suffix[1] !== activeId;
      const scoped = text.match(/\/(?:profile(?::|%3A)([A-Za-z0-9_-]+)(?::|%3A))/i);
      if (scoped) return scoped[1] !== activeId;
      // Un-namespaced keys are the default profile's data.
      return activeId !== DEFAULT_PROFILE_ID
        && !text.startsWith('@loma_lyrics_cache')
        && text !== '@loma_cover_cache_v1';
    };
    // Offline files of this profile (and orphans from older clears)
    // go too, except files another profile still references: the
    // same song in two profiles is one physical file. Sweep first,
    // while every registry is still readable; a failure aborts the
    // clear so it can be retried instead of orphaning files again.
    const snapshot = await loadProfiles().catch(() => null);
    const keepIds = (snapshot?.profiles || [])
      .map(profile => profile.id).filter(id => id !== activeId);
    const sweep = await deleteUnreferencedOfflineFiles(keepIds);
    if (!sweep.success) {
      return { success: false, error: 'Não foi possível apagar os downloads offline deste perfil. Tente de novo.' };
    }
    const dataKeys = keys.filter(key =>
      DATA_KEY_PREFIXES.some(prefix => String(key).startsWith(prefix))
      && !belongsToOtherProfile(key));
    if (dataKeys.length && typeof AsyncStorage.multiRemove === 'function') {
      await AsyncStorage.multiRemove(dataKeys);
    } else {
      for (const key of dataKeys) await AsyncStorage.removeItem(key);
    }
    removedKeys = dataKeys.length;
  } catch (error) {
    return { success: false, error: error?.message || String(error) };
  }
  // In-memory copies must go too, or the next play/search rewrites the
  // old recommendation profile/preferences/offline registry back.
  resetRecommendationProfileMemory();
  resetMusicPreferencesMemory();
  resetOfflineMemory();
  clearSearchCache();
  clearAudioSourceCache();
  const cache = await clearAllCache();
  return { success: true, removed: removedKeys + cloudRemoved + (cache.removed || 0), removedKeys, cloudRemoved };
}

const OFFLINE_REGISTRY_KEY = '@lomatunes_offline_v1';

function offlinePathsOf(raw) {
  try {
    const registry = JSON.parse(raw || '{}');
    const paths = [];
    for (const entry of Object.values(registry || {})) {
      if (entry?.filePath) paths.push(String(entry.filePath));
      if (entry?.artworkPath) paths.push(String(entry.artworkPath));
    }
    return paths;
  } catch (_) { return []; }
}

/**
 * Delete a local profile and ALL of its data, only its data: registry
 * record (name/photo/identities), both YouTube credentials (official
 * code + web session, encrypted per profile), consent, playlists,
 * favorites, history/recommendations, preferences, downloads/offline
 * registry and files no other profile references, Home cache and
 * every namespaced key. Extra profiles never synced, so the shared
 * Firebase account copy is never touched here. Shared disposable
 * caches (lyrics/covers/media) stay, as decided. The default profile
 * cannot be deleted. Deleting the active profile returns to the
 * default one, with the Python session swapped before the remount.
 * A partial failure keeps the profile listed and reports the error,
 * so the person can retry instead of being told it worked.
 */
export async function deleteProfile(profileId) {
  const snapshot = await loadProfiles().catch(() => null);
  const target = snapshot?.profiles?.find(p => p.id === profileId);
  if (!target) return { success: false, error: 'Perfil não encontrado.' };
  if (profileId === DEFAULT_PROFILE_ID) {
    return { success: false, error: 'O perfil principal não pode ser excluído.' };
  }
  const previousActiveId = getActiveProfileId();
  const wasActive = previousActiveId === profileId;
  const failures = [];
  try {
    const keys = typeof AsyncStorage.getAllKeys === 'function'
      ? await AsyncStorage.getAllKeys() : [];
    // Offline files: delete only the ones no remaining profile
    // references (the same song downloaded by two profiles is one
    // file on disk and must survive for the other profile).
    const targetOfflineKey = profileScopedKeyFor(profileId, OFFLINE_REGISTRY_KEY);
    const targetPaths = offlinePathsOf(
      await AsyncStorage.getItem(targetOfflineKey).catch(() => null));
    if (targetPaths.length) {
      const referenced = new Set();
      for (const profile of snapshot.profiles) {
        if (profile.id === profileId) continue;
        const raw = await AsyncStorage.getItem(
          profileScopedKeyFor(profile.id, OFFLINE_REGISTRY_KEY)).catch(() => null);
        for (const path of offlinePathsOf(raw)) referenced.add(path);
      }
      const onlyTarget = [...new Set(targetPaths)].filter(path => !referenced.has(path));
      if (onlyTarget.length) {
        const result = await deleteOfflineFiles(onlyTarget).catch(() => null);
        if (!result || result.success === false || (result.errors || []).length) {
          failures.push('downloads offline');
        }
      }
    }
    // Both YouTube credentials of the target profile only: point the
    // Python side at it, clear, then point it back -- to the default
    // profile when the deleted one was active (before any remount),
    // otherwise back to the profile that stays active.
    await youtubeAuthSetProfile(profileId);
    const cleared = await youtubeAuthClearAll().catch(() => null);
    if (!cleared || cleared.success === false) failures.push('contas do YouTube');
    await youtubeAuthSetProfile(wasActive ? DEFAULT_PROFILE_ID : previousActiveId)
      .catch(() => null);
    // Every namespaced key of the target: user-data suffix and scoped
    // playlist/preference records. Un-namespaced keys are the default
    // profile's; shared caches carry no namespace and stay.
    const belongsToTarget = (key) => {
      const text = String(key);
      if (text === '@loma_profiles_v1') return false;
      const suffix = text.match(/::profile:([A-Za-z0-9_-]+)$/);
      if (suffix) return suffix[1] === profileId;
      const scoped = text.match(/\/(?:profile(?::|%3A)([A-Za-z0-9_-]+)(?::|%3A))/i);
      if (scoped) return scoped[1] === profileId;
      return false;
    };
    const dataKeys = keys.filter(key =>
      DATA_KEY_PREFIXES.some(prefix => String(key).startsWith(prefix))
      && belongsToTarget(key));
    if (dataKeys.length && typeof AsyncStorage.multiRemove === 'function') {
      await AsyncStorage.multiRemove(dataKeys);
    } else {
      for (const key of dataKeys) await AsyncStorage.removeItem(key);
    }
    if (failures.length) {
      // Keep the profile listed so deletion can be retried; restore
      // the Python session to the still-active profile.
      await youtubeAuthSetProfile(previousActiveId).catch(() => null);
      return {
        success: false,
        error: `Não foi possível apagar tudo deste perfil (${failures.join(', ')}). `
          + 'O perfil continua na lista; tente excluir de novo.',
      };
    }
    if (wasActive) {
      resetRecommendationProfileMemory();
      resetMusicPreferencesMemory();
      resetOfflineMemory();
      clearSearchCache();
      clearAudioSourceCache();
      notifyYouTubeAccountChanged({ signedIn: false });
    }
    const removed = await removeProfile(profileId);
    if (!removed.success) return removed;
    clearPlayerQueueSession(profileId);
    return { success: true, wasActive, profiles: removed.profiles, activeId: removed.activeId };
  } catch (error) {
    await youtubeAuthSetProfile(previousActiveId).catch(() => null);
    return { success: false, error: error?.message || String(error) };
  }
}

/** App-wide clear: every profile, every Google and web session, the synced
 * account data and the LomaTunes login. Separate from the per-profile
 * clear above, which touches only the active profile. */
export async function clearAppData() {
  try {
    const snapshot = await loadProfiles().catch(() => null);
    const profileIds = snapshot?.profiles?.map(p => p.id) || [DEFAULT_PROFILE_ID];
    const userId = await getUserId().catch(() => null);
    const cloud = await clearCloudUserData(userId);
    if (cloud.success === false) {
      return { success: false, error: `Não foi possível apagar os dados da conta: ${cloud.error}` };
    }
    for (const id of profileIds) {
      await youtubeAuthSetProfile(id).catch(() => null);
      await youtubeAuthClearAll().catch(() => null);
    await clearWebSessionConsent().catch(() => {});
    }
    await youtubeAuthSetProfile(DEFAULT_PROFILE_ID).catch(() => null);
    notifyYouTubeAccountChanged({ signedIn: false });
    await logoutUser().catch(() => null);
    // Every offline file goes with the app data (no profile registry
    // survives to reference one). Sweep before the keys so a failure
    // can be retried with the registries still readable.
    const sweep = await deleteUnreferencedOfflineFiles([]);
    if (!sweep.success) {
      return { success: false, error: 'Não foi possível apagar os downloads offline. Tente de novo.' };
    }
    const keys = typeof AsyncStorage.getAllKeys === 'function'
      ? await AsyncStorage.getAllKeys() : [];
    const dataKeys = keys.filter(key =>
      DATA_KEY_PREFIXES.some(prefix => String(key).startsWith(prefix))
      || String(key).startsWith('firebase:'));
    if (dataKeys.length && typeof AsyncStorage.multiRemove === 'function') {
      await AsyncStorage.multiRemove(dataKeys);
    } else {
      for (const key of dataKeys) await AsyncStorage.removeItem(key);
    }
    resetProfilesMemory();
    resetRecommendationProfileMemory();
    resetMusicPreferencesMemory();
    resetOfflineMemory();
    clearSearchCache();
    clearAudioSourceCache();
    const cache = await clearAllCache();
    return { success: true, removed: dataKeys.length + (cloud.removed || 0) + (cache.removed || 0),
             removedKeys: dataKeys.length, cloudRemoved: cloud.removed || 0 };
  } catch (error) {
    return { success: false, error: error?.message || String(error) };
  }
}

export default { clearAllCache, clearProfileData, clearAppData, deleteProfile };
