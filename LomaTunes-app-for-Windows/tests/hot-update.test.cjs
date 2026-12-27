const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const core = require('../src/services/hotUpdateCore.cjs');

const FP = 'a'.repeat(64);
const BASE_COMMIT = 'c'.repeat(40);
const identity = {
  testing: true, versionDisplay: '0.1.7Testing',
  baseVersionDisplay: '0.1.7Testing', baseCommit: BASE_COMMIT,
  nativeFingerprint: FP,
};
function manifest(files, extra = {}) {
  return {
    format: 1,
    versionDisplay: '0.1.8Testing',
    baseVersionDisplay: '0.1.7Testing',
    baseCommit: BASE_COMMIT,
    sourceCommit: 'abcdef1234567',
    nativeFingerprint: FP,
    files: Object.entries(files).map(([p, content]) => ({
      path: p,
      sha256: crypto.createHash('sha256').update(content).digest('hex'),
      size: Buffer.byteLength(content),
    })),
    ...extra,
  };
}
const baseFiles = {
  'Bundle/index.windows.bundle': 'bundle-v1',
  'python-app/ytdlp/main.py': 'main-v1',
  'python-app/ytdlp/search.py': 'search-v1',
};

test('hot update: sha256 matches node crypto (incl. unicode + large)', () => {
  for (const s of ['', 'abc', 'LomaTunes çãõ 🎵', 'x'.repeat(200000)]) {
    assert.equal(core.sha256Hex(s),
      crypto.createHash('sha256').update(s, 'utf8').digest('hex'));
  }
});

test('hot update: main app and Android are never eligible', () => {
  const remote = manifest(baseFiles);
  assert.equal(core.decideUpdate({
    identity: {testing: false}, localManifest: null, remoteManifest: remote,
  }).kind, 'unavailable');
  assert.equal(core.decideUpdate({
    identity: null, localManifest: null, remoteManifest: remote,
  }).kind, 'unavailable');
  // Android stub + Profile gate.
  const stub = read('LomaTunes-app-for-Android/src/services/hotUpdateService.js');
  assert.match(stub, /isHotUpdateAvailable\(\) \{ return false; \}/);
  const profile = read('LomaTunes-app-for-Android/src/screens/profile/ProfileActions.js');
  assert.match(profile, /isHotUpdateAvailable\(\) &&/);
  assert.match(profile, /Pegar arquivos do GitHub/);
  assert.match(profile, /Reverter atualização/);
  // Native gate: every action refused outside Testing identity.
  const native = read('LomaTunes-app-for-Windows/native/LomaTunesPlayer/HotUpdate.h');
  assert.match(native, /if \(!lomatunes_identity::IsTesting\(\)\) \{\s+return Result\(false/);
  assert.match(native, /PrepareBundleRoot[\s\S]*?if \(!lomatunes_identity::IsTesting\(\)\) return bundled;/);
  assert.match(native, /PythonAppOverride\(\) \{\s+if \(!lomatunes_identity::IsTesting\(\)\) return L"";/);
});

test('hot update: first apply downloads all, later only changed', () => {
  const v1 = manifest(baseFiles);
  const first = core.decideUpdate({
    identity, localManifest: null, remoteManifest: v1});
  assert.equal(first.kind, 'update');
  assert.equal(first.changed.length, 3);

  const v2 = manifest({...baseFiles, 'python-app/ytdlp/search.py': 'search-v2'});
  const second = core.decideUpdate({
    identity, localManifest: v1, remoteManifest: v2});
  assert.equal(second.kind, 'update');
  assert.deepEqual(second.changed.map((f) => f.path),
    ['python-app/ytdlp/search.py']);
  assert.deepEqual(second.removed, []);

  const same = core.decideUpdate({
    identity, localManifest: v2, remoteManifest: v2});
  assert.equal(same.kind, 'up-to-date');

  const removed = core.decideUpdate({
    identity, localManifest: v1,
    remoteManifest: manifest({
      'Bundle/index.windows.bundle': 'bundle-v1',
      'python-app/ytdlp/main.py': 'main-v1',
    })});
  assert.equal(removed.kind, 'update');
  assert.deepEqual(removed.removed, ['python-app/ytdlp/search.py']);
});

test('hot update: native change requires a new build, never applies', () => {
  const remote = manifest(baseFiles, {nativeFingerprint: 'b'.repeat(64)});
  const decision = core.decideUpdate({
    identity, localManifest: null, remoteManifest: remote});
  assert.equal(decision.kind, 'needs-build');
  assert.equal(decision.reason, 'native-changed');
});

test('hot update: manifest whitelist rejects traversal and foreign paths', () => {
  for (const bad of ['../evil.js', 'Bundle/../../evil', '/etc/passwd',
                     'python-app/ytdlp/sub/evil.py', 'LomaTunesTesting.exe',
                     'python-app/ytdlp/main.py.exe', 'https://evil.example/x']) {
    assert.equal(core.isAllowedHotUpdatePath(bad), false, bad);
    assert.equal(core.hotUpdateFileUrl(bad), null, bad);
  }
  const evil = manifest({...baseFiles, '../evil.js': 'x'});
  assert.equal(core.validateManifest(evil).ok, false);
  assert.equal(core.decideUpdate({
    identity, localManifest: null, remoteManifest: evil}).kind, 'invalid');
  // Fixed anonymous HTTPS location, no credentials anywhere.
  assert.equal(core.HOTUPDATE_MANIFEST_URL,
    'https://raw.githubusercontent.com/Davixdsh/LomaTunes-app/hotupdate-testing/manifest.json');
  const adapter = read('LomaTunes-app-for-Windows/src/adapters/hotUpdate.windows.js');
  assert.doesNotMatch(adapter, /Authorization|token|password|secret/i);
});

test('hot update: apply flow verifies hashes before native writes', async () => {
  // Simulate the adapter decision path with the real core: a tampered
  // download must be detected by hash/size comparison.
  const remote = manifest({...baseFiles, 'Bundle/index.windows.bundle': 'bundle-v2'});
  const decision = core.decideUpdate({
    identity, localManifest: manifest(baseFiles), remoteManifest: remote});
  assert.deepEqual(decision.changed.map((f) => f.path),
    ['Bundle/index.windows.bundle']);
  const file = decision.changed[0];
  assert.equal(core.sha256Hex('bundle-v2'), file.sha256);
  assert.notEqual(core.sha256Hex('tampered'), file.sha256);
  const adapter = read('LomaTunes-app-for-Windows/src/adapters/hotUpdate.windows.js');
  // Verify-all-before-write ordering in the real adapter.
  assert.ok(adapter.indexOf('Integridade não confere') <
            adapter.indexOf("native('prepareStaging')"));
  assert.match(adapter, /cache: 'no-store'/);
});

test('hot update: boot guard, rollback and override wiring', () => {
  const native = read('LomaTunes-app-for-Windows/native/LomaTunesPlayer/HotUpdate.h');
  assert.match(native, /unacked boot, auto-rolled back/);
  assert.match(native, /"ackBoot"/);
  assert.match(native, /"rollback"/);
  assert.match(native, /LomaTunes Testing" \/ L"hotupdate"/);
  const winMain = read('LomaTunes-app-for-Windows/windows/LomaTunesWindows/LomaTunesWindows.cpp');
  assert.match(winMain, /PrepareBundleRoot\(appDirectory, hotUpdateLog\)/);
  const python = read('LomaTunes-app-for-Windows/native/LomaTunesPython/LomaTunesPythonModule.h');
  assert.match(python, /PythonAppOverride\(\)/);
  assert.match(python, /REACT_METHOD\(hotUpdate\)/);
  const app = read('LomaTunes-app-for-Windows/src/App.js');
  assert.match(app, /ackHotUpdateBoot\(\)/);
  const metro = read('LomaTunes-app-for-Windows/metro.config.js');
  assert.match(metro, /hotUpdateService/);
  assert.match(metro, /hotUpdate\.windows\.js/);
});

test('hot update: payload workflow publishes bundle+python+manifest', () => {
  const workflow = read('.github/workflows/lomatunes-testing-hotupdate.yml');
  assert.match(workflow, /branches: \[feature\/lomamix-visual-transition\]/);
  assert.match(workflow, /hotupdate-manifest\.mjs build/);
  assert.match(workflow, /hotupdate-testing/);
  assert.match(workflow, /npm test/);
  const installer = read('.github/workflows/lomatunes-windows.yml');
  assert.match(installer, /nativeFingerprint/);
  assert.match(installer, /Applied hot update did not load/);
  const config = JSON.parse(read('LomaTunes-app-for-Windows/hotupdate.json'));
  assert.match(config.versionDisplay, /Testing$/);
  assert.equal(config.payloadBranch, 'hotupdate-testing');
});

test('hot update: fingerprint is stable and native-sensitive', async () => {
  const {nativeFingerprint, normalizeFingerprintBytes} = await import(
    '../scripts/hotupdate-manifest.mjs');
  const first = nativeFingerprint();
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(nativeFingerprint(), first);
  // Line endings never change the fingerprint (CRLF checkout on
  // the Windows runner vs LF elsewhere); binary assets hash as-is.
  assert.equal(
    normalizeFingerprintBytes(Buffer.from('a\r\nb\r\n'), 'x.cpp').toString(),
    'a\nb\n');
  const binary = Buffer.from([0x0d, 0x0a, 0x00]);
  assert.deepEqual(normalizeFingerprintBytes(binary, 'x.ico'), binary);
  // Build outputs inside a hashed tree (MSBuild x64/Release) are
  // not native inputs: the fingerprint computed after the build
  // must equal the one computed before it.
  const fs = require('node:fs');
  const path = require('node:path');
  const outDir = path.join(__dirname,
    '..', 'windows', 'LomaTunesWindows', 'x64', 'Release');
  const created = !fs.existsSync(outDir);
  fs.mkdirSync(outDir, {recursive: true});
  const probe = path.join(outDir, 'fingerprint-probe.obj');
  const untracked = path.join(__dirname,
    '..', 'windows', 'LomaTunesWindows', 'fingerprint-probe.txt');
  try {
    fs.writeFileSync(probe, 'build output');
    fs.writeFileSync(untracked, 'generated during build');
    assert.equal(nativeFingerprint(), first);
  } finally {
    fs.rmSync(probe, {force: true});
    fs.rmSync(untracked, {force: true});
    if (created) fs.rmSync(path.join(__dirname,
      '..', 'windows', 'LomaTunesWindows', 'x64'),
      {recursive: true, force: true});
  }
  // Workflow computes the fingerprint once and asserts no drift.
  const wf = read('.github/workflows/lomatunes-windows.yml');
  assert.match(wf, /LOMATUNES_NATIVE_FINGERPRINT=/);
  assert.match(wf, /Native fingerprint drifted during build/);
});

test('0.1.6 feedback: lead 0 off live, rectangular cover, URL text, lyrics load', () => {
  const hook = read('LomaTunes-app-for-Android/src/screens/player/useLomaMixTransition.js');
  assert.match(hook, /leadMs > 0\) return;\s+stopLead\(true\)/);
  assert.match(hook, /if \(!\(leadMsRef\.current > 0\)\) \{\s+controller\.adoptTrack/);
  for (const rel of ['LomaTunes-app-for-Android/src/screens/player/PlayerAudioView.js',
                     'LomaTunes-app-for-Windows/src/adapters/PlayerAudioView.windows.js']) {
    const view = read(rel);
    assert.doesNotMatch(view, /width < 900 \? 'cover'/, rel);
    assert.match(view, /preparingUrl \?\? isLoading/, rel);
  }
  const player = read('LomaTunes-app-for-Android/src/screens/Player.js');
  assert.match(player, /const preparingUrl = isLoading && !getPrefetchedStream/);
  const prefetch = read('LomaTunes-app-for-Android/src/services/prefetchService.js');
  // Gradual priority scheduler replaced the fixed 1.5s task gap.
  assert.match(prefetch, /scheduleBackgroundWork/);
  assert.doesNotMatch(prefetch, /TASK_GAP_MS/);
  const karaoke = read('LomaTunes-app-for-Android/src/components/LyricsKaraoke.js');
  assert.match(karaoke, /paintedWidthsRef\.current\.get\(index\) \|\| 0\) - target\) > 0.5/);
});

test('0.1.7 video: CRLF payload, joined prefetch, lyrics, fade pacing', async () => {
  const {normalizePayloadBytes} = await import(
    '../scripts/hotupdate-manifest.mjs');
  const crlf = Buffer.from('line1\r\nline2\r\n', 'utf8');
  assert.equal(normalizePayloadBytes(crlf, 'python-app/ytdlp/__init__.py')
    .toString('utf8'), 'line1\nline2\n');
  const workflow = read('.github/workflows/lomatunes-testing-hotupdate.yml');
  assert.match(workflow, /core\.autocrlf false/);
  const prefetch = read('LomaTunes-app-for-Android/src/services/prefetchService.js');
  assert.match(prefetch, /waitForPrefetchedStream/);
  assert.match(prefetch, /URL guardada/);
  assert.doesNotMatch(prefetch, /URL descartada: janela/);
  const media = read('LomaTunes-app-for-Android/src/services/mediaService.js');
  assert.match(media, /JOINED in-flight/);
  const lyrics = read('LomaTunes-app-for-Android/src/services/lyricsService.js');
  assert.match(lyrics, /Providers run in PARALLEL/);
  assert.match(lyrics, /result\.data \|\| result\.notFound/);
  const providers = read('LomaTunes-app-for-Android/src/services/lyricsProviders.js');
  assert.match(providers, /candidate\.synced = true/);
  const view = read('LomaTunes-app-for-Android/src/components/LyricsView.js');
  assert.match(view, /Timed lines are synced/);
  const mix = read('LomaTunes-app-for-Android/src/utils/lomaMixTransition.js');
  assert.match(mix, /LOMAMIX_VISUAL_DURATION_MS = 1200/);
  assert.match(mix, /t \* t \* t \* \(t \* \(t \* 6 - 15\) \+ 10\)/);
  const hook = read('LomaTunes-app-for-Android/src/screens/player/useLomaMixTransition.js');
  assert.match(hook, /Preview mounts ONLY inside the lead window/);
});

test('0.1.8: applied update bundle root points at Bundle folder', () => {
  const native = read('LomaTunes-app-for-Windows/native/LomaTunesPlayer/HotUpdate.h');
  // Regression: returning current\ made RNW seek
  // current\index.windows.bundle (missing), so the update never
  // loaded, never acked and silently rolled back.
  assert.match(native, /return \(root \/ L"current" \/ L"Bundle"\)\.wstring\(\)/);
  assert.doesNotMatch(native, /return \(root \/ L"current"\)\.wstring\(\)/);
  assert.match(native, /hotupdate: loading applied update/);
  const workflow = read('.github/workflows/lomatunes-windows.yml');
  assert.match(workflow, /Seeded applied hot update for boot-path proof/);
  assert.match(workflow, /hotupdate: loading applied update/);
  assert.match(workflow, /JS bundle loaded successfully/);
  assert.match(workflow, /Hot update boot was not acked/);
});

test('0.1.8: Profile line says exactly what is in use', () => {
  assert.equal(
    core.describeInstalledHotUpdate(null, '0.1.8Testing'),
    'Arquivos em uso: instalador 0.1.8Testing (sem atualização quente)');
  assert.equal(
    core.describeInstalledHotUpdate(
      {pending: false, localManifest: {
        sourceCommit: 'f623797eb4990', versionDisplay: '0.1.9Testing',
        publishedAt: '2026-12-24T12:00:00.000Z'}},
      '0.1.8Testing'),
    'Arquivos em uso: atualização quente 0.1.9Testing (f623797) ' +
    '(publicada em 24/12/2026)');
  assert.match(
    core.describeInstalledHotUpdate(
      {pending: true, localManifest: {sourceCommit: 'f623797eb4990'}},
      '0.1.8Testing'),
    /aguardando reinício — ainda não está em uso/);
  const profile = read('LomaTunes-app-for-Android/src/screens/profile/ProfileActions.js');
  assert.match(profile, /getInstalledHotUpdateLine/);
  assert.match(profile, /hotUpdateInstalled/);
  assert.match(profile, /Reiniciando o aplicativo/);
  const manifestTool = read('LomaTunes-app-for-Windows/scripts/hotupdate-manifest.mjs');
  assert.match(manifestTool, /publishedAt: new Date\(\)\.toISOString\(\)/);
});

test('hot update: displayed version patch increments per publish', async () => {
  const {computeHotVersion} = await import(
    '../scripts/hotupdate-manifest.mjs');
  const config = {versionDisplay: '0.1.8Testing'};
  assert.equal(computeHotVersion(config, 0), '0.1.8Testing');
  assert.equal(computeHotVersion(config, 1), '0.1.9Testing');
  assert.equal(computeHotVersion(config, 5), '0.1.13Testing');
  const workflow = read('.github/workflows/lomatunes-testing-hotupdate.yml');
  assert.match(workflow, /fetch-depth: 0/);
  assert.match(workflow, /hotupdate-manifest\.mjs version/);
  assert.match(workflow, /versionDisplay = \$hotVersion/);
  const hotConfig = JSON.parse(read('LomaTunes-app-for-Windows/hotupdate.json'));
  assert.match(hotConfig.versionBaseCommit, /^[0-9a-f]{40}$/);
});

test('0.1.8: restart spawns replacement before exit, never exits on failure', () => {
  const python = read('LomaTunes-app-for-Windows/native/LomaTunesPython/LomaTunesPythonModule.h');
  assert.match(python, /CREATE_NEW_PROCESS_GROUP/);
  assert.match(python, /restart: CreateProcess/);
  assert.ok(python.indexOf('CreateProcessW') < python.indexOf('ExitProcess(0)'));
  const app = read('LomaTunes-app-for-Windows/src/App.js');
  assert.match(app, /key === 'F10' && appIdentity\?\.testing === true/);
  const workflow = read('.github/workflows/lomatunes-windows.yml');
});

test('lyrics: candidates array declared after parallel providers', () => {
  const lyrics = read('LomaTunes-app-for-Android/src/services/lyricsService.js');
  assert.match(lyrics, /await Promise\.all\(\[isrcChain, othersChain, lrclibChain\]\);\s+const candidates = \[\];/);
});

test('0.2.1: stale hot update discarded by installed fingerprint gate', () => {
  const native = read('LomaTunes-app-for-Windows/native/LomaTunesPlayer/HotUpdate.h');
  // Installed fingerprint ships next to the exe, outside anything a
  // hot update can replace; bundle, Python override and activate
  // all gate on it, failing closed when it is missing.
  assert.match(native, /native-fingerprint\.json/);
  assert.match(native, /hotupdate: discarded stale update/);
  assert.match(native, /MatchesInstalledAndNewer\(root \/ L"current"/);
  assert.match(native, /MatchesInstalledAndNewer\(Root\(\) \/ L"current"/);
  assert.match(native, /native fingerprint mismatch/);
  // Workflow writes the file into the Testing dist before NSIS and
  // CI seeds both a stale (discarded) and a matching (loaded) update.
  const wf = read('.github/workflows/lomatunes-windows.yml');
  assert.match(wf, /native-fingerprint\.json/);
  assert.match(wf, /discarded stale update/);
  assert.match(wf, /nativeFingerprint = \$installedFp/);
  // The shared audio engine is native: it feeds the fingerprint.
  const tool = read('LomaTunes-app-for-Windows/scripts/hotupdate-manifest.mjs');
  assert.match(tool, /shared\/native\/loma-audio-engine/);
});

test('hot update: fingerprint covers FFmpeg/distribution build scripts', () => {
  const tool = read('LomaTunes-app-for-Windows/scripts/hotupdate-manifest.mjs');
  // A build-ffmpeg.ps1 change produces a different ffmpeg.exe /
  // notice that no hot update can replace; same for the scripts
  // deciding the Python runtime and distribution layout.
  for (const rel of [
    'LomaTunes-app-for-Windows/tools/build-ffmpeg.ps1',
    'LomaTunes-app-for-Windows/scripts/prepare-distribution.ps1',
    'LomaTunes-app-for-Windows/scripts/prepare-python-runtime.ps1',
    'LomaTunes-app-for-Windows/scripts/download-prereqs.ps1',
    'LomaTunes-app-for-Windows/package-lock.json',
    'LomaTunes-app-for-Windows/app.json',
  ]) {
    assert.ok(tool.includes(rel), `fingerprint must cover ${rel}`);
  }
  // Only the Windows installer workflow shapes the native
  // build; hashing every workflow let an Android/hotupdate/
  // smoke-only change invalidate a hot bundle.
  assert.match(tool, /'\.github\/workflows\/lomatunes-windows\.yml'/);
  assert.doesNotMatch(tool, /addTree\('\.github\/workflows'\)/);
  assert.doesNotMatch(tool, /loma-audio-engine-windows\.yml'/);
  assert.doesNotMatch(tool, /lomatunes-apk\.yml/);
});

test('re-review: lockfile fingerprint strips root name/version only', async () => {
  const {lockfileFingerprintBytes} = await import(
    '../scripts/hotupdate-manifest.mjs');
  const lock = (name, version, depVersion) => Buffer.from(JSON.stringify({
    name, version, lockfileVersion: 3, requires: true,
    packages: {
      '': {name, version, dependencies: {react: '19.2.3'}},
      'node_modules/react': {
        version: depVersion, resolved: 'https://example/react.tgz',
        integrity: 'sha512-x',
      },
    },
  }));
  // App version bump with identical resolved tree: same bytes.
  assert.deepEqual(
    lockfileFingerprintBytes(lock('lomatunes-windows', '0.7.2', '19.2.3')),
    lockfileFingerprintBytes(lock('lomatunes-windows', '0.7.3', '19.2.3')));
  // A resolved dependency change still changes the bytes.
  assert.notDeepEqual(
    lockfileFingerprintBytes(lock('lomatunes-windows', '0.7.2', '19.2.3')),
    lockfileFingerprintBytes(lock('lomatunes-windows', '0.7.2', '19.2.4')));
  // Corrupt lockfile falls back to raw bytes (change detected).
  assert.equal(
    lockfileFingerprintBytes(Buffer.from('not json\r\n')).toString(),
    'not json\n');
});
