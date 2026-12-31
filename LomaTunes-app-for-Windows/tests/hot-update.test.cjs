const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.resolve(__dirname, '..', '..');
// Windows checkouts may carry CRLF; contracts below are written with LF.
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
  .replace(/\r\n/g, '\n');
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
  assert.match(profile, /Verificar atualizações/);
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
                     'python-app/ytdlp/sub/../evil.py', 'python-app/ytdlp//evil.py', 'LomaTunesTesting.exe',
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
  const resolver = read('LomaTunes-app-for-Windows/metro-resolver.cjs');
  assert.match(resolver, /hotUpdateService/);
  assert.match(resolver, /hotUpdate\.windows\.js/);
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
  assert.match(player, /const preparingUrl = shouldShowPreparingUrl\(\{/);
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
  assert.match(lyrics, /Provider cascade/);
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

test('lyrics: candidates come from the provider cascade', () => {
  const lyrics = read('LomaTunes-app-for-Android/src/services/lyricsService.js');
  assert.match(lyrics, /const \{ candidates \} = await runLyricsCascade\(\[/);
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

test('infra: payload carries Metro assets + python subpackages, limits enforced', async () => {
  const os = require('node:os');
  const {buildPayload} = await import('../scripts/hotupdate-manifest.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loma-hot-'));
  try {
    const bundle = path.join(tmp, 'index.windows.bundle');
    fs.writeFileSync(bundle, 'bundle-bytes');
    const assets = path.join(tmp, 'assets');
    fs.mkdirSync(path.join(assets, 'nested'), {recursive: true});
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x0d, 0x0a]);
    fs.writeFileSync(path.join(assets, 'nested', 'logo.png'), png);
    const python = path.join(tmp, 'ytdlp');
    fs.mkdirSync(path.join(python, 'sub'), {recursive: true});
    fs.writeFileSync(path.join(python, 'main.py'), 'main');
    fs.writeFileSync(path.join(python, 'sub', 'helper.py'), 'helper');
    fs.writeFileSync(path.join(python, 'oauth-client.json'), 'SECRET');
    const dist = path.join(tmp, 'dist');
    const manifest = buildPayload(dist, 'a'.repeat(40), {
      bundleFile: bundle, assetsDir: assets, pythonDir: python,
      versionDisplay: '0.4.40Testing',
      nativeFingerprint: 'b'.repeat(64),
    });
    const paths = manifest.files.map((f) => f.path);
    assert.ok(paths.includes('Bundle/assets/nested/logo.png'), paths.join(','));
    assert.ok(paths.includes('python-app/ytdlp/sub/helper.py'));
    assert.ok(!paths.some((p) => p.includes('oauth')), 'credential must not ship');
    // Binary asset bytes survive byte-identical and hash-verify.
    const shipped = fs.readFileSync(
      path.join(dist, 'Bundle/assets/nested/logo.png'));
    assert.deepEqual(shipped, png);
    assert.equal(core.validateManifest(manifest).ok, true);
    assert.equal(manifest.totalBytes,
      manifest.files.reduce((sum, f) => sum + f.size, 0));
    // A payload the app would reject fails the publish instead:
    // too many files, and a path outside the allowlist.
    const manyAssets = path.join(tmp, 'many');
    fs.mkdirSync(manyAssets, {recursive: true});
    for (let i = 0; i < core.HOTUPDATE_LIMITS.maxFiles; i++) {
      fs.writeFileSync(path.join(manyAssets, `a${i}.png`), 'x');
    }
    assert.throws(() => buildPayload(path.join(tmp, 'dist2'),
      'a'.repeat(40), {
        bundleFile: bundle, assetsDir: manyAssets, pythonDir: python,
        versionDisplay: '0.4.40Testing',
        nativeFingerprint: 'b'.repeat(64),
      }), /exceeds the app limit/);
    const badAssets = path.join(tmp, 'bad');
    fs.mkdirSync(badAssets, {recursive: true});
    fs.writeFileSync(path.join(badAssets, 'evil.exe'), 'x');
    // .exe under Bundle/assets is allowlisted by shape; a
    // traversal-shaped name is not producible from a real tree,
    // so prove the validator side instead:
    assert.equal(core.isAllowedHotUpdatePath('Bundle/assets/../evil.png'), false);
    assert.equal(core.isAllowedHotUpdatePath('Bundle/assets/logo.png'), true);
    // '@' in safe Metro segments: scoped packages and density
    // suffixes pass; bare/dotted/traversal '@' shapes do not.
    assert.equal(core.isAllowedHotUpdatePath(
      'Bundle/assets/node_modules/@scope/pkg/icon.png'), true);
    assert.equal(core.isAllowedHotUpdatePath(
      'Bundle/assets/icon@2x.png'), true);
    assert.equal(core.isAllowedHotUpdatePath(
      'Bundle/assets/@scope/icon@3x.png'), true);
    for (const bad of ['Bundle/assets/@/icon.png',
                       'Bundle/assets/@.png',
                       'Bundle/assets/@../evil.png',
                       'Bundle/assets/@scope/../evil.png',
                       'Bundle/assets/icon@2x',
                       'Bundle/assets/icon.png@2x']) {
      assert.equal(core.isAllowedHotUpdatePath(bad), false, bad);
    }
    assert.equal(core.isAllowedHotUpdatePath('python-app/ytdlp/sub/helper.py'), true);
    assert.equal(core.isAllowedHotUpdatePath('python-app/ytdlp/../evil.py'), false);
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test('infra: binary download transport (sha256Bytes + base64) round-trips', () => {
  const bytes = Buffer.from([0, 1, 2, 250, 251, 252, 13, 10, 255]);
  assert.equal(core.sha256Bytes(new Uint8Array(bytes)),
    crypto.createHash('sha256').update(bytes).digest('hex'));
  assert.equal(core.base64Encode(new Uint8Array(bytes)),
    bytes.toString('base64'));
  for (const sample of ['', 'a', 'ab', 'abc', 'abcd']) {
    assert.equal(
      core.base64Encode(new Uint8Array(Buffer.from(sample))),
      Buffer.from(sample).toString('base64'));
  }
  assert.equal(core.isTextHotUpdatePath('Bundle/index.windows.bundle'), true);
  assert.equal(core.isTextHotUpdatePath('python-app/ytdlp/main.py'), true);
  assert.equal(core.isTextHotUpdatePath('Bundle/assets/logo.png'), false);
  // Native mirror: allowlist + strict base64 + size limit.
  const native = read('LomaTunes-app-for-Windows/native/LomaTunesPlayer/HotUpdate.h');
  assert.match(native, /Bundle\/assets\//);
  // Native allowlist mirrors the JS '@' segment rule, and the
  // JSON \u parser is hand-rolled hex (std::stoul threw on a
  // malformed escape and accepted partial parses).
  assert.match(native, /segment\.front\(\) == '@'/);
  assert.match(native, /rest\[i\] != '@'/);
  assert.match(native, /parseHex4/);
  assert.match(native, /lone low surrogate/);
  assert.doesNotMatch(native, /std::stoul\(/);
  assert.match(native, /DecodeBase64/);
  assert.match(native, /contentBase64/);
  assert.match(native, /kMaxFileBytes = 32 \* 1024 \* 1024/);
  const adapter = read('LomaTunes-app-for-Windows/src/adapters/hotUpdate.windows.js');
  assert.match(adapter, /arrayBuffer\(\)/);
  assert.match(adapter, /contentBase64: base64Encode\(bytes\)/);
});

test('infra: version counting, collision and rollback decisions', async () => {
  const {computeHotVersion, validateHotConfig} = await import(
    '../scripts/hotupdate-manifest.mjs');
  // The documented arithmetic at HEAD: 0.4.30 + 10 commits.
  assert.equal(
    computeHotVersion({versionDisplay: '0.4.30Testing'}, 10),
    '0.4.40Testing');
  assert.throws(() => validateHotConfig({
    versionDisplay: '0.4.30Testing', versionNumeric: '0.4.29',
    versionBaseCommit: 'c'.repeat(40)}), /does not match/);
  assert.throws(() => validateHotConfig({
    versionDisplay: '0.4.30Testing', versionNumeric: '0.4.30',
    versionBaseCommit: 'short'}), /full SHA/);
  // Equal-numbered payload from a different commit (count reused
  // after a rewrite) still applies when files differ: the diff
  // is by hash, so the collision cannot strand old code.
  const local = manifest(baseFiles, {versionDisplay: '0.1.8Testing'});
  const reused = manifest(
    {...baseFiles, 'python-app/ytdlp/main.py': 'main-v2'},
    {versionDisplay: '0.1.8Testing', sourceCommit: '1234567abcdef'});
  const collision = core.decideUpdate({
    identity, localManifest: local, remoteManifest: reused});
  assert.equal(collision.kind, 'update');
  assert.deepEqual(collision.changed.map((f) => f.path),
    ['python-app/ytdlp/main.py']);
  // Rollback/downgrade: an older-numbered payload never applies
  // over a newer applied one; local rollback uses previous/.
  const older = manifest(baseFiles, {versionDisplay: '0.1.7Testing'});
  assert.equal(core.decideUpdate({
    identity, localManifest: local, remoteManifest: older}).kind,
    'up-to-date');
  // Payload at exactly the installer base version is not newer.
  const atBase = manifest(baseFiles, {versionDisplay: '0.1.7Testing'});
  assert.equal(core.decideUpdate({
    identity, localManifest: null, remoteManifest: atBase}).kind,
    'up-to-date');
});

test('infra: fingerprint covers codegen/config, ignores version churn', async () => {
  const os = require('node:os');
  const {nativeFingerprint} = await import(
    '../scripts/hotupdate-manifest.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loma-fp-'));
  try {
    const win = path.join(tmp, 'LomaTunes-app-for-Windows');
    const write = (rel, content) => {
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), {recursive: true});
      fs.writeFileSync(full, content);
    };
    const pkg = (version, codegenDir) => JSON.stringify({
      name: 'lomatunes-windows', version,
      dependencies: {react: '19.2.3'}, devDependencies: {},
      codegenConfig: {name: 'Spec', jsSrcsDir: codegenDir},
      scripts: {'bundle:windows': 'bundle', postinstall: 'patch-package'},
    });
    write('LomaTunes-app-for-Windows/package.json', pkg('0.7.2', 'src/specs'));
    write('LomaTunes-app-for-Windows/package-lock.json', JSON.stringify({
      name: 'lomatunes-windows', version: '0.7.2',
      packages: {'': {name: 'lomatunes-windows', version: '0.7.2'}},
    }));
    write('LomaTunes-app-for-Windows/hotupdate.json', JSON.stringify({
      branch: 'feature/x', payloadBranch: 'hotupdate-testing',
      versionDisplay: '0.4.30Testing', versionNumeric: '0.4.30',
      versionBaseCommit: 'c'.repeat(40)}));
    write('LomaTunes-app-for-Windows/windows/LomaTunesWindows/codegen/Spec.g.h',
      'generated v1');
    write('LomaTunes-app-for-Windows/src/specs/Spec.ts', 'spec v1');
    const base = nativeFingerprint(tmp);
    // Version-only churn: same fingerprint.
    write('LomaTunes-app-for-Windows/package.json', pkg('0.7.3', 'src/specs'));
    write('LomaTunes-app-for-Windows/hotupdate.json', JSON.stringify({
      branch: 'feature/x', payloadBranch: 'hotupdate-testing',
      versionDisplay: '0.4.31Testing', versionNumeric: '0.4.31',
      versionBaseCommit: 'd'.repeat(40)}));
    assert.equal(nativeFingerprint(tmp), base);
    // Codegen output change: fingerprint changes.
    write('LomaTunes-app-for-Windows/windows/LomaTunesWindows/codegen/Spec.g.h',
      'generated v2');
    assert.notEqual(nativeFingerprint(tmp), base);
    // codegenConfig change: fingerprint changes.
    const afterCodegen = nativeFingerprint(tmp);
    write('LomaTunes-app-for-Windows/package.json', pkg('0.7.3', 'src/other'));
    assert.notEqual(nativeFingerprint(tmp), afterCodegen);
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test('infra: hot workflow triggers, patches and payload verification', () => {
  const workflow = read('.github/workflows/lomatunes-testing-hotupdate.yml');
  for (const trigger of [
    'metro.config.js', 'metro-resolver.cjs', 'babel.config.js',
    'package.json', 'package-lock.json', 'patches/**',
    'native/**', 'windows/**', 'installer/**', 'shared/native/**',
  ]) {
    assert.ok(workflow.includes(trigger), `hot trigger must cover ${trigger}`);
  }
  // npm ci --ignore-scripts skips postinstall patch-package;
  // the workflow applies and verifies patches explicitly.
  assert.match(workflow, /patch-package\.cmd/);
  assert.match(workflow, /WindowsAppSDKVerifyTransitiveDependencies/);
  assert.ok(workflow.indexOf('patch-package.cmd') <
            workflow.indexOf('npm test'),
    'patches must apply before tests/bundle');
  assert.match(workflow, /Payload verified/);
});

test('native update: decision, PowerShell updater, ask-first UI', () => {
  const nativeManifest = {
    format: 1, variant: 'testing', versionDisplay: '0.1.8Testing',
    baseVersionDisplay: '0.1.7Testing', baseCommit: BASE_COMMIT,
    sourceCommit: 'd'.repeat(40),
    nativeFingerprint: 'b'.repeat(64),
    files: [{path: 'LomaTunesTesting.exe', size: 1, sha256: 'c'.repeat(64)}],
    removed: [],
  };
  assert.equal(core.decideNativeUpdate({identity, nativeManifest}).kind,
    'native-update');
  assert.equal(core.decideNativeUpdate({identity, nativeManifest: {
    ...nativeManifest, nativeFingerprint: FP,
  }}).kind, 'up-to-date');
  assert.equal(core.decideNativeUpdate({identity, nativeManifest: {
    ...nativeManifest, versionDisplay: '0.1.7Testing',
  }}).kind, 'up-to-date');
  const script = read('LomaTunes-app-for-Windows/installer/LomaTunes-NativeUpdate.ps1');
  assert.match(script, /nativeupdate-testing/);
  assert.match(script, /Get-Sha256|ComputeHash/);
  assert.match(script, /Rollback|backup/);
  assert.match(script, /LomaTunesTesting\.exe/);
  const profile = read('LomaTunes-app-for-Android/src/screens/profile/ProfileActions.js');
  assert.match(profile, /Verificar atualizações/);
  assert.match(profile, /Atualizar agora/);
  assert.match(profile, /Atualizar para a nova versão\?/);
  assert.match(profile, /Atualizar depois/);
  assert.match(profile, /styles\.updatePrompt/);
  assert.match(profile, /styles\.updatePromptActions/);
  const workflow = read('.github/workflows/lomatunes-windows.yml');
  assert.match(workflow, /Publish Testing native update payload/);
  assert.match(workflow, /nativeupdate-testing/);
});

test('native update: 0.4.82 delivery over 0.4.44 base is offered', () => {
  // The exact 2026-12-29 failure: delivery 0.4.82Testing, install
  // still naming base 0.4.44Testing, fingerprint changed. The old
  // decision compared the remote against the BASE and the manifest
  // was stamped with the base, so nothing was ever offered.
  const baseIdentity = {
    testing: true, versionDisplay: '0.4.44Testing',
    baseVersionDisplay: '0.4.44Testing', baseCommit: BASE_COMMIT,
    nativeFingerprint: 'a'.repeat(64),
  };
  const delivery082 = {
    format: 1, variant: 'testing', versionDisplay: '0.4.82Testing',
    baseVersionDisplay: '0.4.44Testing', baseCommit: BASE_COMMIT,
    sourceCommit: 'b'.repeat(40), nativeFingerprint: 'c'.repeat(64),
    totalBytes: 1, removed: [],
    files: [{path: 'LomaTunesTesting.exe', size: 1, sha256: 'd'.repeat(64)}],
  };
  assert.equal(core.decideNativeUpdate({
    identity: baseIdentity, nativeManifest: delivery082,
  }).kind, 'native-update');
  // Old install: native-fingerprint.json without versionDisplay /
  // sourceCommit (pre-delivery-version installs) still offers.
  assert.equal(core.decideNativeUpdate({
    identity: baseIdentity,
    installedNative: {nativeFingerprint: 'a'.repeat(64)},
    nativeManifest: delivery082,
  }).kind, 'native-update');
  // Installed native version is authoritative when present: a hot
  // bundle naming a higher JS number must not mask the offer, and
  // an installed delivery newer than the remote must not downgrade
  // even if the bundle identity is older.
  assert.equal(core.decideNativeUpdate({
    identity: {...baseIdentity, versionDisplay: '0.4.90Testing'},
    installedNative: {
      nativeFingerprint: 'a'.repeat(64),
      versionDisplay: '0.4.75Testing', sourceCommit: 'e'.repeat(40),
    },
    nativeManifest: delivery082,
  }).kind, 'native-update');
  const downgrade = core.decideNativeUpdate({
    identity: baseIdentity,
    installedNative: {
      nativeFingerprint: 'a'.repeat(64),
      versionDisplay: '0.4.90Testing', sourceCommit: 'e'.repeat(40),
    },
    nativeManifest: delivery082,
  });
  assert.equal(downgrade.kind, 'up-to-date');
  assert.equal(downgrade.reason, 'native-not-newer');
  // Already on this delivery: same fingerprint, never re-offered.
  assert.equal(core.decideNativeUpdate({
    identity: {...baseIdentity, versionDisplay: '0.4.82Testing',
      nativeFingerprint: 'c'.repeat(64), sourceCommit: 'b'.repeat(40)},
    installedNative: {
      nativeFingerprint: 'c'.repeat(64),
      versionDisplay: '0.4.82Testing', sourceCommit: 'b'.repeat(40),
    },
    nativeManifest: delivery082,
  }).kind, 'up-to-date');
  // Older remote over a newer install: never downgrade.
  assert.equal(core.decideNativeUpdate({
    identity: {...baseIdentity, versionDisplay: '0.4.82Testing'},
    nativeManifest: {...delivery082, versionDisplay: '0.4.80Testing',
      sourceCommit: 'f'.repeat(40)},
  }).kind, 'up-to-date');
  // Equal version, different commit (count reused): offers, and
  // applying lands on the remote fingerprint so it cannot loop.
  // Equal version AND commit with a different fingerprint: no.
  assert.equal(core.decideNativeUpdate({
    identity: {...baseIdentity, versionDisplay: '0.4.82Testing',
      sourceCommit: 'e'.repeat(40)},
    nativeManifest: delivery082,
  }).kind, 'native-update');
  assert.equal(core.decideNativeUpdate({
    identity: {...baseIdentity, versionDisplay: '0.4.82Testing',
      sourceCommit: 'b'.repeat(40)},
    nativeManifest: delivery082,
  }).kind, 'up-to-date');
  // Credential / traversal in files or removed: manifest refused.
  for (const evil of [
    {...delivery082, files: [{path: 'python-app/ytdlp/oauth-client.json',
      size: 1, sha256: 'd'.repeat(64)}]},
    {...delivery082, removed: ['python-app/ytdlp/oauth-client.json']},
    {...delivery082, files: [{path: '../evil.exe',
      size: 1, sha256: 'd'.repeat(64)}]},
    {...delivery082, removed: ['..\\evil.dll']},
    {...delivery082, removed: ['LomaTunesTesting.exe']},
  ]) {
    assert.equal(core.validateNativeManifest(evil).ok, false);
    assert.equal(core.decideNativeUpdate({
      identity: baseIdentity, nativeManifest: evil,
    }).kind, 'unavailable');
  }
  // update-failed.json (boot failure + rollback in the
  // PowerShell updater): the exact version+fingerprint is never
  // offered again; a rebuilt same version (other fingerprint)
  // or a newer delivery still offers.
  const failed = core.decideNativeUpdate({
    identity: baseIdentity, nativeManifest: delivery082,
    failedUpdate: {
      toVersion: '0.4.82Testing',
      nativeFingerprint: 'c'.repeat(64),
    },
  });
  assert.equal(failed.kind, 'up-to-date');
  assert.equal(failed.reason, 'previous-boot-failed');
  assert.equal(core.decideNativeUpdate({
    identity: baseIdentity, nativeManifest: delivery082,
    failedUpdate: {
      toVersion: '0.4.82Testing',
      nativeFingerprint: '9'.repeat(64),
    },
  }).kind, 'native-update');
  assert.equal(core.decideNativeUpdate({
    identity: baseIdentity,
    nativeManifest: {...delivery082, versionDisplay: '0.4.83Testing'},
    failedUpdate: {
      toVersion: '0.4.82Testing',
      nativeFingerprint: 'c'.repeat(64),
    },
  }).kind, 'native-update');
  // Adapter passes installedNative + the failure marker from the
  // native status; native status exposes both raw files.
  const adapter = read(
    'LomaTunes-app-for-Windows/src/adapters/hotUpdate.windows.js');
  assert.match(adapter, /installedNative: status\?\.installedNative/);
  assert.match(adapter, /failedUpdate: status\?\.updateFailed/);
  assert.match(adapter, /previous-boot-failed/);
  const nativeHeader = read(
    'LomaTunes-app-for-Windows/native/LomaTunesPlayer/HotUpdate.h');
  assert.match(nativeHeader, /installedNative/);
  assert.match(nativeHeader, /update-failed\.json/);
  assert.match(nativeHeader, /native-fingerprint\.json/);
});

test('native payload: delivery manifest, exclusions, removed, offer proof', async () => {
  const os = require('node:os');
  const {buildNativePayload, simulateNativeOffer, isNativePayloadExcluded} =
    await import('../scripts/hotupdate-manifest.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loma-native-'));
  try {
    const dist = path.join(tmp, 'dist');
    const write = (rel, content) => {
      const full = path.join(dist, rel);
      fs.mkdirSync(path.dirname(full), {recursive: true});
      fs.writeFileSync(full, content);
    };
    const commit = 'b'.repeat(40);
    const fingerprint = 'c'.repeat(64);
    const hotConfig = JSON.parse(
      read('LomaTunes-app-for-Windows/hotupdate.json'));
    write('LomaTunesTesting.exe', 'exe-bytes');
    write('Bundle/index.windows.bundle', 'bundle-bytes');
    write('Bundle/index.windows.bundle.map', 'sourcemap');
    write('hermes.dll', 'dll');
    write('hermes.dll.map', 'sourcemap');
    write('LomaTunes-NativeUpdate.ps1', 'script');
    write('python/python312.dll', 'cpython');
    write('python-app/ytdlp/main.py', 'main');
    write('python-app/ytdlp/oauth-client.json', 'SECRET');
    write('native-fingerprint.json', JSON.stringify({
      nativeFingerprint: fingerprint, versionDisplay: '0.4.82Testing',
      baseVersionDisplay: hotConfig.versionDisplay,
      baseCommit: hotConfig.versionBaseCommit, sourceCommit: commit,
    }));
    const previousManifest = {
      files: [
        {path: 'LomaTunesTesting.exe'},
        {path: 'old-library.dll', sha256: 'e'.repeat(64)},
        {path: 'Bundle/index.windows.bundle.map', sha256: 'f'.repeat(64)},
        {path: 'python-app/ytdlp/oauth-client.json'},
      ],
    };
    const payload = path.join(tmp, 'payload');
    const manifest = buildNativePayload(dist, payload, commit, {
      versionDisplay: '0.4.82Testing',
      nativeFingerprint: fingerprint,
      previousManifest,
    });
    assert.equal(manifest.versionDisplay, '0.4.82Testing');
    assert.equal(manifest.baseVersionDisplay, hotConfig.versionDisplay);
    assert.equal(manifest.baseCommit, hotConfig.versionBaseCommit);
    assert.equal(manifest.sourceCommit, commit);
    const paths = manifest.files.map((f) => f.path);
    assert.ok(paths.includes('Bundle/index.windows.bundle'));
    assert.ok(paths.includes('native-fingerprint.json'));
    assert.ok(!paths.some((p) => p.startsWith('python/')), paths.join(','));
    assert.ok(!paths.some((p) => p.includes('oauth')), paths.join(','));
    assert.ok(!paths.some((p) => p.endsWith('.map')), paths.join(','));
    // removed[]: gone files listed (incl. old sourcemap), the
    // credential never listed for deletion.
    assert.deepEqual(manifest.removed, [
      {path: 'Bundle/index.windows.bundle.map', sha256: 'f'.repeat(64)},
      {path: 'old-library.dll', sha256: 'e'.repeat(64)},
    ]);
    assert.equal(manifest.totalBytes,
      manifest.files.reduce((sum, f) => sum + f.size, 0));
    assert.equal(core.validateNativeManifest(manifest).ok, true);
    // components[]: CPython pinned zip emitted from
    // installer/python-payload.json in the exact shape
    // LomaTunes-NativeUpdate.ps1 validates; validator accepts it
    // and the offer simulation below still passes with it.
    const pythonPayload = JSON.parse(read(
      'LomaTunes-app-for-Windows/installer/python-payload.json'));
    assert.deepEqual(manifest.components, [{
      name: 'python',
      target: 'python',
      version: pythonPayload.version,
      url: pythonPayload.url,
      sha256: pythonPayload.sha256,
      size: pythonPayload.size,
    }]);
    for (const badComponent of [
      {...manifest.components[0], name: 'node'},
      {...manifest.components[0], target: 'elsewhere'},
      {...manifest.components[0],
        url: 'http://github.com/x/y/releases/download/v/z.zip'},
      {...manifest.components[0], url: 'https://example.com/z.zip'},
      {...manifest.components[0], sha256: 'nope'},
      {...manifest.components[0], size: 0},
      {...manifest.components[0], size: 129 * 1024 * 1024},
      {...manifest.components[0], version: 'bad version!'},
    ]) {
      assert.equal(core.validateNativeManifest(
        {...manifest, components: [badComponent]}).ok, false,
        JSON.stringify(badComponent));
    }
    assert.ok(fs.existsSync(
      path.join(payload, 'files', 'LomaTunesTesting.exe')));
    assert.ok(!fs.existsSync(path.join(
      payload, 'files', 'python-app', 'ytdlp', 'oauth-client.json')));
    // Offer proof: previous delivery/base offered, self not.
    const sim = simulateNativeOffer(manifest);
    assert.equal(sim.previous.kind, 'native-update');
    assert.equal(sim.previousDelivery.kind, 'native-update');
    assert.equal(sim.self.kind, 'up-to-date');
    // A base-stamped manifest (the 0.4.82 defect) fails the proof:
    // installed on the previous delivery it reads as not newer.
    const baseStamped = {...manifest,
      versionDisplay: hotConfig.versionDisplay};
    assert.equal(simulateNativeOffer(baseStamped).previous.kind,
      'up-to-date');
    // Dist identity that does not carry this delivery refuses to
    // publish: the applied update would not advance the install.
    write('native-fingerprint.json', JSON.stringify({
      nativeFingerprint: fingerprint,
      versionDisplay: hotConfig.versionDisplay,
      baseVersionDisplay: hotConfig.versionDisplay,
      baseCommit: hotConfig.versionBaseCommit, sourceCommit: commit,
    }));
    assert.throws(() => buildNativePayload(
      dist, path.join(tmp, 'payload2'), commit, {
        versionDisplay: '0.4.82Testing', nativeFingerprint: fingerprint,
      }), /does not carry this delivery/);
    // Credential-shaped file in dist: explicit refusal.
    write('native-fingerprint.json', JSON.stringify({
      nativeFingerprint: fingerprint, versionDisplay: '0.4.82Testing',
      baseVersionDisplay: hotConfig.versionDisplay,
      baseCommit: hotConfig.versionBaseCommit, sourceCommit: commit,
    }));
    write('credentials.json', 'SECRET');
    assert.throws(() => buildNativePayload(
      dist, path.join(tmp, 'payload3'), commit, {
        versionDisplay: '0.4.82Testing', nativeFingerprint: fingerprint,
      }), /credential-shaped/);
    assert.equal(isNativePayloadExcluded('python/x.dll'), true);
    assert.equal(isNativePayloadExcluded('a/b.map'), true);
    assert.equal(isNativePayloadExcluded('python-app/ytdlp/main.py'), false);
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test('native publication: no silent failure, delivery stamps, CI proof', () => {
  const workflow = read('.github/workflows/lomatunes-windows.yml');
  const publishStart = workflow.indexOf(
    '- name: Publish Testing native update payload');
  const publishEnd = workflow.indexOf('- name:', publishStart + 10);
  const publishStep = workflow.slice(publishStart, publishEnd);
  assert.ok(publishStart >= 0 && publishEnd > publishStart);
  assert.doesNotMatch(publishStep, /continue-on-error/);
  assert.match(publishStep, /hotupdate-manifest\.mjs', 'native-build'/);
  assert.match(publishStep, /hotupdate-manifest\.mjs native-validate/);
  assert.match(publishStep, /Push of nativeupdate-testing payload failed/);
  // Order (Davi 2026-12-29): dist/installer built, payload
  // published, THEN the install test -- so the bootstrapper
  // downloads this delivery from GitHub, not the previous one.
  // The publish step waits until raw serves this delivery and
  // the install assertions expect it exactly.
  const nsisAt = workflow.indexOf('- name: Build NSIS installer');
  const installAt = workflow.indexOf(
    '- name: Install, launch and uninstall test');
  assert.ok(nsisAt >= 0 && nsisAt < publishStart
    && publishStart < installAt,
    'native payload publishes after dist/installer, before install test');
  assert.match(publishStep, /not visible on raw\.githubusercontent\.com/);
  assert.doesNotMatch(workflow, /published after here/);
  assert.doesNotMatch(workflow,
    /if \(-not \$bootstrapper -and -not \$ffmpegVersion/);
  // Bundle identity + installed fingerprint file carry the
  // delivery version and source commit over the unchanged base.
  assert.match(workflow,
    /versionDisplay = \$deliveryVersion; baseVersionDisplay = \$hotConfig\.versionDisplay/);
  assert.match(workflow,
    /versionDisplay = \$deliveryVersion; baseVersionDisplay = \$hotConfig\.versionDisplay; baseCommit = \$hotConfig\.versionBaseCommit; sourceCommit = \$env:GITHUB_SHA/);
  assert.doesNotMatch(workflow,
    /versionDisplay = \$hotConfig\.versionDisplay; baseVersionDisplay/);
  const hotWorkflow = read('.github/workflows/lomatunes-testing-hotupdate.yml');
  assert.match(hotWorkflow, /sourceCommit = \$env:GITHUB_SHA/);
});

test('hot update: same-commit bundle is not re-offered as hot', () => {
  const commit = 'b'.repeat(40);
  const remote = manifest(baseFiles, {
    versionDisplay: '0.4.82Testing',
    baseVersionDisplay: '0.4.44Testing',
    sourceCommit: commit,
  });
  const delivered = {
    testing: true, versionDisplay: '0.4.82Testing',
    baseVersionDisplay: '0.4.44Testing', baseCommit: BASE_COMMIT,
    nativeFingerprint: FP, sourceCommit: commit,
  };
  const decision = core.decideUpdate({
    identity: delivered, localManifest: null, remoteManifest: remote});
  assert.equal(decision.kind, 'up-to-date');
  assert.equal(decision.reason, 'same-commit');
});

test('native update script: persistent backup, boot confirmation, rollback', () => {
  const script = read(
    'LomaTunes-app-for-Windows/installer/LomaTunes-NativeUpdate.ps1');
  // Backup + pending marker live in the data folder, never TEMP
  // (only the relocated script copy and downloads use TEMP).
  assert.match(script, /update-backup/);
  assert.match(script, /update-pending\.json/);
  assert.match(script, /LOCALAPPDATA.*LomaTunes Testing/);
  assert.doesNotMatch(script, /backup[^\n]*\$env:TEMP/i);
  // Boot confirmation mirrors the hot ackBoot signal and accepts
  // a future native update-ack.json; unconfirmed boot rolls back
  // and reopens the previous version without asking.
  assert.match(script, /update-ack\.json/);
  assert.match(script, /hotupdate\\state\.json|HotStatePath/);
  assert.match(script, /bootArmed/);
  assert.match(script, /Wait-BootAck/);
  assert.match(script, /did not confirm boot/);
  assert.match(script, /Restore-FromPending/);
  assert.match(script, /previous version reopened/);
  // A payload that failed boot is not reapplied in a loop.
  assert.match(script, /update-failed\.json/);
  assert.match(script, /previously failed boot/);
  // Recovery entry point for a leftover pending update.
  assert.match(script, /RecoverOnly/);
  assert.match(script, /Resolve-PendingUpdate/);
  // Local log, no credential-bearing content.
  assert.match(script, /logs\\native-update\.log/);
});

test('native update script: removed[], allowlist, limits, python component', () => {
  const script = read(
    'LomaTunes-app-for-Windows/installer/LomaTunes-NativeUpdate.ps1');
  // removed[] only deletes proven app-owned files; the installed
  // credential and unknown user files are never removed/replaced.
  assert.match(script, /manifest\.removed/);
  assert.match(script, /oauth-client\.json/);
  assert.match(script, /not proven app-owned, kept/);
  assert.match(script, /distribution-manifest\.json/);
  // Allowlist + size/count limits guard a hostile manifest.
  assert.match(script, /Test-AllowedPath/);
  assert.match(script, /MaxFiles\s*=\s*512/);
  assert.match(script, /MaxFileBytes\s*=\s*128MB/);
  assert.match(script, /MaxDownloadBytes/);
  assert.match(script, /Path not allowed in native manifest/);
  // CPython as pinned component zip: https GitHub release URL,
  // SHA-256 verified, marker mirrors the installer, legacy
  // third-party packages stripped, swap only with the app closed.
  assert.match(script, /manifest\.components/);
  assert.match(script, /releases\/download/);
  assert.match(script, /\.payload-sha256/);
  assert.match(script, /Python component integrity check failed/);
  assert.match(script, /yt_dlp/);
  assert.ok(script.lastIndexOf('\n  Close-App\n') <
            script.indexOf("Move-Item -LiteralPath (Join-Path $componentStage 'python')"),
    'python tree swaps only after the app is closed');
  // Hashes verified before closing the app; user data untouched.
  assert.ok(script.indexOf('Integrity check failed') <
            script.lastIndexOf('\n  Close-App\n'),
    'downloads verify before the app closes');
  assert.doesNotMatch(script, /Join-Path \$DataRoot '(profiles|downloads|history)/);
  // The distribution must ship the updater (coverage gate).
  const prepare = read(
    'LomaTunes-app-for-Windows/scripts/prepare-distribution.ps1');
  assert.match(prepare, /'LomaTunes-NativeUpdate\.ps1',/);
});

test('native update failure returns honestly, PowerShell hidden', () => {
  // Davi video 2026-12-29: 0.4.85 -> 0.4.94 by button opened a
  // visible blue PowerShell, the installed script died on a
  // parse error in Test-PythonComponentCurrent, and the pop-up
  // stayed on the spinner with no error and no buttons.
  const classify = core.classifyNativeUpdateResult;
  assert.equal(classify(null, 'run-1').kind, 'waiting');
  assert.equal(classify({resultId: 'old', state: 'failed'}, 'run-1').kind,
    'waiting', 'stale result never ends this run');
  assert.equal(classify({resultId: 'run-1', state: 'running',
    stage: 'download', message: 'Baixando…'}, 'run-1').kind, 'running');
  const failed = classify({resultId: 'run-1', state: 'failed',
    stage: 'updater-exited', message: 'falhou'}, 'run-1');
  assert.equal(failed.kind, 'failed');
  assert.equal(failed.message, 'falhou');
  assert.equal(classify({resultId: 'run-1', state: 'up-to-date'},
    'run-1').kind, 'up-to-date');
  assert.equal(classify({resultId: 'run-1', state: 'succeeded'},
    'run-1').kind, 'succeeded');

  const script = read(
    'LomaTunes-app-for-Windows/installer/LomaTunes-NativeUpdate.ps1');
  // The exact parse-error shape is gone: no command invocation
  // continued onto the next line inside Test-Path parentheses.
  assert.doesNotMatch(script, /Test-Path -LiteralPath\s*\n/);
  assert.match(script, /Write-UpdateResult 'failed'/);
  assert.match(script, /native-update-result\.json/);
  assert.match(script, /'-WindowStyle',\s*\n?\s*'Hidden'/);

  const native = read(
    'LomaTunes-app-for-Windows/native/LomaTunesPython/' +
    'LomaTunesPythonModule.h');
  assert.doesNotMatch(native, /CREATE_NEW_CONSOLE/);
  assert.match(native, /CREATE_NO_WINDOW/);
  assert.match(native, /-WindowStyle Hidden/);
  assert.match(native, /SW_HIDE/);
  // Monitor writes the failure even when the script never ran.
  assert.match(native, /updater-exited/);
  // Monitor must parse the script's pretty JSON, not substring
  // compact JSON: the old check never saw the terminal result
  // and overwrote the named failure with a bare codigo 1
  // (Davi 0.4.95 -> 0.4.96, 2026-12-29 23:00).
  assert.match(native, /JsonStringField\(\s*current, "resultId"/);
  assert.doesNotMatch(native, /current\.find\([^)]*resultId/);
  // Every script exit-1 path names stage+reason; the generic
  // main handler never overwrites a terminal result.
  assert.match(script, /ResultTerminal/);
  assert.match(script, /previous-boot-failed/);
  assert.match(script, /superseded by manual install/);
  // Real pinned Python zip shape accepted (docs/licenses/.js).
  assert.match(script, /PAYLOAD\.json/);
  assert.match(script, /licenses\//);
  const bootstrap = read(
    'LomaTunes-app-for-Windows/installer/LomaTunes-Bootstrap.ps1');
  assert.match(bootstrap, /manifest\.components/);

  const adapter = read(
    'LomaTunes-app-for-Windows/src/adapters/hotUpdate.windows.js');
  assert.match(adapter, /classifyNativeUpdateResult/);
  assert.match(adapter, /outcome\.kind === 'failed'/);

  // CI parse gate with Windows PowerShell 5.1 (not pwsh) over
  // every shipped .ps1, plus the 0.4.85 transition simulation.
  const workflow = read('.github/workflows/lomatunes-windows.yml');
  assert.match(workflow, /powershell\.exe[^\n]*test-native-updater\.ps1/);
  assert.match(workflow, /ParseAndUnit/);
  assert.match(workflow, /Transition/);
  const gate = read(
    'LomaTunes-app-for-Windows/scripts/test-native-updater.ps1');
  assert.match(gate, /Parser\]::ParseFile/);
  assert.match(gate, /Test-PythonComponentCurrent/);
  assert.match(gate, /0\.4\.95Testing/);
  assert.match(gate, /nativeupdate-does-not-exist/);
});

test('update pop-up mounts inside Home scene, never app frame', () => {
  // Davi 2026-12-30 twice: frame-mounted pop-up took every
  // touch but painted under the navigation surface (invisible
  // modal). Inside the Home scene it paints with Home; overlay
  // only blocks after box layout, no elevation shadow layer.
  const fs2 = require('node:fs');
  const path2 = require('node:path');
  const home = fs2.readFileSync(path2.join(__dirname, '..', '..',
    'LomaTunes-app-for-Android/src/screens/Home.js'), 'utf8');
  assert.match(home, /<UpdatePrompt \/>/);
  for (const app of ['src/App.js',
    '../LomaTunes-app-for-Android/App.js']) {
    const src = fs2.readFileSync(path2.join(__dirname, '..', app), 'utf8');
    assert.doesNotMatch(src, /<UpdatePrompt/);
  }
  const prompt = fs2.readFileSync(path2.join(__dirname, '..', '..',
    'LomaTunes-app-for-Android/src/components/UpdatePrompt.js'), 'utf8');
  assert.doesNotMatch(prompt, /elevation:/);
  assert.match(prompt, /pointerEvents=\{boxLaidOut \? 'auto' : 'none'\}/);
  assert.match(prompt, /Pop-up de atualização visível/);
});

test('updater shows its own progress window, console stays hidden', () => {
  // Davi 2026-12-31: "Abrindo atualizador..." then silence --
  // hidden PowerShell left the user not knowing whether the
  // update was running. The script shows a small dark window
  // with real stage/progress and honest error; console hidden.
  const script = read(
    'LomaTunes-app-for-Windows/installer/LomaTunes-NativeUpdate.ps1');
  assert.match(script, /function Show-UpdateWindow/);
  assert.match(script, /Atualizando o LomaTunes/);
  assert.match(script, /Baixando a atualização/);
  assert.match(script, /Aplicando a atualização/);
  assert.match(script, /Reabrindo o LomaTunes/);
  assert.match(script, /Show-UpdateWindowError/);
  // Title bar matches the dark window body (immersive dark
  // mode + caption color); the progress bar stays as it was.
  assert.match(script, /DwmSetWindowAttribute/);
  assert.match(script, /Forms\.ProgressBar/);
  // Window on its own STA runspace: work thread only writes
  // synchronized state, so downloads never freeze the window
  // into "not responding" (Davi 2026-12-31).
  assert.match(script, /hashtable\]::Synchronized/);
  assert.match(script, /ApartmentState = 'STA'/);
  assert.match(script, /Forms\.Timer/);
  assert.doesNotMatch(script, /DoEvents/);
  assert.match(script, /-STA/);
  const native = read('LomaTunes-app-for-Windows/native/' +
    'LomaTunesPython/LomaTunesPythonModule.h');
  assert.match(native, /-STA/);
  assert.match(native, /CREATE_NO_WINDOW/);
});

test('PowerShell scripts with accents carry a UTF-8 BOM', () => {
  // Davi 2026-12-31 screenshot: the updater window showed
  // "Aplicando a atualizaÃ§Ã£oâ€¦" -- Windows PowerShell 5.1
  // reads a BOM-less UTF-8 script as ANSI. Any .ps1 with
  // non-ASCII text must start with the BOM so 5.1 decodes it
  // as UTF-8.
  const dirs = ['LomaTunes-app-for-Windows/installer',
    'LomaTunes-app-for-Windows/scripts',
    'LomaTunes-app-for-Windows/tools'];
  for (const dir of dirs) {
    for (const name of fs.readdirSync(path.join(root, dir))) {
      if (!name.endsWith('.ps1')) continue;
      const bytes = fs.readFileSync(path.join(root, dir, name));
      const hasNonAscii = bytes.some((b) => b > 127);
      if (!hasNonAscii) continue;
      assert.deepEqual([...bytes.subarray(0, 3)],
        [0xef, 0xbb, 0xbf],
        `${dir}/${name} has accents but no UTF-8 BOM`);
    }
  }
});
