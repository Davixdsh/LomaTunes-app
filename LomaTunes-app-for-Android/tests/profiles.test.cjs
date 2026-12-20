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
    `${source}; return { DEFAULT_PROFILE_ID, loadProfiles, getProfilesSnapshot, getActiveProfileId, isDefaultProfile, profileScopedKey, profileScopedScope, setActiveProfile, createProfile, updateActiveProfileIdentity, clearActiveProfileIdentity, clearActiveProfileOAuthIdentity, updateActiveProfileWebIdentity, clearActiveProfileWebIdentity, removeProfile, renameProfile, profileScopedKeyFor };`,
  )(storage);
}

function fakeStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    async getItem(key) { return values.has(key) ? values.get(key) : null; },
    async setItem(key, value) { values.set(key, value); },
    async removeItem(key) { values.delete(key); },
    async getAllKeys() { return [...values.keys()]; },
    async multiRemove(keys) { for (const key of keys) values.delete(key); },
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
  await svc.updateActiveProfileIdentity({ name: 'Real Channel', avatarUrl: 'https://example.com/a.jpg' });
  const active = svc.getProfilesSnapshot().active;
  assert.equal(active.name, 'Real Channel');
  assert.equal(active.avatarUrl, 'https://example.com/a.jpg');
  // An empty status refresh never blanks a verified identity...
  await svc.updateActiveProfileIdentity({ name: '', avatarUrl: '' });
  assert.equal(svc.getProfilesSnapshot().active.name, 'Real Channel');
  assert.equal(svc.getProfilesSnapshot().active.avatarUrl, 'https://example.com/a.jpg');
  // ...but an authoritative sync (new login reporting no identity)
  // drops the previous account's snapshot back to the local name.
  await svc.updateActiveProfileIdentity(
    { name: '', avatarUrl: '' }, { authoritative: true });
  assert.equal(svc.getProfilesSnapshot().active.name, 'Principal');
  assert.equal(svc.getProfilesSnapshot().active.avatarUrl, '');
});

test('legacy unverified identity snapshot is migrated away, profile kept', async () => {
  // Registry written before identity provenance existed: the default
  // profile carries a snapshot name/photo that may be another
  // login's. It must not survive as the profile identity, while the
  // profile itself (and a user-chosen name on another profile) stays.
  const storage = fakeStorage({
    '@loma_profiles_v1': JSON.stringify({
      profiles: [
        { id: 'principal', name: 'Wrong Name', avatarUrl: 'https://example.com/wrong.jpg', createdAt: 0 },
        { id: 'p2', name: 'Maria', avatarUrl: 'https://example.com/wrong2.jpg', createdAt: 1 },
      ],
      activeId: 'principal',
    }),
  });
  const svc = loadProfileService(storage);
  const snapshot = await svc.loadProfiles();
  assert.equal(snapshot.profiles.length, 2);
  assert.equal(snapshot.profiles[0].name, 'Principal');
  assert.equal(snapshot.profiles[0].avatarUrl, '');
  assert.equal(snapshot.profiles[1].name, 'Maria');
  assert.equal(snapshot.profiles[1].avatarUrl, '');
});

test('sign-out clears Google identity but keeps local profile name', async () => {
  const svc = loadProfileService(fakeStorage());
  await svc.loadProfiles();
  const created = await svc.createProfile('Maria');
  await svc.updateActiveProfileIdentity(
    { name: 'Real Channel', avatarUrl: 'https://example.com/a.jpg' });
  assert.equal(svc.getProfilesSnapshot().active.name, 'Real Channel');
  await svc.clearActiveProfileIdentity();
  const active = svc.getProfilesSnapshot().active;
  assert.equal(active.id, created.id);
  assert.equal(active.name, 'Maria');
  assert.equal(active.avatarUrl, '');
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
  // Scope resolution lives in the playlistStore storage sibling.
  assert.match(read('src/services/playlistStore.js') + read('src/services/playlistStoreStorage.js'), /profileScopedScope/);
  assert.match(read('src/services/musicPreferencesService.js'), /profileScopedScope/);
  assert.match(read('src/services/youtubeHistoryService.js'), /profileScopedKey\(KEY\)/);
  assert.match(read('src/services/offlineService.js'), /profileScopedKey\(STORAGE_KEY\)/);
});

test('disposable caches are shared between profiles, identity is Google-first', () => {
  // Lyrics/cover/media caches carry no profile namespace: a lyric,
  // cover or media file fetched under one profile serves the others.
  // The lyrics cache key lives in the lyricsCache sibling.
  const lyrics = read('src/services/lyricsService.js') + read('src/services/lyricsCache.js');
  assert.match(lyrics, /const STORAGE_KEY = '@loma_lyrics_cache_v2';/);
  assert.doesNotMatch(lyrics, /profileScopedKey/);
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

  // Connected Google identity wins outright in the profile header:
  // with no real account name/photo yet it shows a neutral connected
  // label, never the LomaTunes (Firebase) login's name/photo -- that
  // fallback is what displayed another login's name as the Google
  // account's. Same rule on the Profile tab.
  const header = read('src/screens/profile/ProfileHeader.js');
  assert.match(header, /ytConnected \? \(ytAccount\?\.avatarUrl \|\| ''\) : \(user\?\.photoURL/);
  assert.match(header, /ytAccount\?\.accountName \|\| 'Conta do YouTube'/);
  assert.doesNotMatch(header, /accountName[^\n]*\|\| user\?\.displayName/);
  const bar = read('src/components/TopTabBar.js');
  assert.match(bar, /ytConnected \? \(ytAccount\?\.avatarUrl/);
  assert.doesNotMatch(bar, /user\?\.photoURL \|\| yt/);
  // Login sync is authoritative and sign-out clears the snapshot.
  const auth = read('src/screens/AuthScreen.js');
  assert.match(auth, /authoritative: true/);
  assert.match(auth, /clearActiveProfileOAuthIdentity\(\)/);
  for (const app of [read('App.js'), readWindows('src/App.js')]) {
    assert.match(app, /onProfileChange\(async/);
    assert.match(app, /await youtubeAuthSetProfile\(snapshot\.activeId\)/);
  }
});

test('profile removal: default refused, other kept, active falls back', async () => {
  const storage = fakeStorage();
  const svc = loadProfileService(storage);
  await svc.loadProfiles();
  const maria = await svc.createProfile('Maria');
  const joao = await svc.createProfile('João');
  assert.equal(svc.getActiveProfileId(), joao.id);
  // The default profile can never be removed.
  assert.equal((await svc.removeProfile('principal')).success, false);
  assert.equal(svc.getProfilesSnapshot().profiles.length, 3);
  // Removing a non-active profile keeps the active one and the rest.
  const removedMaria = await svc.removeProfile(maria.id);
  assert.equal(removedMaria.success, true);
  assert.equal(removedMaria.wasActive, false);
  assert.equal(svc.getActiveProfileId(), joao.id);
  assert.deepEqual(
    svc.getProfilesSnapshot().profiles.map(p => p.id), ['principal', joao.id]);
  // Removing the active profile returns to the default one, and the
  // persisted registry no longer lists it (picker gate: one profile).
  const removedJoao = await svc.removeProfile(joao.id);
  assert.equal(removedJoao.success, true);
  assert.equal(removedJoao.wasActive, true);
  assert.equal(svc.getActiveProfileId(), 'principal');
  const registry = JSON.parse(storage.values.get('@loma_profiles_v1'));
  assert.equal(registry.profiles.length, 1);
  assert.equal(registry.activeId, 'principal');
  // Namespaced key helper targets a specific profile.
  assert.equal(svc.profileScopedKeyFor('p9', '@loma_user_id'),
    '@loma_user_id::profile:p9');
  assert.equal(svc.profileScopedKeyFor('principal', '@loma_user_id'),
    '@loma_user_id');
});

test('delete profile UI and data wiring', () => {
  const picker = read('src/screens/ProfilePicker.js');
  // Three dots on every profile, opening the menu without
  // choosing/entering that profile. Delete is non-default only.
  assert.match(picker, /menuFor\.id !== DEFAULT_PROFILE_ID/);
  assert.doesNotMatch(picker, /profile\.id !== DEFAULT_PROFILE_ID/);
  assert.match(picker, /Opções do perfil/);
  assert.match(picker, /⋮/);
  const dotsAt = picker.indexOf('profile-picker-options-');
  const dotsBlock = picker.slice(dotsAt, dotsAt + 700);
  assert.match(dotsBlock, /setMenuFor\(profile\)/);
  assert.doesNotMatch(dotsBlock, /choose\(profile\.id\)/);
  // Menu offers Excluir perfil; confirmation is explicit, scoped to
  // that profile only, irreversible, and cancel deletes nothing.
  assert.match(picker, /Excluir perfil/);
  assert.match(picker, /Só os dados deste perfil/);
  assert.match(picker, /Não dá para desfazer/);
  assert.match(picker, /profile-picker-delete-cancel/);
  assert.match(picker, /deleteProfile\(profile\.id\)/);

  const data = read('src/services/dataManagementService.js');
  const start = data.indexOf('export async function deleteProfile');
  const end = data.indexOf('/** App-wide clear:');
  const body = data.slice(start, end);
  assert.ok(start >= 0 && end > start);
  // Default refused; sessions cleared for the target only, Python
  // pointed back (default when the active one was deleted).
  assert.match(body, /profileId === DEFAULT_PROFILE_ID/);
  assert.match(body, /youtubeAuthSetProfile\(profileId\)/);
  assert.match(body, /youtubeAuthClearAll\(\)/);
  assert.match(body, /wasActive \? DEFAULT_PROFILE_ID : previousActiveId/);
  // Only the target's namespaced keys; shared caches are not cleared.
  assert.match(body, /belongsToTarget/);
  assert.doesNotMatch(body, /clearAllCache|clearLyricsCache|clearCoverCache/);
  // Offline files only when no remaining profile references them.
  assert.match(body, /referenced\.has\(path\)/);
  assert.match(body, /deleteOfflineFiles\(onlyTarget\)/);
  // Partial failure keeps the profile and reports honestly.
  assert.match(body, /O perfil continua na lista/);
  assert.match(body, /removeProfile\(profileId\)/);
  // Extra profiles never synced: no cloud deletion in this path.
  assert.doesNotMatch(body, /clearCloudUserData/);

  // Offline file deletion exists on both bridges and both Python
  // copies, restricted to the app offline directory.
  assert.match(read('src/native/YtDlpBridge.js'), /deleteOfflineFiles/);
  assert.match(readWindows('src/adapters/YtDlpBridge.windows.js'),
    /offline_delete_files/);
  for (const download of [read('python/ytdlp/download.py'),
    readWindows('python/ytdlp/download.py')]) {
    assert.match(download, /def delete_offline_files/);
    assert.match(download, /parent != "offline"/);
  }
  assert.match(read('python/ytdlp/main.py'), /offline_delete_files/);
  assert.match(readWindows('python/ytdlp/main.py'), /offline_delete_files/);
  assert.match(
    read('android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt'),
    /fun deleteOfflineFiles/);
});

test('rename: manual name preserved, YouTube name by choice, photo per profile', async () => {
  const storage = fakeStorage();
  const svc = loadProfileService(storage);
  await svc.loadProfiles();
  // Empty name refused; default profile can be renamed.
  assert.equal((await svc.renameProfile('principal', '   ')).success, false);
  assert.equal((await svc.renameProfile('principal', 'Davi')).success, true);
  assert.equal(svc.getProfilesSnapshot().active.name, 'Davi');
  // Connected YouTube identity arrives: photo becomes the cover and
  // the account name is snapshotted, but the manual name stays.
  await svc.updateActiveProfileIdentity(
    { name: 'Real Channel', avatarUrl: 'https://example.com/yt.jpg' });
  let active = svc.getProfilesSnapshot().active;
  assert.equal(active.name, 'Davi');
  assert.equal(active.accountName, 'Real Channel');
  assert.equal(active.avatarUrl, 'https://example.com/yt.jpg');
  // A later account read still does not overwrite the manual name.
  await svc.updateActiveProfileIdentity(
    { name: 'Real Channel 2', avatarUrl: 'https://example.com/yt2.jpg' });
  active = svc.getProfilesSnapshot().active;
  assert.equal(active.name, 'Davi');
  assert.equal(active.accountName, 'Real Channel 2');
  // Explicit choice switches to the YouTube name...
  await svc.renameProfile('principal', 'Real Channel 2', { fromYouTube: true });
  active = svc.getProfilesSnapshot().active;
  assert.equal(active.name, 'Real Channel 2');
  assert.equal(active.nameEdited, false);
  // ...and disconnecting drops back to the local name, photo gone.
  await svc.clearActiveProfileOAuthIdentity();
  active = svc.getProfilesSnapshot().active;
  assert.equal(active.name, 'Davi');
  assert.equal(active.avatarUrl, '');
  assert.equal(active.accountName, '');
  // Another profile never inherits this profile's photo or name.
  const maria = await svc.createProfile('Maria');
  assert.equal(svc.getProfilesSnapshot().active.avatarUrl, '');
  assert.equal(svc.getProfilesSnapshot().active.name, 'Maria');
  await svc.renameProfile(maria.id, 'Maria Clara');
  assert.equal(svc.getProfilesSnapshot().active.name, 'Maria Clara');
  const registry = JSON.parse(storage.values.get('@loma_profiles_v1'));
  assert.equal(registry.profiles[1].name, 'Maria Clara');
  assert.equal(registry.profiles[1].nameEdited, true);
});

test('picker menu: edit name for all, delete only non-default, cover is YouTube photo', () => {
  const picker = read('src/screens/ProfilePicker.js');
  assert.match(picker, /Editar nome/);
  assert.match(picker, /profile-picker-edit-name/);
  assert.match(picker, /profile-picker-save-name/);
  assert.match(picker, /profile-picker-edit-cancel/);
  assert.match(picker, /Usar nome do YouTube/);
  assert.match(picker, /renameProfile\(profile\.id, name, \{ fromYouTube \}\)/);
  // Manual name wins in display; cover is the connected account photo
  // (OAuth avatar first, then web-session avatar), else the initial.
  assert.match(picker, /profile\.nameEdited \|\| profile\.googleName/);
  assert.match(picker, /profile\.avatarUrl \|\| profile\.webAvatar/);
  // Delete option sits inside the non-default condition.
  const menuAt = picker.indexOf('profile-picker-edit-name');
  const deleteAt = picker.indexOf('profile-picker-delete"');
  const condAt = picker.indexOf('menuFor.id !== DEFAULT_PROFILE_ID');
  assert.ok(menuAt >= 0 && condAt > menuAt && deleteAt > condAt);
});
