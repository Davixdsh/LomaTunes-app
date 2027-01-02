/**
 * Clear disposable cache once for each installed Windows app version.
 *
 * Allowlist only: AsyncStorage also holds playlists, favorites/history
 * support data, account/session keys, settings, downloads, recommendation
 * profile and user-approved lyrics. Unknown keys are preserved by design.
 * The installer separately removes the physical audio_cache/video_cache
 * folders; this module removes their registry and the other cache records
 * that live inside the shared AsyncStorage database.
 */
const VERSION_MARKER_KEY = '@loma/windows-cache-cleared-version/v1';

const CACHE_KEYS = [
  // Lyrics fetched from providers. A lyric explicitly approved by the user
  // lives in music-preferences and is intentionally not listed here.
  '@loma_lyrics_cache_v1',
  '@loma_lyrics_cache_v2',
  '@loma_lyrics_cache_v3',
  // Track/artist identification derived from providers.
  '@loma_artist_identification_v2',
  // Registry for temporary downloaded audio/video cache files.
  '@loma_cache_registry_v1',
];

// Album covers are NOT disposable cache: a new version keeps them, and
// only the explicit "Limpar cache de capas" button removes them
// (coverCacheService, Davi 2026-12-17).
const PRESERVED_KEYS = ['@loma_cover_cache_v1'];

// No disposable-cache prefixes: '@loma/home-cache/v1/' is NOT cache
// despite the name -- musicService stores the per-profile playback
// history, most-played counts and Meu Mix there, so clearing it on
// every installed version erased the user's history (Davi
// 2026-12-26). It is user data and is preserved like playlists.
const CACHE_KEY_PREFIXES = [];

function isCacheKey(key) {
  if (PRESERVED_KEYS.includes(key)) return false;
  return CACHE_KEYS.includes(key) ||
    CACHE_KEY_PREFIXES.some(prefix => String(key).startsWith(prefix));
}

/**
 * The cache-clear key is the INSTALLER base version, never the
 * running hot-update number: a hot payload's identity carries
 * versionDisplay above the base (it counts up per publish), and
 * keying on it cleared disposable cache on every hot update
 * instead of once per installed build. baseVersionDisplay is
 * stamped from hotupdate.json in both the installer bundle and
 * every hot payload bundle, so it is stable across hot updates
 * of one installer and changes exactly when a new installer
 * lands. Legacy identities without it fall back to
 * versionDisplay (one clear, then the new identity takes over).
 */
function installerBaseVersion(identity, fallbackVersion) {
  if (identity && identity.testing === true) {
    if (typeof identity.baseVersionDisplay === 'string'
        && identity.baseVersionDisplay) {
      return identity.baseVersionDisplay;
    }
    if (typeof identity.versionDisplay === 'string'
        && identity.versionDisplay) {
      return identity.versionDisplay;
    }
  }
  return fallbackVersion;
}

async function clearCacheAfterInstall(storage, currentVersion) {
  const version = String(currentVersion || '').trim();
  if (!storage || !version) {
    return {cleared: false, version, removedKeys: 0, reason: 'missing-version'};
  }

  const previousVersion = await storage.getItem(VERSION_MARKER_KEY);
  if (previousVersion === version) {
    return {cleared: false, version, removedKeys: 0, reason: 'same-version'};
  }

  const allKeys = typeof storage.getAllKeys === 'function'
    ? await storage.getAllKeys()
    : [];
  const keys = [...new Set([
    ...CACHE_KEYS,
    ...(Array.isArray(allKeys) ? allKeys.filter(isCacheKey) : []),
  ])];

  if (typeof storage.multiRemove === 'function') {
    await storage.multiRemove(keys);
  } else {
    await Promise.all(keys.map(key => storage.removeItem(key)));
  }

  // Mark only after deletion succeeds. If storage fails, the next launch
  // retries instead of permanently keeping cache from the older version.
  await storage.setItem(VERSION_MARKER_KEY, version);
  return {
    cleared: true,
    version,
    previousVersion: previousVersion || null,
    removedKeys: keys.length,
  };
}

module.exports = {
  CACHE_KEYS,
  PRESERVED_KEYS,
  CACHE_KEY_PREFIXES,
  VERSION_MARKER_KEY,
  clearCacheAfterInstall,
  installerBaseVersion,
  isCacheKey,
};
