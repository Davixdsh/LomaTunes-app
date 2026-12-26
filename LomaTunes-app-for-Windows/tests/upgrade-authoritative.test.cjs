const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('installer upgrade retires an applied hot bundle', () => {
  const native = read('LomaTunes-app-for-Windows/native/LomaTunesPlayer/HotUpdate.h');
  // Version gate: a hot bundle not newer than the installer never loads.
  assert.match(native, /MatchesInstalledAndNewer/);
  assert.match(native, /ParseVersionParts/);
  assert.match(native, /same version as the installer/);
  const nsi = read('LomaTunes-app-for-Windows/installer/LomaTunes.nsi');
  // Kill is confirmed before overwriting; hot current/previous dropped.
  assert.match(nsi, /tasklist \/FI "IMAGENAME eq/);
  assert.match(nsi, /hotupdate\\current/);
  assert.match(nsi, /hotupdate\\previous/);
});

test('defaults migration turns Crossfade and visual lead on once', () => {
  const svc = read('LomaTunes-app-for-Android/src/services/playerSettingsService.js');
  assert.match(svc, /PLAYER_SETTINGS_DEFAULTS_VERSION = 2/);
  assert.match(svc, /migrated && value != null/);
});

test('lyrics stay hidden while the three-dot menu is open', () => {
  const player = read('LomaTunes-app-for-Android/src/screens/Player.js');
  assert.match(player, /playerSettingsMenuVisible \|\| playerLyricsPickerOpen \? null/);
  assert.match(player, /playerSettingsMenuVisibleRef\.current = true/);
  assert.match(player, /playerSettingsMenuVisibleRef\.current = false/);
  for (const rel of [
    'LomaTunes-app-for-Android/src/screens/player/usePlayerControls.js',
    'LomaTunes-app-for-Windows/src/adapters/usePlayerControls.windows.js',
  ]) {
    assert.match(read(rel), /playerSettingsMenuVisibleRef\?\.current/, rel);
  }
});

test('home fallback does not start the recommendations TTL', () => {
  const home = read('LomaTunes-app-for-Android/src/screens/Home.js');
  assert.match(home, /const accountResult = meta\.source === 'web-music'/);
  assert.match(home, /hasTracks: accountResult/);
});

test('clip surface is transparent until frames and carries SMTC credit', () => {
  const view = read('LomaTunes-app-for-Windows/native/LomaTunesPlayer/LomaTunesVideoView.cpp');
  assert.match(view, /Color\{0, 0, 0, 0\}/);
  const engine = read('LomaTunes-app-for-Windows/native/LomaTunesPlayer/WebVideoEngine.cpp');
  assert.match(engine, /background:transparent/);
  assert.match(engine, /navigator\.mediaSession\.metadata/);
  assert.match(engine, /on LomaTunes/);
});

test('automix replans when analysis reaches EOF', () => {
  const api = read('shared/native/loma-audio-engine/src/PublicApi.cpp');
  assert.match(api, /curEof && !seenCurEof/);
  assert.match(api, /nextEof && !seenNextEof/);
});
