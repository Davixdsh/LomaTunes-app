// Manual APK workflow (Davi 2027-01-01): only Davi triggers,
// by hand; signing key only from repository secrets; credit
// guard (timeout + cancel previous); publishes to the same
// apkupdate branch the Verificar atualizações reads.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const workflow = fs.readFileSync(
  path.join(__dirname, '..', '..', '.github', 'workflows',
    'lomatunes-apk.yml'),
  'utf8');
const gradle = fs.readFileSync(
  path.join(__dirname, '..', 'android', 'app', 'build.gradle'),
  'utf8');

// Manual only: no push / pull_request / schedule triggers.
assert.ok(workflow.includes('workflow_dispatch:'));
assert.ok(!/^\s{2}push:/m.test(workflow), 'no push trigger');
assert.ok(!/^\s{2}pull_request:/m.test(workflow), 'no PR trigger');
assert.ok(!/^\s{2}schedule:/m.test(workflow), 'no schedule');

// Only Davi's account can run it.
assert.ok(workflow.includes("github.actor == 'Davixdsh'"));

// Credit guard.
assert.ok(workflow.includes('timeout-minutes: 30'));
assert.ok(workflow.includes('cancel-in-progress: true'));

// Signing secrets: exact names, decoded outside the repo,
// values never echoed.
for (const name of [
  'LOMATUNES_ANDROID_KEYSTORE_BASE64',
  'LOMATUNES_ANDROID_KEYSTORE_PASSWORD',
  'LOMATUNES_ANDROID_KEY_ALIAS',
  'LOMATUNES_ANDROID_KEY_PASSWORD',
]) {
  assert.ok(workflow.includes(`secrets.${name}`), name);
}
assert.ok(workflow.includes('$RUNNER_TEMP/lomatunes-signing.keystore'));
assert.ok(!/echo[^"]*\$KEYSTORE_BASE64/.test(workflow));
assert.ok(!/echo[^"]*\$KEY_PASSWORD/.test(workflow));

// Gradle reads the key only from the environment and keeps
// the local debug.keystore path for apk-generate.sh.
assert.ok(gradle.includes(
  'System.getenv("LOMATUNES_ANDROID_KEYSTORE_PATH")'));
assert.ok(gradle.includes("storeFile file('debug.keystore')"));

// Variant flag and apkupdate publishing match apk-generate.sh.
assert.ok(workflow.includes('-PlomaAudioEngineTesting=true'));
assert.ok(workflow.includes('manifest-$VARIANT.json'));
assert.ok(workflow.includes('HEAD:apkupdate'));

console.log('apk-workflow.test.cjs OK');
