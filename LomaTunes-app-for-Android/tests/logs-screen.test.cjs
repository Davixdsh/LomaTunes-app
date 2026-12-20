const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const read = (relative) => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
const readWindows = (relative) => fs.readFileSync(
  path.join(__dirname, '..', '..', 'LomaTunes-app-for-Windows', relative), 'utf8');
const readShared = (relative) => fs.readFileSync(
  path.join(__dirname, '..', '..', 'shared', relative), 'utf8');

test('logs are a button below About opening their own screen, not a giant Profile section', () => {
  const profile = read('src/screens/Profile.js');
  assert.ok(!profile.includes('ProfileDiagnostics'), 'Profile must not render diagnostics inline');
  const about = profile.indexOf('Sobre o LomaTunes');
  const button = profile.indexOf("navigation.navigate('Logs')");
  assert.ok(about >= 0 && button > about, 'logs button sits below About');
  assert.ok(profile.includes('Diagnóstico e Logs'));
  const logs = read('src/screens/Logs.js');
  assert.ok(logs.includes('ProfileDiagnostics'));
  assert.ok(logs.includes('navigation.goBack()'));
});

test('Logs route is registered on Android and Windows', () => {
  assert.ok(read('App.js').includes('name="Logs"'));
  assert.ok(read('App.js').includes("from './src/screens/Logs'"));
  assert.ok(readWindows('src/App.js').includes('name="Logs"'));
  assert.ok(readWindows('src/App.js').includes('src/screens/Logs'));
});

test('clearing logs confirms inline, not via Alert (unreliable on Windows)', () => {
  const diagnostics = read('src/screens/profile/ProfileDiagnostics.js');
  assert.ok(!/^\s*Alert,/m.test(diagnostics), 'Alert is not imported');
  assert.ok(diagnostics.includes('logs-clear-confirm'));
});

test('Android parity: alternate-client extraction rotation reaches Python', () => {
  assert.ok(read('src/native/YtDlpBridge.js').includes('getAudioStreamWithOptions'));
  const kotlin = read('android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt');
  assert.ok(kotlin.includes('fun getAudioStreamWithOptions'));
  assert.ok(kotlin.includes('"alternateClient" to alternateClient'));
  // One shared Python source: Chaquopy reads shared/python and the
  // Windows prepare script copies that same tree to python-app.
  assert.ok(readShared('python/ytdlp/main.py').includes('def request_json('));
  assert.ok(read('android/app/build.gradle').includes('"../../../shared/python"'));
  assert.ok(readWindows('scripts/prepare-python-runtime.ps1')
    .includes('Copy-Item "$PSScriptRoot\\..\\..\\shared\\python" $appDir'));
});

test('Android parity: local APK script generates the Google login client config', () => {
  const script = read('apk-generate.sh');
  assert.ok(script.includes('LOMATUNES_GOOGLE_CLIENT_ID'));
  assert.ok(script.includes('../shared/python/ytdlp/oauth-client.json'));
});
