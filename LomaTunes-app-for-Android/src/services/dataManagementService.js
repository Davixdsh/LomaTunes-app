/**
 * Data/cache management (Profile > Gerenciamento de dados e cache).
 *
 * Cache = disposable: lyrics, media files, covers. Clearing it never
 * touches user data. Data = local app data (playlists, favorites,
 * history/recommendation profile, preferences, offline registry,
 * diagnostics) plus every cache. Connected accounts (LomaTunes /
 * Google) stay signed in; only what is stored locally for them here
 * is removed.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { clearLyricsCache } from './lyricsService';
import { clearMediaCache } from './cacheMaintenanceService';
import { clearCoverCache } from './coverCacheService';
import { getActiveProfileId, DEFAULT_PROFILE_ID } from './profileService';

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

export async function clearAppData() {
  let removedKeys = 0;
  try {
    const keys = typeof AsyncStorage.getAllKeys === 'function'
      ? await AsyncStorage.getAllKeys() : [];
    // Only the active profile's data goes: the profile registry and
    // other profiles' namespaced keys (and their scoped playlist /
    // preference records) stay untouched.
    const activeId = getActiveProfileId();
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
  const cache = await clearAllCache();
  return { success: true, removed: removedKeys + (cache.removed || 0), removedKeys };
}

export default { clearAllCache, clearAppData };
