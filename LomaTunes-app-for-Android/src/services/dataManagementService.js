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
import { clearMediaCache } from './cacheMaintenanceService';
import { clearCoverCache } from './coverCacheService';
import { getActiveProfileId, DEFAULT_PROFILE_ID, clearActiveProfileIdentity, loadProfiles, resetProfilesMemory } from './profileService';
import { getUserId, logoutUser } from './userService';
import { clearCloudUserData } from './musicService';
import { resetRecommendationProfileMemory } from './recommendationProfileService';
import { resetMusicPreferencesMemory } from './musicPreferencesService';
import { resetOfflineMemory } from './offlineService';
import { clearSearchCache } from './searchService';
import { youtubeAuthClearAll, youtubeAuthSetProfile } from '../native/YtDlpBridge';
import { clearWebSessionConsent } from './youtubeWebSessionService';
import { notifyYouTubeAccountChanged } from './youtubeAccountService';

export async function clearAllCache() {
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
  const cache = await clearAllCache();
  return { success: true, removed: removedKeys + cloudRemoved + (cache.removed || 0), removedKeys, cloudRemoved };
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
    const cache = await clearAllCache();
    return { success: true, removed: dataKeys.length + (cloud.removed || 0) + (cache.removed || 0),
             removedKeys: dataKeys.length, cloudRemoved: cloud.removed || 0 };
  } catch (error) {
    return { success: false, error: error?.message || String(error) };
  }
}

export default { clearAllCache, clearProfileData, clearAppData };
