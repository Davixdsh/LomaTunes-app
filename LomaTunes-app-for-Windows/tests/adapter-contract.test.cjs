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
