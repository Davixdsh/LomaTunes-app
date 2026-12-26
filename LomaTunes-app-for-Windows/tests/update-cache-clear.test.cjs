// Installing a new Windows version clears disposable cache, never user data.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  VERSION_MARKER_KEY,
  clearCacheAfterInstall,
  isCacheKey,
} = require('../src/services/updateCacheClear.cjs');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

function fakeStorage(initial) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    async getItem(key) { return values.has(key) ? values.get(key) : null; },
    async setItem(key, value) { values.set(key, value); },
    async getAllKeys() { return [...values.keys()]; },
    async multiRemove(keys) { keys.forEach(key => values.delete(key)); },
  };
}

const USER_DATA = {
  '@loma/playlists/v1/guest/index': 'playlists',
  '@loma/music-preferences/v1/guest/track': 'favorites-and-approved-lyrics',
  '@loma/recommendation-profile/v1/guest': 'history-profile',
  '@loma_user_id': 'account-id',
  '@loma_user_data': 'account-data',
  '@lomatunes_downloads': 'downloads',
  '@unknown/legacy-session': 'session',
  '@unknown/future-user-data': 'preserve-unknown',
  // Album covers survive version updates; only the explicit
  // "Limpar cache de capas" button removes them.
  '@loma_cover_cache_v1': 'covers',
  // Playback history / most-played / Meu Mix per profile: user data
  // despite the home-cache name, never cleared on update.
  '@loma/home-cache/v1/history/usr_abc': 'history',
  '@loma/home-cache/v1/most-played/usr_abc': 'most-played',
  '@loma/home-cache/v1/my-mix/usr_abc::profile:extra1': 'my-mix',
};
const CACHE_DATA = {
  '@loma_lyrics_cache_v1': 'old-lyrics',
  '@loma_lyrics_cache_v2': 'lyrics',
  '@loma_artist_identification_v2': 'identification',
  '@loma_cache_registry_v1': 'media-registry',
};

test('new version clears allowlisted cache and preserves all user data', async () => {
  const storage = fakeStorage({...USER_DATA, ...CACHE_DATA});
  const result = await clearCacheAfterInstall(storage, '0.1.11');
  assert.equal(result.cleared, true);
  for (const key of Object.keys(CACHE_DATA)) {
    assert.equal(storage.values.has(key), false, key);
  }
  for (const [key, value] of Object.entries(USER_DATA)) {
    assert.equal(storage.values.get(key), value, key);
  }
  assert.equal(storage.values.get(VERSION_MARKER_KEY), '0.1.11');
});

test('same version does not clear again; next version does', async () => {
  const storage = fakeStorage({
    [VERSION_MARKER_KEY]: '0.1.11',
    '@loma_lyrics_cache_v2': 'fresh-lyrics',
  });
  assert.equal((await clearCacheAfterInstall(storage, '0.1.11')).cleared, false);
  assert.equal(storage.values.get('@loma_lyrics_cache_v2'), 'fresh-lyrics');
  assert.equal((await clearCacheAfterInstall(storage, '0.3.1')).cleared, true);
  assert.equal(storage.values.has('@loma_lyrics_cache_v2'), false);
});

test('failed deletion does not mark version, so next launch retries', async () => {
  const storage = fakeStorage({'@loma_lyrics_cache_v2': 'lyrics'});
  storage.multiRemove = async () => { throw new Error('storage unavailable'); };
  await assert.rejects(clearCacheAfterInstall(storage, '0.1.11'));
  assert.equal(storage.values.has(VERSION_MARKER_KEY), false);
});

test('cache classification never matches user-data prefixes', () => {
  for (const key of Object.keys(USER_DATA)) assert.equal(isCacheKey(key), false, key);
  for (const key of Object.keys(CACHE_DATA)) assert.equal(isCacheKey(key), true, key);
});

test('installer clears physical cache folders and preserves data directory', () => {
  const nsi = read('installer/LomaTunes.nsi');
  for (const folder of ['audio_cache', 'video_cache', 'cache']) {
    assert.ok(nsi.includes(`RMDir /r "$LOCALAPPDATA\\\${DATADIRNAME}\\${folder}"`), folder);
  }
  assert.match(nsi, /installed-version\.txt/);
  assert.doesNotMatch(nsi, /AsyncStorage\.db/);
});

test('app clears before screens mount and version is consistent', () => {
  const app = read('src/App.js');
  assert.match(app, /clearCacheAfterInstall\(AsyncStorage,/); assert.match(app, /installerBaseVersion\(appIdentity, appVersion\)/);
  assert.match(app, /!updateCacheReady/);
  assert.doesNotMatch(app, /firebaseReady/);
  assert.match(app, /Update cache clear:/);
  const version = JSON.parse(read('package.json')).version;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.match(read('installer/LomaTunes.nsi'), new RegExp(`!define VERSION "${version}"`));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
});
