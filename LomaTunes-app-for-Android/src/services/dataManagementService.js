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
    const dataKeys = keys.filter(key =>
      DATA_KEY_PREFIXES.some(prefix => String(key).startsWith(prefix)));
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
