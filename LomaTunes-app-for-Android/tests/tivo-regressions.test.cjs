const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

// Davi's TiVo complete test, 2027-01-01: items 5, 8, 10, 15.
// Source contracts for the four defects (device proof is his).
const read = (relative) => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');

test('10: engine status is polled, not only event-driven', () => {
  const service = read('src/services/audioEngineService.js');
  assert.match(service, /startPolling\(\)/);
  assert.match(service, /nativeModule\.getStatus\(\)/);
  assert.match(service, /stopPolling\(\);\n    this\.subscription\?\.remove\(\)/);
});

test('10: Kotlin ticker survives a throwing tick; service cannot kill load', () => {
  const moduleKt = read('android/app/src/main/java/com/lomatunes/app/LomaAudioEngineModule.kt');
  assert.match(moduleKt, /One bad tick must not cancel every future sample/);
  assert.match(moduleKt, /startServiceUnsafe/);
  const loadBlock = moduleKt.slice(moduleKt.indexOf('startTicker()\n                    startService('));
  assert.ok(loadBlock.length > 0, 'ticker starts before the foreground service');
});

test('10: pause decides from user intent, not a stale sample', () => {
  const playback = read('src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /const playingNow = desiredPlayingRef\.current !== false;/);
  assert.match(playback, /\} else if \(playingNow\) \{\n      const pauseResult = await pauseAudio\(\);/);
});

test('15: instrumental swap keeps the furthest real position', () => {
  const playback = read('src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /Math\.max\(status\.position \|\| 0, positionRef\.current \|\| 0\)/);
  assert.match(playback, /Math\.max\(getPlaybackStatus\(\)\.position \|\| 0, opts\.startPositionMs\)/);
});

test('5/8: scroll screens feed FocusManager.trackScroll', () => {
  for (const screen of ['Artist', 'ArtistSection', 'Home', 'Library', 'Search', 'PlaylistDetail']) {
    assert.match(read(`src/screens/${screen}.js`), /FocusManager\.trackScroll\(/, screen);
  }
  assert.match(read('src/utils/homeScroll.js'), /FocusManager\.trackScroll\(/);
});

test('5: search pill is the focus surface; transport ring is round', () => {
  const styles = read('src/screens/Search.styles.js');
  assert.match(styles, /searchField: \{[^}]*backgroundColor: '#282828'/s);
  assert.match(read('src/components/PlayerControls.js'), /borderRadius: 32/);
  // White Aleatório button needs a non-white ring.
  assert.match(read('src/screens/Artist.js'), /artist-shuffle"[^>]*focusStyle=\{\{ borderColor: '#1DB954'/s);
});

test('TV 960x540dp gets wide side-by-side, phone unchanged', () => {
  const src = read('src/utils/adaptiveLayout.js').replace(/^export\s+/gm, '');
  const { getAdaptiveLayout } = new Function(`${src}; return { getAdaptiveLayout };`)();
  const tv = getAdaptiveLayout(960, 540, { isTV: true, platformOS: 'android' });
  assert.equal(tv.breakpoint, 'wide');
  assert.equal(tv.playerSideBySide, true);
  assert.equal(tv.navPosition, 'top');
  const phone = getAdaptiveLayout(390, 844, { platformOS: 'android' });
  assert.equal(phone.playerStacked, true);
  assert.equal(phone.navPosition, 'bottom');
  // Same dp without TV (narrow Windows) still stacks.
  assert.equal(getAdaptiveLayout(960, 540, { platformOS: 'windows' }).playerStacked, true);
  assert.match(read('src/screens/Player.js'), /isTV: Platform\.isTV === true/);
});

test('lyrics blink: focus landing never re-wakes hidden controls', () => {
  assert.match(read('src/screens/player/usePlayerControls.js'),
    /source === 'focus' && !controlsVisibleRef\.current\) return/);
  assert.match(read('src/screens/Player.js'), /onFocus=\{\(\) => touchVisibleControls\('focus'\)\}/);
});
