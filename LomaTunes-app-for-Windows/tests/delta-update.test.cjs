// Delta update: hash manifest, changed-files-only package, updater
// fallback and data preservation contracts. The packaging logic runs
// for real here; the PowerShell updater/installer parts are static
// contracts (only a Windows build + install proves them end to end).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const delta = require('../tools/delta-update.cjs');

function makeDist(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loma-delta-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

function unzipEntries(buffer) {
  // Walk local file headers; enough to prove the zip round-trips.
  const entries = {};
  let offset = 0;
  while (buffer.readUInt32LE(offset) === 0x04034b50) {
    const compressedSize = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const name = buffer.toString('utf8', offset + 30, offset + 30 + nameLength);
    const start = offset + 30 + nameLength + extraLength;
    entries[name] = zlib.inflateRawSync(
      buffer.subarray(start, start + compressedSize),
    );
    offset = start + compressedSize;
  }
  return entries;
}

test('manifest hashes every distribution file except itself', () => {
  const dir = makeDist({
    'LomaTunes.exe': 'exe-v1',
    'Bundle/index.windows.bundle': 'bundle-v1',
    'update-manifest.json': '{"stale":true}',
  });
  const manifest = delta.buildManifest(dir, '0.3.2', {
    version: 'python-runtime-3.12.10-1',
    url: 'https://example.invalid/payload.zip',
    sha256: 'ABC123',
    size: 21337216,
  });
  assert.equal(manifest.version, '0.3.2');
  assert.deepEqual(
    manifest.files.map((f) => f.path),
    ['Bundle/index.windows.bundle', 'LomaTunes.exe'],
  );
  assert.equal(
    manifest.files[1].sha256,
    delta.sha256(Buffer.from('exe-v1')),
  );
  assert.equal(manifest.pythonPayload.sha256, 'abc123');
  assert.equal(manifest.totalBytes, 6 + 9);
});

test('diff selects only changed/new files and lists removed ones', () => {
  const before = delta.buildManifest(
    makeDist({ 'a.dll': 'same', 'b.dll': 'old', 'gone.dll': 'x' }),
    '0.3.1',
    null,
  );
  const after = delta.buildManifest(
    makeDist({ 'a.dll': 'same', 'b.dll': 'new', 'c.dll': 'added' }),
    '0.3.2',
    null,
  );
  const diff = delta.diffManifests(before, after);
  assert.deepEqual(diff.changed, ['b.dll', 'c.dll']);
  assert.deepEqual(diff.removed, ['gone.dll']);
  assert.equal(diff.changedBytes, 3 + 5);
  // No previous manifest: everything is in the delta.
  assert.deepEqual(delta.diffManifests(null, after).changed, [
    'a.dll',
    'b.dll',
    'c.dll',
  ]);
});

test('delta zip carries only changed files plus delta.json', () => {
  const before = delta.buildManifest(
    makeDist({ 'LomaTunes.exe': 'exe-v1', 'keep.dll': 'same' }),
    '0.3.1',
    null,
  );
  const dir = makeDist({ 'LomaTunes.exe': 'exe-v2', 'keep.dll': 'same' });
  const after = delta.buildManifest(dir, '0.3.2', null);
  const { zip, meta } = delta.buildDelta(dir, after, before);
  assert.equal(meta.fromVersion, '0.3.1');
  assert.equal(meta.toVersion, '0.3.2');
  const entries = unzipEntries(zip);
  assert.deepEqual(Object.keys(entries).sort(), [
    'LomaTunes.exe',
    'delta.json',
  ]);
  assert.equal(entries['LomaTunes.exe'].toString(), 'exe-v2');
  assert.deepEqual(JSON.parse(entries['delta.json'].toString()).files, [
    'LomaTunes.exe',
  ]);
  // Deterministic: same inputs, same zip hash (published in manifest).
  assert.equal(delta.sha256(zip), delta.sha256(delta.buildDelta(dir, after, before).zip));
});

test('installer skips the Python payload download when already current', () => {
  const iss = read('installer/install-prerequisites.ps1') + read('installer/LomaTunes.nsi');
  assert.match(iss, /\.payload-sha256/);
  assert.match(iss, /current/);
  assert.match(iss, /Set-Content -Path \$pendingMarker/);
  // Disposable caches still cleared; user data still preserved.
  assert.match(iss, /audio_cache/);
  assert.doesNotMatch(iss, /RMDir \/r \"\$LOCALAPPDATA\\LomaTunes\\offline\"/);
});

test('updater verifies hashes, rolls back, preserves data, falls back', () => {
  const ps1 = read('installer/LomaTunes-Update.ps1');
  assert.match(ps1, /update-manifest-\.\+/);
  assert.match(ps1, /delta\.sha256/);
  assert.match(ps1, /Verification failed/);
  assert.match(ps1, /rolling back/);
  assert.match(ps1, /Invoke-FullSetupFallback/);
  assert.match(ps1, /LomaTunes-Setup-\$Version\.exe/);
  // Only disposable caches are cleared; AsyncStorage (playlists,
  // settings, account, cover cache) and downloads are never removed.
  assert.match(ps1, /'audio_cache', 'video_cache', 'cache'/);
  assert.doesNotMatch(ps1, /Remove-Item.*AsyncStorage/);
  assert.doesNotMatch(ps1, /Remove-Item.*offline/);
  assert.doesNotMatch(ps1, /Remove-Item.*cover/i);
  // Python payload only when its pinned identity changed.
  assert.match(ps1, /\.payload-sha256/);
  assert.match(ps1, /Python payload already current/);
});

test('distribution ships the updater and workflow publishes delta assets', () => {
  const dist = read('scripts/prepare-distribution.ps1');
  assert.match(dist, /LomaTunes-Update\.ps1/);
  const workflow = read('../.github/workflows/lomatunes-windows.yml');
  assert.match(workflow, /tools\/delta-update\.cjs manifest/);
  assert.match(workflow, /tools\/delta-update\.cjs.*delta|--previous/);
  assert.match(workflow, /LomaTunes-Update-\$version\.zip/);
  assert.match(workflow, /update-manifest-\$version\.json/);
  assert.match(workflow, /gh release create \$tag @assets/);
  // Delta generation is main-only (Testing never self-updates),
  // and the publish step recomputes $setupName: PowerShell
  // variables do not survive across workflow steps.
  assert.match(workflow,
    /Generate update manifest and delta package[\s\S]{0,400}inputs\.app_variant == 'main'/);
  const publish = workflow.slice(
    workflow.indexOf('Publish prerelease with installer'));
  assert.match(publish, /\$setupName = "LomaTunes-Setup-\$version\.exe"/);
});

test('delta carries the new ffmpeg folder (manifest, zip, updater)', () => {
  // Previous release had no ffmpeg folder; the next one adds it.
  // The manifest hashes every distribution file recursively, so
  // ffmpeg/* must appear as new files and ride the delta zip --
  // the installed updater creates parent folders for needed files
  // and hash-verifies the whole tree afterwards.
  const before = delta.buildManifest(
    makeDist({ 'LomaTunes.exe': 'exe-v1' }),
    '0.5.9',
    null,
  );
  const dir = makeDist({
    'LomaTunes.exe': 'exe-v2',
    'ffmpeg/ffmpeg.exe': 'ffmpeg-exe',
    'ffmpeg/LICENSE.txt': 'lgpl',
    'ffmpeg/FFMPEG-NOTICE.txt': 'notice',
  });
  const after = delta.buildManifest(dir, '0.5.10', null);
  assert.deepEqual(
    after.files.map((f) => f.path),
    [
      'LomaTunes.exe',
      'ffmpeg/FFMPEG-NOTICE.txt',
      'ffmpeg/LICENSE.txt',
      'ffmpeg/ffmpeg.exe',
    ],
  );
  const diff = delta.diffManifests(before, after);
  assert.deepEqual(diff.changed, after.files.map((f) => f.path));
  assert.deepEqual(diff.removed, []);
  const { zip, meta } = delta.buildDelta(dir, after, before);
  const entries = unzipEntries(zip);
  assert.equal(entries['ffmpeg/ffmpeg.exe'].toString(), 'ffmpeg-exe');
  assert.equal(entries['ffmpeg/LICENSE.txt'].toString(), 'lgpl');
  assert.ok(meta.files.includes('ffmpeg/FFMPEG-NOTICE.txt'));
  // Unchanged pin: a later delta must not resend the FFmpeg tree.
  const later = delta.buildManifest(dir, '0.5.11', null);
  assert.deepEqual(delta.diffManifests(after, later).changed, []);
  // Updater applies nested new files (creates parent dirs).
  const ps1 = read('installer/LomaTunes-Update.ps1');
  assert.match(ps1, /New-Item -ItemType Directory -Force \(Split-Path \$dest -Parent\)/);
});

test('delta closes orphan ffmpeg, verifies before overwrite, rolls back Python', () => {
  const ps1 = read('installer/LomaTunes-Update.ps1');
  // Orphan ffmpeg from THIS install is closed (scoped by exact
  // path, never a blanket kill) before files are replaced.
  assert.match(ps1, /Stop-AppAndOrphanFFmpeg/);
  assert.match(ps1, /Get-Process ffmpeg/);
  assert.match(ps1, /Join-Path \$AppDir 'ffmpeg\\ffmpeg\.exe'/);
  assert.doesNotMatch(ps1, /Stop-Process -Name ffmpeg|taskkill.*ffmpeg/);
  // Every delta file hash-verified against the manifest BEFORE
  // closing the app / overwriting (ffmpeg.exe included).
  assert.ok(ps1.indexOf('does not match the manifest hash') <
            ps1.indexOf('Stop-AppAndOrphanFFmpeg $AppDir'),
    'delta hashes must verify before closing/overwriting');
  assert.ok(ps1.indexOf('Stop-AppAndOrphanFFmpeg $AppDir') <
            ps1.indexOf('Copy-Item $src $dest -Force'),
    'app + orphan ffmpeg must close before applying');
  // Python payload is inside the rollback: tree renamed aside,
  // marker and root DLLs restored on failure, marker written
  // only after whole-tree verification passes.
  assert.match(ps1, /Move-Item \$pythonDir \$pythonBackup/);
  assert.match(ps1, /Move-Item \$pythonBackup \$pythonDir/);
  assert.match(ps1, /markerBackup/);
  assert.ok(ps1.indexOf('Verification failed for') <
            ps1.indexOf('Set-Content -LiteralPath $payloadMarker'),
    'payload marker must be written after verification');
  // Legacy third-party packages cannot return through a delta.
  assert.match(ps1, /'yt_dlp', 'ytmusicapi'/);
  // Installer prerequisites: download/hash/extract verified
  // before the installed Python tree is touched, with rollback.
  const prereq = read('installer/install-prerequisites.ps1');
  assert.ok(prereq.indexOf('Python payload SHA-256 mismatch') <
            prereq.indexOf('Move-Item $pythonDir $pythonBackup'),
    'hash must verify before replacing the Python tree');
  assert.match(prereq, /Move-Item \$pythonBackup \$pythonDir/);
});

test('infra: delta excludes distribution manifest, updater guards', () => {
  const dir = makeDist({
    'LomaTunes.exe': 'exe-v1',
    'distribution-manifest.json': '{"stale":true}',
    'update-manifest.json': '{"stale":true}',
  });
  const manifest = delta.buildManifest(dir, '0.7.3', null);
  assert.deepEqual(manifest.files.map((f) => f.path), ['LomaTunes.exe']);
  const ps1 = read('installer/LomaTunes-Update.ps1');
  // Exact instance only, never any LomaTunes process.
  assert.match(ps1, /\$appExe = Join-Path \$AppDir 'LomaTunes\.exe'/);
  assert.match(ps1, /Where-Object \{ \$_\.Path -eq \$appExe \}/);
  // Prerequisite revalidation with full-setup fallback.
  assert.match(ps1, /Test-PrerequisitesHealthy/);
  assert.ok(ps1.indexOf('Test-PrerequisitesHealthy') <
            ps1.indexOf('Stop-AppAndOrphanFFmpeg $AppDir') ||
            ps1.indexOf('prerequisites not healthy') <
            ps1.indexOf('Stop-AppAndOrphanFFmpeg $AppDir'),
    'prereq revalidation before closing/applying');
  // Setup hash sidecar required, manifest paths cannot escape.
  assert.match(ps1, /not running an unverified setup/);
  assert.match(ps1, /Test-SafeRelativePath/);
  assert.match(ps1, /unsafe file entry/);
  // Python replace verified beyond python312.dll; rollback
  // verified; distribution manifest regenerated after apply.
  assert.ok(ps1.includes('Lib\\encodings\\__init__.py'));
  assert.match(ps1, /Python rollback did not restore/);
  assert.match(ps1, /distribution-manifest\.json/);
});
