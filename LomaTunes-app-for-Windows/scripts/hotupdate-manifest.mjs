#!/usr/bin/env node
/**
 * Hot update payload tooling — LomaTunes Testing only.
 *
 *   node scripts/hotupdate-manifest.mjs fingerprint
 *     Print the native fingerprint: hash of everything a hot update
 *     cannot replace (native code, dependencies, installer, Metro/
 *     Babel config, TurboModule specs, patches, bundled assets).
 *     The installer build embeds it in appIdentity.json; the payload
 *     manifest carries it; a mismatch means "needs a new build".
 *
 *   node scripts/hotupdate-manifest.mjs build <distDir> <sourceCommit>
 *     Assemble the payload in <distDir>: Bundle/index.windows.bundle
 *     (from build/), python-app/ytdlp/*.py (from ../shared/python)
 *     and manifest.json with per-file SHA-256.
 */
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';

const windowsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(windowsRoot, '..');

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

// Payload bytes must be byte-identical between the manifest hash,
// the git blob on the payload branch and the raw download. On the
// Windows runner the checkout carries CRLF in .py files; git then
// normalizes them to LF in the blob, so hashing the CRLF bytes made
// every Python file fail integrity on Davi's PC (0.1.7Testing:
// "Integridade nao confere: python-app/ytdlp/__init__.py"). Normalize
// text payload files to LF before hashing AND writing.
export function normalizePayloadBytes(data, relPath) {
  if (!/\.(py|bundle)$/.test(relPath)) return data;
  return Buffer.from(
    data.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n'),
    'utf8');
}

// Build outputs are not native inputs. MSBuild writes x64/Release
// (exe, obj, Bundle copy) INSIDE the hashed windows tree, so a
// fingerprint computed after the build differed from the one
// computed before it (bundle identity vs installed file vs payload
// manifest, 0.2.3Testing audit): the real hot update was then
// discarded as stale by the native gate. Skip output directories
// wherever they appear in a hashed tree.
const OUTPUT_DIRS = new Set([
  'node_modules', '__pycache__', 'x64', 'ARM64', 'obj', 'bin',
  'Bundle', 'build', 'dist', 'Output', 'prereqs', '.vs',
]);
function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, {withFileTypes: true}).sort(
    (a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (OUTPUT_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

// Fingerprint bytes must not depend on the checkout's line
// endings: the Windows runner checks out CRLF, other hosts LF,
// and both must produce the manifest fingerprint the installed
// app gates on. Text files normalize to LF; binary assets hash
// as-is.
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ttf|otf|mp3|wav|ico|exe|dll|lib|obj|pdb)$/i;
export function normalizeFingerprintBytes(data, relPath) {
  if (BINARY_EXT.test(relPath)) return data;
  return Buffer.from(
    data.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n'),
    'utf8');
}

// Only git-tracked files are native inputs. Anything the build
// generates inside a hashed tree (MSBuild outputs, generated
// sources, staged copies) is untracked, and hashing it made the
// fingerprint depend on WHEN in the build it was computed:
// bundle identity and payload manifest agreed, the installed
// file did not, and the native gate discarded the real hot
// update as stale. Falls back to a directory walk outside a git
// checkout.
function trackedFiles(relDir) {
  try {
    const out = execFileSync(
      'git', ['-C', repoRoot, 'ls-files', '--', relDir],
      {encoding: 'utf8'});
    const files = out.split('\n').map(s => s.trim()).filter(Boolean);
    return files.length ? files : null;
  } catch (_) {
    return null;
  }
}

// The lockfile's root name/version (and the same pair on the
// root packages[""] entry) are the app's own identity, not a
// resolved dependency: hashing them raw changed the native
// fingerprint on every app version bump, so a hot bundle was
// discarded as stale over an identical dependency tree. Hash
// the resolved tree only; a corrupt lockfile falls back to its
// raw bytes so the change is still detected.
export function lockfileFingerprintBytes(data) {
  try {
    const lock = JSON.parse(data.toString('utf8'));
    delete lock.name;
    delete lock.version;
    if (lock.packages && lock.packages['']) {
      delete lock.packages[''].name;
      delete lock.packages[''].version;
    }
    return Buffer.from(JSON.stringify(lock), 'utf8');
  } catch (_) {
    return normalizeFingerprintBytes(data, 'package-lock.json');
  }
}

export function nativeFingerprint() {
  const hash = createHash('sha256');
  const add = (label, data) => { hash.update(label); hash.update('\0'); hash.update(data); hash.update('\0'); };
  const addTree = (relDir, filter = () => true) => {
    const tracked = trackedFiles(relDir);
    const rels = tracked ?? walk(path.join(repoRoot, relDir)).map(
      file => path.relative(repoRoot, file).replace(/\\/g, '/'));
    for (const rel of rels.sort()) {
      if (rel.split('/').some(part => OUTPUT_DIRS.has(part))) continue;
      if (!filter(rel)) continue;
      const file = path.join(repoRoot, rel);
      if (!fs.existsSync(file)) continue;
      add(rel, normalizeFingerprintBytes(fs.readFileSync(file), rel));
    }
  };
  addTree('LomaTunes-app-for-Windows/native');
  // The shared LomaAudioEngine is native too: an engine change
  // (e.g. FFmpeg pacing) must change the fingerprint, or a stale
  // hot bundle would pass the gate over a new binary.
  addTree('shared/native/loma-audio-engine',
    (rel) => !rel.includes('/tests/'));
  addTree('LomaTunes-app-for-Windows/windows/LomaTunesWindows',
    (rel) => !rel.includes('/codegen/') && !rel.endsWith('.g.cpp') &&
             !rel.endsWith('.g.h') && !rel.endsWith('.g.props') &&
             !rel.endsWith('.g.targets'));
  addTree('LomaTunes-app-for-Windows/installer',
    (rel) => !rel.includes('/Output/') && !rel.includes('/prereqs/'));
  // Only the Windows workflow decides how the native
  // binary/installer are built (flags, staging, identity
  // defines): a change there produced a different installer
  // under the same fingerprint. The other workflows (Android
  // APK/audio-engine, the hotupdate publisher itself, and the
  // Windows audio-engine SMOKE, which produces no installer
  // artifact the Windows build consumes) must not invalidate
  // a hot bundle, so they are not hashed; the single file is
  // added with the list below.
  addTree('LomaTunes-app-for-Windows/src/specs');
  addTree('LomaTunes-app-for-Windows/patches');
  // Bundled binary assets cannot hot-update either.
  addTree('LomaTunes-app-for-Android/src',
    (rel) => /\.(png|jpe?g|gif|webp|ttf|otf|mp3|wav)$/i.test(rel));
  addTree('LomaTunes-app-for-Windows/src',
    (rel) => /\.(png|jpe?g|gif|webp|ttf|otf|mp3|wav)$/i.test(rel));
  for (const rel of [
    'LomaTunes-app-for-Windows/metro.config.js',
    'LomaTunes-app-for-Windows/babel.config.js',
    'LomaTunes-app-for-Windows/react-native.config.js',
    'LomaTunes-app-for-Windows/NuGet.config',
    // Build payload scripts: they decide what native payload the
    // installer carries (the FFmpeg binary and its notice, the
    // Python runtime, the distribution layout), none of which a
    // hot update can replace. The installer tree above already
    // covers ffmpeg-payload.json, but a build-ffmpeg.ps1 change
    // (flags, staging, notice) produced a different ffmpeg.exe
    // under the same fingerprint, so a stale hot bundle passed
    // the gate over it.
    'LomaTunes-app-for-Windows/tools/build-ffmpeg.ps1',
    'LomaTunes-app-for-Windows/scripts/prepare-distribution.ps1',
    'LomaTunes-app-for-Windows/scripts/prepare-python-runtime.ps1',
    // Prerequisite downloads (runtime/WebView2 installers the
    // offline setup embeds) are native payload too.
    'LomaTunes-app-for-Windows/scripts/download-prereqs.ps1',
    'LomaTunes-app-for-Windows/scripts/hotupdate-manifest.mjs',
    // App identity config: app.json carries identity a hot
    // bundle cannot replace.
    'LomaTunes-app-for-Windows/app.json',
    // The one workflow that builds the Windows installer (see
    // the scoping note above).
    '.github/workflows/lomatunes-windows.yml',
  ]) {
    const file = path.join(repoRoot, rel);
    if (fs.existsSync(file)) add(rel, normalizeFingerprintBytes(fs.readFileSync(file), rel));
  }
  // Resolved dependency tree: package.json deps alone missed a
  // lockfile-only resolution change (different native module
  // bytes), but the lockfile root name/version are the app's
  // own identity and are stripped before hashing.
  const lockRel = 'LomaTunes-app-for-Windows/package-lock.json';
  const lockFile = path.join(repoRoot, lockRel);
  if (fs.existsSync(lockFile)) {
    add(lockRel, lockfileFingerprintBytes(fs.readFileSync(lockFile)));
  }
  // Dependencies only (version bumps of the app itself are not native).
  const pkg = JSON.parse(fs.readFileSync(
    path.join(windowsRoot, 'package.json'), 'utf8'));
  add('package.json:deps', JSON.stringify({
    dependencies: pkg.dependencies, devDependencies: pkg.devDependencies,
  }));
  return hash.digest('hex');
}

// Displayed Testing version increments its patch with every hot
// update publish (Davi 2026-12-24: the number must change to prove
// the files changed, even without a build). Deterministic: base
// version from hotupdate.json (the installer version) plus the
// number of commits since versionBaseCommit. Rollback naturally
// shows the previous manifest's number again.
export function computeHotVersion(config, commitCount) {
  const match = /^(\d+)\.(\d+)\.(\d+)Testing$/.exec(config.versionDisplay);
  if (!match || !Number.isInteger(commitCount) || commitCount < 0) {
    return config.versionDisplay;
  }
  return `${match[1]}.${match[2]}.${Number(match[3]) + commitCount}Testing`;
}

export function hotVersion() {
  const config = JSON.parse(fs.readFileSync(
    path.join(windowsRoot, 'hotupdate.json'), 'utf8'));
  let count = 0;
  try {
    count = Number(execFileSync('git',
      ['rev-list', '--count', `${config.versionBaseCommit}..HEAD`],
      {cwd: repoRoot, encoding: 'utf8'}).trim()) || 0;
  } catch (e) { count = 0; }
  return computeHotVersion(config, count);
}

export function buildPayload(distDir, sourceCommit) {
  const config = JSON.parse(fs.readFileSync(
    path.join(windowsRoot, 'hotupdate.json'), 'utf8'));
  const files = [];
  const addFile = (source, relPath) => {
    const data = normalizePayloadBytes(fs.readFileSync(source), relPath);
    const target = path.join(distDir, relPath);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, data);
    files.push({path: relPath, sha256: sha256(data), size: data.length});
  };
  addFile(path.join(windowsRoot, 'build', 'index.windows.bundle'),
          'Bundle/index.windows.bundle');
  const pythonDir = path.join(repoRoot, 'shared', 'python', 'ytdlp');
  for (const name of fs.readdirSync(pythonDir).sort()) {
    if (name.endsWith('.py')) {
      addFile(path.join(pythonDir, name), `python-app/ytdlp/${name}`);
    }
  }
  const manifest = {
    format: 1,
    versionDisplay: hotVersion(),
    // Ancestry/base gate: this payload belongs to exactly this
    // installer base. An installer with a different base must
    // refuse it even when versionDisplay is higher (old-base JS
    // over a newer installer), and vice versa.
    baseVersionDisplay: config.versionDisplay,
    baseCommit: config.versionBaseCommit,
    sourceCommit,
    publishedAt: new Date().toISOString(),
    nativeFingerprint: nativeFingerprint(),
    files,
  };
  fs.writeFileSync(path.join(distDir, '.gitattributes'), '* -text\n');
  fs.writeFileSync(path.join(distDir, 'manifest.json'),
                   JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [command, distDir, sourceCommit] = process.argv.slice(2);
  if (command === 'fingerprint') {
    console.log(nativeFingerprint());
  } else if (command === 'version') {
    console.log(hotVersion());
  } else if (command === 'build' && distDir && sourceCommit) {
    const manifest = buildPayload(path.resolve(distDir), sourceCommit);
    console.log(`hotupdate payload: ${manifest.files.length} files, ` +
      `commit ${sourceCommit.slice(0, 7)}, ` +
      `fingerprint ${manifest.nativeFingerprint.slice(0, 12)}`);
  } else {
    console.error('usage: hotupdate-manifest.mjs fingerprint | build <distDir> <sourceCommit>');
    process.exit(1);
  }
}
