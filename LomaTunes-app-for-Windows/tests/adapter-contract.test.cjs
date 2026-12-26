// Contract test: Windows adapter must expose the same exports as Android's
// YtDlpBridge.js, so shared services import either unchanged.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

function exportsOf(file) {
  const src = fs.readFileSync(file, 'utf8');
  const names = new Set();
  for (const m of src.matchAll(/export (?:async function|function|const) (\w+)/g)) names.add(m[1]);
  return names;
}
test('windows adapter covers android bridge exports', () => {
  const android = exportsOf(path.join(__dirname, '../../LomaTunes-app-for-Android/src/native/YtDlpBridge.js'));
  const windows = exportsOf(path.join(__dirname, '../src/adapters/YtDlpBridge.windows.js'));
  const missing = [...android].filter(n => !windows.has(n));
  assert.deepStrictEqual(missing, [], `missing: ${missing}`);
});
test('metro pins single react and maps expo-av', () => {
  const cfg = require('../metro.config.js');
  assert.ok(cfg.watchFolders.some(p => p.endsWith('LomaTunes-app-for-Android')));
  assert.ok(cfg.resolver.extraNodeModules.react.includes('LomaTunes-app-for-Windows'));
  assert.ok(cfg.resolver.extraNodeModules['expo-av'].endsWith('expo-av.windows.js'));
});
test('every metro-redirected windows adapter covers shared exports', () => {
  const pairs = [
    ['src/native/YtDlpBridge.js', 'src/adapters/YtDlpBridge.windows.js'],
    ['src/utils/streamMetadata.js', 'src/adapters/streamMetadata.windows.js'],
    ['src/screens/player/usePlayerControls.js', 'src/adapters/usePlayerControls.windows.js'],
    ['src/screens/player/PlayerAudioView.js', 'src/adapters/PlayerAudioView.windows.js'],
    ['src/screens/player/PlayerVideoView.js', 'src/adapters/PlayerVideoView.windows.js'],
    ['src/utils/homeScroll.js', 'src/adapters/homeScroll.windows.js'],
    ['src/services/hotUpdateService.js', 'src/adapters/hotUpdate.windows.js'],
    ['src/services/audioEngineService.js', 'src/adapters/audioEngine.windows.js'],
    ['src/screens/profile/useProfileData.js', 'src/adapters/useProfileData.windows.js'],
  ];
  const withDefault = (file) => {
    const names = exportsOf(file);
    if (fs.readFileSync(file, 'utf8').includes('export default')) names.add('default');
    return names;
  };
  for (const [androidRel, windowsRel] of pairs) {
    const android = withDefault(path.join(__dirname, '../../LomaTunes-app-for-Android', androidRel));
    const windows = withDefault(path.join(__dirname, '..', windowsRel));
    const missing = [...android].filter(n => !windows.has(n));
    assert.deepStrictEqual(missing, [], `${windowsRel} missing: ${missing}`);
  }
});
