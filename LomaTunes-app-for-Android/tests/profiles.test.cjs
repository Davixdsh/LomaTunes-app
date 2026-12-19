const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const read = (relative) => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
const readWindows = (relative) => fs.readFileSync(
  path.join(__dirname, '..', '..', 'LomaTunes-app-for-Windows', relative), 'utf8');

// Load profileService without a bundler (same pattern as cover-cache).
function loadProfileService(storage) {
  const source = read('src/services/profileService.js')
    .replace(/^import[\s\S]*?;\n/gm, '')
    .replace(/export default \{[\s\S]*?\};?\s*$/, '')
    .replace(/^export\s+/gm, '');
  return new Function(
    'AsyncStorage',
    `${source}; return { DEFAULT_PROFILE_ID, loadProfiles, getProfilesSnapshot, getActiveProfileId, isDefaultProfile, profileScopedKey, profileScopedScope, setActiveProfile, createProfile, updateActiveProfileIdentity };`,
  )(storage);
}

function fakeStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    async getItem(key) { return values.has(key) ? values.get(key) : null; },
    async setItem(key, value) { values.set(key, value); },
    async removeItem(key) { values.delete(key); },
  };
}

test('single profile by default, legacy keys untouched', async () => {
  const svc = loadProfileService(fakeStorage());
  const snapshot = await svc.loadProfiles();
  assert.equal(snapshot.profiles.length, 1);
  assert.equal(snapshot.activeId, 'principal');
  assert.equal(svc.profileScopedKey('@loma_user_id'), '@loma_user_id');
  assert.equal(svc.profileScopedScope('guest'), 'guest');
});

test('new profile is isolated and starts signed out', async () => {
  const storage = fakeStorage();
  const svc = loadProfileService(storage);
  await svc.loadProfiles();
  const created = await svc.createProfile('Maria');
  assert.equal(svc.getActiveProfileId(), created.id);
  assert.equal(svc.isDefaultProfile(), false);
  // User-data keys and scopes move to the profile namespace.
  assert.equal(svc.profileScopedKey('@loma_user_id'), `@loma_user_id::profile:${created.id}`);
  assert.equal(svc.profileScopedScope('guest'), `profile:${created.id}:guest`);
  // Registry persisted with both profiles for the picker.
  const registry = JSON.parse(storage.values.get('@loma_profiles_v1'));
  assert.equal(registry.profiles.length, 2);
  assert.equal(registry.profiles[1].name, 'Maria');
  assert.equal(registry.profiles[1].avatarUrl, '');
  // Switching back restores the legacy namespace exactly.
  await svc.setActiveProfile('principal');
  assert.equal(svc.profileScopedKey('@loma_user_id'), '@loma_user_id');
});

test('identity snapshot feeds picker photo and name', async () => {
  const svc = loadProfileService(fakeStorage());
  await svc.loadProfiles();
  await svc.updateActiveProfileIdentity({ name: 'Davi', avatarUrl: 'https://example.com/a.jpg' });
  const active = svc.getProfilesSnapshot().active;
  assert.equal(active.name, 'Davi');
  assert.equal(active.avatarUrl, 'https://example.com/a.jpg');
  // An empty status read never blanks a known identity.
  await svc.updateActiveProfileIdentity({ name: '', avatarUrl: '' });
  assert.equal(svc.getProfilesSnapshot().active.name, 'Davi');
});

test('picker gate, add-profile entry and per-profile Google session are wired', () => {
  const picker = read('src/screens/ProfilePicker.js');
  assert.match(picker, /Quem está ouvindo\?/);
  assert.match(picker, /Adicionar perfil/);
  assert.match(picker, /avatarUrl/);

  for (const app of [read('App.js'), readWindows('src/App.js')]) {
    // Two or more profiles ask first; one opens straight on Home.
    assert.match(app, /chosen: snapshot\.profiles\.length < 2/);
    assert.match(app, /ProfilePickerScreen/);
    assert.match(app, /youtubeAuthSetProfile\(snapshot\.activeId\)/);
    // Switching remounts the navigator so data reloads per profile.
    assert.match(app, /<AppNavigator key=\{profileGate\.activeId/);
  }

  const actions = read('src/screens/profile/ProfileActions.js');
  const loginAt = actions.indexOf('Fazer Login');
  const addAt = actions.indexOf('Adicionar perfil');
  assert.ok(loginAt >= 0 && addAt > loginAt, 'Adicionar perfil below login');

  // Python keeps one Google session file per profile; the default
  // profile keeps the legacy file names.
  const auth = read('python/ytdlp/auth.py');
  assert.match(auth, /def set_profile\(profile_id\)/);
  assert.match(auth, /youtube-oauth\{_profile_suffix\(\)\}\.bin/);
  assert.match(auth, /youtube-session\{_profile_suffix\(\)\}\.bin/);
  assert.match(read('python/ytdlp/main.py'), /youtube_auth_set_profile/);
  assert.match(readWindows('python/ytdlp/auth.py'), /def set_profile\(profile_id\)/);

  // Isolation wiring in the data services.
  assert.match(read('src/services/playlistStore.js'), /profileScopedScope/);
  assert.match(read('src/services/musicPreferencesService.js'), /profileScopedScope/);
  assert.match(read('src/services/youtubeHistoryService.js'), /profileScopedKey\(KEY\)/);
  assert.match(read('src/services/offlineService.js'), /profileScopedKey\(STORAGE_KEY\)/);
});

test('disposable caches are shared between profiles, identity is Google-first', () => {
  // Lyrics/cover/media caches carry no profile namespace: a lyric,
  // cover or media file fetched under one profile serves the others.
  assert.match(read('src/services/lyricsService.js'),
    /const STORAGE_KEY = '@loma_lyrics_cache_v2';/);
  assert.doesNotMatch(read('src/services/lyricsService.js'), /profileScopedKey/);
  assert.match(read('src/services/coverCacheService.js'),
    /COVER_CACHE_KEY = '@loma_cover_cache_v1'/);
  assert.doesNotMatch(read('src/services/coverCacheService.js'), /profileScopedKey/);
  assert.match(read('src/services/cacheMaintenanceService.js'),
    /const REGISTRY_KEY = '@loma_cache_registry_v1';/);
  assert.doesNotMatch(read('src/services/cacheMaintenanceService.js'), /profileScopedKey/);
  // Native media folders are one shared audio_cache/video_cache.
  const kotlin = read('android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt');
  assert.match(kotlin, /File\(context\.filesDir, "audio_cache"\)/);
  assert.match(kotlin, /File\(context\.filesDir, "video_cache"\)/);
  assert.doesNotMatch(kotlin, /audio_cache.*profile|profile.*audio_cache/i);

  // Connected Google name/photo win over the LomaTunes login in the
  // profile header, and switching profile swaps the Python session
  // before remounting so no screen reads the previous account.
  const header = read('src/screens/profile/ProfileHeader.js');
  assert.match(header, /ytAccount\?\.signedIn \? ytAccount\?\.avatarUrl/);
  assert.ok(header.indexOf('ytAccount?.avatarUrl') < header.indexOf('user?.photoURL'));
  assert.ok(header.indexOf('ytAccount?.accountName') < header.indexOf('user?.displayName'));
  for (const app of [read('App.js'), readWindows('src/App.js')]) {
    assert.match(app, /onProfileChange\(async/);
    assert.match(app, /await youtubeAuthSetProfile\(snapshot\.activeId\)/);
  }
});
