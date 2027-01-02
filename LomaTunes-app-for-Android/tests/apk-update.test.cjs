// Android Verificar atualizações (Davi 2027-01-01): manifest
// from the fixed GitHub branch, variant never crosses, hash and
// exact file name required, decision shape feeds the same Home
// pop-up policy as Windows (Atualizar depois dismisses only
// that opening).
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const HASH = 'a'.repeat(64);

function manifest(overrides = {}) {
  return {
    format: 1,
    variant: 'testing',
    version: '1.0.67',
    versionCode: 69,
    file: 'LomaTunes-v1.0.67-Testing.apk',
    sha256: HASH,
    size: 35 * 1024 * 1024,
    ...overrides,
  };
}

async function main() {
  const core = await import('../src/services/apkUpdateCore.js');
  const policy = await import('../src/services/updatePromptPolicy.js');
  const {decideApkUpdate, validateApkManifest, apkManifestUrl} = core;

  const installedTesting = {
    versionName: '1.0.66', versionCode: 68, testing: true,
  };

  // Newer Testing APK: update decision the pop-up understands.
  const decision = decideApkUpdate({
    installed: installedTesting, remoteManifest: manifest(),
  });
  assert.strictEqual(decision.kind, 'update');
  assert.strictEqual(decision.source, 'android-apk');
  assert.strictEqual(decision.remote.versionDisplay, '1.0.67Testing');
  assert.strictEqual(
    decision.remote.url,
    'https://raw.githubusercontent.com/Davixdsh/LomaTunes-app/'
      + 'apkupdate/LomaTunes-v1.0.67-Testing.apk');
  assert.strictEqual(
    policy.shouldShowUpdatePrompt(decision, ''), true);
  // Atualizar depois: hidden this opening, back on reopen.
  assert.strictEqual(
    policy.shouldShowUpdatePrompt(decision, '1.0.67Testing'), false);
  assert.strictEqual(
    policy.shouldShowUpdatePrompt(decision, ''), true);

  // Same or older versionCode: up to date, honest label.
  assert.strictEqual(decideApkUpdate({
    installed: {...installedTesting, versionCode: 69},
    remoteManifest: manifest(),
  }).kind, 'up-to-date');
  assert.strictEqual(decideApkUpdate({
    installed: {...installedTesting, versionCode: 70},
    remoteManifest: manifest(),
  }).kind, 'up-to-date');

  // Variant never crosses: Normal manifest on a Testing install
  // (and the reverse) is invalid, never an update.
  assert.strictEqual(decideApkUpdate({
    installed: installedTesting,
    remoteManifest: manifest({
      variant: 'normal', file: 'LomaTunes-v1.0.67.apk'}),
  }).kind, 'invalid');
  const normalDecision = decideApkUpdate({
    installed: {versionName: '1.0.66', versionCode: 68, testing: false},
    remoteManifest: manifest({
      variant: 'normal', file: 'LomaTunes-v1.0.67.apk'}),
  });
  assert.strictEqual(normalDecision.kind, 'update');
  assert.strictEqual(normalDecision.remote.versionDisplay, '1.0.67');
  assert.strictEqual(
    normalDecision.remote.label, 'Versão 1.0.67 do LomaTunes.');

  // Manifest validation: exact file name, hash, size, format.
  for (const bad of [
    manifest({file: 'LomaTunes-v1.0.67.apk'}),
    manifest({file: '../evil.apk'}),
    manifest({sha256: 'xyz'}),
    manifest({size: 0}),
    manifest({size: 300 * 1024 * 1024}),
    manifest({format: 2}),
    manifest({version: '1.0'}),
    manifest({versionCode: '69'}),
    null,
    'nope',
  ]) {
    assert.strictEqual(
      validateApkManifest(bad, 'testing').ok, false,
      JSON.stringify(bad));
  }
  assert.strictEqual(
    validateApkManifest(manifest(), 'testing').ok, true);

  // Manifest address is fixed per variant, never from the wire.
  assert.strictEqual(
    apkManifestUrl('testing'),
    'https://raw.githubusercontent.com/Davixdsh/LomaTunes-app/'
      + 'apkupdate/manifest-testing.json');
  assert.strictEqual(
    apkManifestUrl('normal'),
    'https://raw.githubusercontent.com/Davixdsh/LomaTunes-app/'
      + 'apkupdate/manifest-normal.json');

  // Wiring: native module registered, permission + provider in
  // the manifest, pop-up and Profile reach the Android service,
  // and the generator script publishes manifest + APK.
  const root = path.join(__dirname, '..');
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  assert.ok(read(
    'android/app/src/main/java/com/lomatunes/app/LomaTunesPackage.kt')
    .includes('LomaApkUpdateModule(reactContext)'));
  const androidManifest = read('android/app/src/main/AndroidManifest.xml');
  assert.ok(androidManifest.includes('REQUEST_INSTALL_PACKAGES'));
  assert.ok(androidManifest.includes('androidx.core.content.FileProvider'));
  assert.ok(androidManifest.includes('@xml/apk_update_paths'));
  const nativeModule = read(
    'android/app/src/main/java/com/lomatunes/app/LomaApkUpdateModule.kt');
  assert.ok(nativeModule.includes('canRequestPackageInstalls'));
  assert.ok(nativeModule.includes('ACTION_MANAGE_UNKNOWN_APP_SOURCES'));
  assert.ok(nativeModule.includes('MessageDigest.getInstance("SHA-256")'));
  assert.ok(read('src/components/UpdatePrompt.js')
    .includes('checkForApkUpdates'));
  assert.ok(read('src/screens/profile/ProfileActions.js')
    .includes('Verificar atualizações'));
  const script = read('apk-generate.sh');
  assert.ok(script.includes('manifest-$BUILD_VARIANT.json'));
  assert.ok(script.includes('HEAD:apkupdate'));
  assert.ok(script.includes('sha256sum "$APK_FILE"'));

  console.log('apk-update: all assertions passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
