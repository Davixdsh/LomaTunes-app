'use strict';
/**
 * Hot update ("git pull") core logic — LomaTunes Testing ONLY.
 *
 * Pure, dependency-free and unit-testable: manifest validation, file
 * diffing, the native-fingerprint decision and SHA-256. The Windows
 * adapter (hotUpdate.windows.js) does fetch + native file operations;
 * this module decides what is allowed.
 *
 * Security contract (Davi 2026-12-24): the repo is public, so updates
 * are anonymous HTTPS reads from ONE fixed location — no credentials,
 * no token fields, no arbitrary URLs. Every downloaded file must match
 * the SHA-256 in the manifest before it is written, and only whitelisted
 * paths (JS bundle + shared Python) can ever be replaced. Native,
 * dependency or installer changes change the native fingerprint and
 * require a new build instead.
 */
const HOTUPDATE_BASE =
  'https://raw.githubusercontent.com/Davixdsh/LomaTunes-app/hotupdate-testing/';
const HOTUPDATE_MANIFEST_URL = HOTUPDATE_BASE + 'manifest.json';
const NATIVEUPDATE_MANIFEST_URL =
  'https://raw.githubusercontent.com/Davixdsh/LomaTunes-app/' +
  'nativeupdate-testing/native-manifest.json';

// Payload limits are a contract between the publisher
// (scripts/hotupdate-manifest.mjs imports these exact values and
// refuses to publish a payload the app would reject) and this
// validator. Raising a limit here only takes effect for payloads
// aimed at an installer whose bundled copy already carries the
// raised limit; the publisher must keep respecting the limit the
// target installer shipped with.
const HOTUPDATE_LIMITS = Object.freeze({
  maxFiles: 64,
  maxFileBytes: 32 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
});

// Only these paths may be hot-updated. Everything else (native code,
// installer, dependencies) requires a new build. Mirrors
// IsAllowedPath in native/LomaTunesPlayer/HotUpdate.h -- keep the
// two in lockstep; tests/hot-update.test.cjs pins the shared cases.
function isAllowedHotUpdatePath(path) {
  if (typeof path !== 'string') return false;
  if (path === 'Bundle/index.windows.bundle') return true;
  if (path === 'manifest.json') return true;
  // Metro assets emitted next to the bundle (--assets-dest
  // build/assets, shipped as Bundle/assets in the installer and
  // in the payload). Safe segments only, a real file extension,
  // never a dot segment.
  // '@' inside a segment (icon@2x.png) and as a leading scope
  // marker (@scope/pkg/...) are safe Metro shapes; a bare '@'
  // or '@.' segment is not. Mirrors IsAllowedPath in HotUpdate.h.
  if (/^Bundle\/assets\/(?:@?[A-Za-z0-9][A-Za-z0-9._@-]*\/)*@?[A-Za-z0-9][A-Za-z0-9._@-]*\.[A-Za-z0-9]+$/.test(path)
      && !path.split('/').some((segment) => segment === '.' || segment === '..')) {
    return true;
  }
  // Shared Python package, including subpackages: identifier
  // segments only, .py files only.
  return /^python-app\/ytdlp\/(?:[A-Za-z0-9_]+\/)*[A-Za-z0-9_]+\.py$/.test(path);
}

// Text payloads travel as JSON strings; everything else (Metro
// assets) travels base64 so binary bytes survive intact.
function isTextHotUpdatePath(path) {
  return path === 'Bundle/index.windows.bundle'
    || path === 'manifest.json'
    || /\.py$/.test(String(path || ''));
}

function isSha256(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

/**
 * Validate a remote manifest. Returns {ok:true, manifest} or
 * {ok:false, error}. Rejects anything outside the whitelist so a
 * compromised or malformed manifest cannot write arbitrary files.
 */
function validateManifest(raw) {
  if (!raw || typeof raw !== 'object') return {ok: false, error: 'manifest-not-object'};
  if (raw.format !== 1) return {ok: false, error: 'manifest-format'};
  if (!isSha256(raw.nativeFingerprint)) return {ok: false, error: 'manifest-fingerprint'};
  if (typeof raw.sourceCommit !== 'string' || !/^[0-9a-f]{7,40}$/.test(raw.sourceCommit)) {
    return {ok: false, error: 'manifest-commit'};
  }
  if (raw.baseCommit !== undefined
      && (typeof raw.baseCommit !== 'string'
        || !/^[0-9a-f]{40}$/.test(raw.baseCommit))) {
    return {ok: false, error: 'manifest-base-commit'};
  }
  if (raw.baseVersionDisplay !== undefined
      && !/^\d+\.\d+\.\d+Testing$/.test(String(raw.baseVersionDisplay))) {
    return {ok: false, error: 'manifest-base-version'};
  }
  if (!Array.isArray(raw.files) || raw.files.length === 0
      || raw.files.length > HOTUPDATE_LIMITS.maxFiles) {
    return {ok: false, error: 'manifest-files'};
  }
  const seen = new Set();
  let totalBytes = 0;
  for (const file of raw.files) {
    if (!file || !isAllowedHotUpdatePath(file.path) || file.path === 'manifest.json') {
      return {ok: false, error: 'manifest-path:' + String(file && file.path)};
    }
    if (seen.has(file.path)) return {ok: false, error: 'manifest-duplicate:' + file.path};
    seen.add(file.path);
    if (!isSha256(file.sha256)) return {ok: false, error: 'manifest-hash:' + file.path};
    if (!Number.isInteger(file.size) || file.size <= 0
        || file.size > HOTUPDATE_LIMITS.maxFileBytes) {
      return {ok: false, error: 'manifest-size:' + file.path};
    }
    totalBytes += file.size;
    if (totalBytes > HOTUPDATE_LIMITS.maxTotalBytes) {
      return {ok: false, error: 'manifest-total-size'};
    }
  }
  if (raw.totalBytes !== undefined && raw.totalBytes !== totalBytes) {
    return {ok: false, error: 'manifest-total-mismatch'};
  }
  if (!seen.has('Bundle/index.windows.bundle')) {
    return {ok: false, error: 'manifest-no-bundle'};
  }
  return {ok: true, manifest: raw};
}

/**
 * Decide what an update check means.
 * identity: appIdentity.json content ({testing, versionDisplay,
 * baseVersionDisplay, baseCommit, nativeFingerprint}).
 * versionDisplay is the running bundle's number (the installer
 * base, or higher once a hot update is applied);
 * baseVersionDisplay/baseCommit pin the installer this bundle
 * belongs to. Main builds are never eligible.
 * localManifest: manifest of the currently applied hot update, or null
 * when running the files shipped in the installer.
 */
function parseVersionParts(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)(Testing)?$/.exec(String(text || ''));
  return match ? match.slice(1, 4).map(Number) : null;
}

function compareVersionParts(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function decideUpdate({identity, localManifest, remoteManifest}) {
  if (!identity || identity.testing !== true) {
    return {kind: 'unavailable', reason: 'not-testing'};
  }
  const valid = validateManifest(remoteManifest);
  if (!valid.ok) return {kind: 'invalid', reason: valid.error};
  const remote = valid.manifest;
  if (!isSha256(identity.nativeFingerprint)) {
    return {kind: 'needs-build', reason: 'no-local-fingerprint'};
  }
  // Ancestry/base gate: a payload is only ever for the installer
  // base it was published from (baseVersionDisplay + baseCommit,
  // stamped from hotupdate.json at publish time). A payload from
  // an older base must never load over a newer installer, even
  // with a higher version number -- its JS predates the
  // installer's fixes. A payload for a NEWER base than the
  // installed one needs that newer installer first. Legacy
  // payloads without base fields fail closed the same way.
  const baseVersion = parseVersionParts(identity.baseVersionDisplay);
  const remoteBaseVersion = parseVersionParts(remote.baseVersionDisplay);
  const baseCommitOk = typeof identity.baseCommit === 'string'
    && /^[0-9a-f]{40}$/.test(identity.baseCommit)
    && remote.baseCommit === identity.baseCommit;
  if (!baseVersion || !remoteBaseVersion || !baseCommitOk) {
    if (remoteBaseVersion && baseVersion
        && compareVersionParts(remoteBaseVersion, baseVersion) > 0) {
      return {kind: 'needs-build', reason: 'newer-base', remote};
    }
    if (remote.nativeFingerprint !== identity.nativeFingerprint
        && remoteBaseVersion && baseVersion
        && compareVersionParts(remoteBaseVersion, baseVersion) === 0) {
      return {kind: 'needs-build', reason: 'native-changed', remote};
    }
    return {kind: 'up-to-date', reason: 'stale-base', remote};
  }
  if (compareVersionParts(remoteBaseVersion, baseVersion) !== 0) {
    return compareVersionParts(remoteBaseVersion, baseVersion) > 0
      ? {kind: 'needs-build', reason: 'newer-base', remote}
      : {kind: 'up-to-date', reason: 'stale-base', remote};
  }
  // Same base: a fingerprint mismatch means native code changed
  // since this installer and only a new build can take the
  // payload. This is checked before the version comparison so
  // an equal/older-numbered payload can never mask it as
  // "up-to-date".
  if (remote.nativeFingerprint !== identity.nativeFingerprint) {
    return {kind: 'needs-build', reason: 'native-changed', remote};
  }
  // The bundled files already ARE this delivery (installer or
  // native update stamped the bundle identity with its source
  // commit): offering the same commit as a hot update would
  // re-download identical files just to record a local manifest.
  if (typeof identity.sourceCommit === 'string'
      && identity.sourceCommit
      && identity.sourceCommit === remote.sourceCommit) {
    return {kind: 'up-to-date', reason: 'same-commit', remote};
  }
  const remoteVersion = parseVersionParts(remote.versionDisplay);
  const localVersion = parseVersionParts(
    (localManifest && localManifest.versionDisplay)
      || identity.versionDisplay);
  if (!remoteVersion || !localVersion
      || compareVersionParts(remoteVersion, baseVersion) <= 0
      || compareVersionParts(remoteVersion, localVersion) < 0) {
    // Not newer than the installer base, or older than the hot
    // update already applied: never downgrade.
    return {kind: 'up-to-date', reason: 'not-newer', remote};
  }
  const localByPath = new Map(
    (localManifest && Array.isArray(localManifest.files) ? localManifest.files : [])
      .map((f) => [f.path, f.sha256]),
  );
  const changed = remote.files.filter((f) => localByPath.get(f.path) !== f.sha256);
  const removed = [...localByPath.keys()]
    .filter((p) => !remote.files.some((f) => f.path === p));
  if (changed.length === 0 && removed.length === 0) {
    return {kind: 'up-to-date', remote};
  }
  return {kind: 'update', remote, changed, removed};
}

function hotUpdateFileUrl(path) {
  if (!isAllowedHotUpdatePath(path)) return null;
  return HOTUPDATE_BASE + path;
}

// --- SHA-256 (pure JS, UTF-8 input) -------------------------------------
// Hermes has no crypto.subtle; a small audited implementation keeps the
// integrity check identical in the app and in node tests.
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function utf8Bytes(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
        bytes.push(
          0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      } else {
        bytes.push(0xef, 0xbf, 0xbd);
      }
    } else {
      bytes.push(
        0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return bytes;
}

function sha256Bytes(input) {
  const bytes = Array.from(input || []);
  const bitLength = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  // 64-bit big-endian bit length (files here are far below 2^32 bits).
  bytes.push(0, 0, 0, 0,
    (bitLength >>> 24) & 0xff, (bitLength >>> 16) & 0xff,
    (bitLength >>> 8) & 0xff, bitLength & 0xff);
  let h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
           0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Array(64);
  const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
  for (let block = 0; block < bytes.length; block += 64) {
    for (let i = 0; i < 16; i++) {
      const j = block + i * 4;
      w[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) |
              (bytes[j + 2] << 8) | bytes[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h = h.map((value, i) => (value + [a, b, c, d, e, f, g, hh][i]) >>> 0);
  }
  return h.map((value) => value.toString(16).padStart(8, '0')).join('');
}

function sha256Hex(text) {
  return sha256Bytes(utf8Bytes(String(text)));
}

// Pure-JS base64 for binary payload files (Metro assets): Hermes
// btoa availability varies by RN version, and the native side
// decodes strictly (HotUpdate.h), so encode exactly RFC 4648.
const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function base64Encode(input) {
  const bytes = input instanceof Uint8Array ? input : Uint8Array.from(input || []);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += BASE64_ALPHABET[a >> 2];
    out += BASE64_ALPHABET[((a & 0x03) << 4) | (b >> 4)];
    out += i + 1 < bytes.length
      ? BASE64_ALPHABET[((b & 0x0f) << 2) | (c >> 6)] : '=';
    out += i + 2 < bytes.length ? BASE64_ALPHABET[c & 0x3f] : '=';
  }
  return out;
}

/**
 * Human line for Profile so Davi can confirm what is actually in use.
 * status: native status + localManifest (manifest in current/), or null.
 * pending means downloaded+swapped but not yet acked by a restart, so
 * the running bundle is still the previous one — say so honestly.
 */
function describeInstalledHotUpdate(status, versionDisplay) {
  const manifest = status && status.localManifest;
  const commit = manifest && typeof manifest.sourceCommit === 'string'
    ? manifest.sourceCommit.slice(0, 7) : null;
  if (!commit) {
    return 'Arquivos em uso: instalador' +
      (versionDisplay ? ' ' + versionDisplay : '') +
      ' (sem atualização quente)';
  }
  let published = '';
  const match = typeof manifest.publishedAt === 'string' &&
    manifest.publishedAt.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) published = ` (publicada em ${match[3]}/${match[2]}/${match[1]})`;
  const version = typeof manifest.versionDisplay === 'string' &&
    manifest.versionDisplay ? manifest.versionDisplay + ' ' : '';
  if (status.pending) {
    return `Atualização quente ${version}(${commit})${published} baixada, ` +
      'aguardando reinício — ainda não está em uso';
  }
  return `Arquivos em uso: atualização quente ${version}(${commit})${published}`;
}

/**
 * Native payload manifest (nativeupdate-testing branch):
 * {
 *   format: 1, variant: 'testing',
 *   versionDisplay: '0.4.82Testing',  // DELIVERY version: the
 *     same base+commits count the hot payload uses, never the
 *     installer base alone (stamping the base hid the 0.4.82
 *     delivery: remote == installed base read as "not newer").
 *   baseVersionDisplay: '0.4.44Testing', baseCommit: '<40 hex>',
 *     // hot-update base this delivery belongs to; the payload's
 *     // bundle identity + native-fingerprint.json carry the same
 *     // pair, so the next hot payload matches without anyone
 *     // editing hotupdate.json by hand.
 *   sourceCommit: '<40 hex>', publishedAt: '<ISO>',
 *   nativeFingerprint: '<64 hex>', totalBytes: <int>,
 *   files: [{path, size, sha256}],  // whole app folder except
 *     // python/ (CPython), oauth-client.json (credential, never
 *     // published, never deleted) and *.map sourcemaps.
 *   removed: [{path, sha256}, ...],  // in the previous manifest,
 *     // gone now (sha256 = hash it shipped with, so the updater
 *     // can prove app-ownership before deleting; plain 'path'
 *     // strings also accepted); never the credential.
 *   components: [{name:'python', target:'python', version, url,
 *     sha256, size}]  // optional: the CPython tree as a pinned
 *     // zip from a GitHub release, swapped whole by the
 *     // PowerShell updater; absent = no component update in
 *     // this delivery. The publisher emits it from
 *     // installer/python-payload.json.
 * }
 * Paths are app-folder-relative, '/'-separated, no dot segments.
 */
function isSafeNativePath(path) {
  if (typeof path !== 'string' || !path || path.length > 512) return false;
  if (path.includes('\\') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    return false;
  }
  return path.split('/').every(
    (segment) => segment && segment !== '.' && segment !== '..');
}

function isCredentialPath(path) {
  return String(path || '').split('/').pop().toLowerCase()
    === 'oauth-client.json';
}

// Allowlist of what the native payload may write, mirroring
// Test-AllowedPath in installer/LomaTunes-NativeUpdate.ps1 --
// keep the two in lockstep. The publisher refuses to emit a
// path outside it, so a payload the script would reject at
// apply time fails the CI publish instead of reaching Davi.
function isAllowedNativePath(path) {
  if (!isSafeNativePath(path) || isCredentialPath(path)) return false;
  const segments = path.split('/');
  const name = segments[segments.length - 1];
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (segments.length === 1) {
    if (path === 'LomaTunesTesting.exe'
        || path === 'LomaTunes-NativeUpdate.ps1') return true;
    return ['dll', 'ico', 'txt', 'pri', 'winmd', 'xbf', 'json']
      .includes(ext);
  }
  switch (segments[0]) {
    case 'Bundle':
      return ['bundle', 'map', 'json', 'txt', 'png', 'jpg', 'jpeg',
        'gif', 'webp', 'bmp', 'svg', 'ttf', 'otf', 'woff', 'woff2',
        'ico'].includes(ext);
    case 'python-app':
      return ['py', 'json', 'txt'].includes(ext);
    case 'ffmpeg':
      return ['exe', 'dll', 'txt', 'sha256', 'json'].includes(ext);
    default:
      return false;
  }
}

function validateNativeManifest(raw) {
  const bad = (error) => ({ok: false, error});
  if (!raw || typeof raw !== 'object') return bad('native-manifest-not-object');
  if (raw.format !== 1) return bad('native-manifest-format');
  if (raw.variant !== 'testing') return bad('native-manifest-variant');
  if (!/^\d+\.\d+\.\d+Testing$/.test(String(raw.versionDisplay || ''))) {
    return bad('native-manifest-version');
  }
  if (!isSha256(raw.nativeFingerprint)) return bad('native-manifest-fingerprint');
  if (raw.sourceCommit !== undefined
      && !/^[0-9a-f]{7,40}$/.test(String(raw.sourceCommit))) {
    return bad('native-manifest-commit');
  }
  if (raw.baseVersionDisplay !== undefined
      && !/^\d+\.\d+\.\d+Testing$/.test(String(raw.baseVersionDisplay))) {
    return bad('native-manifest-base-version');
  }
  if (raw.baseCommit !== undefined
      && !/^[0-9a-f]{40}$/.test(String(raw.baseCommit))) {
    return bad('native-manifest-base-commit');
  }
  if (!Array.isArray(raw.files) || raw.files.length === 0) {
    return bad('native-manifest-files');
  }
  const seen = new Set();
  let totalBytes = 0;
  for (const file of raw.files) {
    if (!file || !isSafeNativePath(file.path)) {
      return bad('native-manifest-path:' + String(file && file.path));
    }
    // Explicit credential guard: the installed oauth-client.json
    // is never re-published and never overwritten by an update.
    if (isCredentialPath(file.path)) {
      return bad('native-manifest-credential:' + file.path);
    }
    if (!isAllowedNativePath(file.path)) {
      return bad('native-manifest-not-allowed:' + file.path);
    }
    if (seen.has(file.path)) return bad('native-manifest-duplicate:' + file.path);
    seen.add(file.path);
    if (!isSha256(file.sha256)) return bad('native-manifest-hash:' + file.path);
    if (!Number.isInteger(file.size) || file.size <= 0) {
      return bad('native-manifest-size:' + file.path);
    }
    totalBytes += file.size;
  }
  if (raw.totalBytes !== undefined && raw.totalBytes !== totalBytes) {
    return bad('native-manifest-total-mismatch');
  }
  if (raw.removed !== undefined) {
    if (!Array.isArray(raw.removed)) return bad('native-manifest-removed');
    const removedSeen = new Set();
    for (const entry of raw.removed) {
      // Entries are 'path' or {path, sha256}; the hash lets the
      // updater prove the installed file is the app-owned one
      // the previous manifest shipped before deleting it.
      const path = typeof entry === 'string' ? entry
        : entry && entry.path;
      if (!isSafeNativePath(path) || isCredentialPath(path)
          || seen.has(path) || removedSeen.has(path)
          || (entry && typeof entry === 'object'
            && entry.sha256 !== undefined && !isSha256(entry.sha256))) {
        return bad('native-manifest-removed:' + String(path));
      }
      removedSeen.add(path);
    }
  }
  if (raw.components !== undefined) {
    // Mirror of the components[] gate in
    // installer/LomaTunes-NativeUpdate.ps1 (MaxComponents = 2,
    // MaxComponentZipBytes = 128MB): only the CPython tree, as a
    // pinned zip from a GitHub release. A component the script
    // would reject at apply time must fail validation here, so
    // the publisher never emits an offered-but-unapplyable one.
    if (!Array.isArray(raw.components) || raw.components.length > 2) {
      return bad('native-manifest-components');
    }
    const componentSeen = new Set();
    for (const entry of raw.components) {
      if (!entry || typeof entry !== 'object'
          || entry.name !== 'python'
          || (entry.target !== undefined && entry.target !== 'python')
          || componentSeen.has(entry.name)
          || !/^[A-Za-z0-9._+-]+$/.test(String(entry.version || ''))
          || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\//
            .test(String(entry.url || ''))
          || !isSha256(entry.sha256)
          || !Number.isInteger(entry.size) || entry.size <= 0
          || entry.size > 128 * 1024 * 1024) {
        return bad('native-manifest-component:'
          + String(entry && entry.name));
      }
      componentSeen.add(entry.name);
    }
  }
  return {ok: true, manifest: raw};
}

/**
 * Native payload decision: offer when the delivery's fingerprint
 * differs from the INSTALLED native and its delivery version is
 * newer than the installed native version. The installed version
 * comes from native-fingerprint.json next to the exe
 * (installedNative: {nativeFingerprint, versionDisplay,
 * sourceCommit, baseVersionDisplay, baseCommit}) when the caller
 * provides it; the bundle identity carries the same delivery
 * version/commit, so it is the fallback. Installations from
 * before the fingerprint file carried a delivery version fall
 * back to the identity/base version: delivery 0.4.82 over base
 * 0.4.44 with a different fingerprint must offer (the exact case
 * the old base comparison hid). Same fingerprint = already on
 * that native; older delivery = never downgrade. An equal
 * version from a different commit (count reused after a rewrite)
 * still offers, mirroring the hot collision rule; applying it
 * lands on the remote fingerprint, so it cannot loop.
 *
 * failedUpdate is the parsed update-failed.json the PowerShell
 * updater writes in the Testing data folder when a delivery
 * fails boot confirmation and is rolled back ({toVersion,
 * nativeFingerprint}): that exact version+fingerprint is never
 * offered again (the script also refuses to reapply it), while
 * a newer delivery -- or the same version rebuilt with another
 * fingerprint -- still offers normally.
 */
function decideNativeUpdate(
    {identity, nativeManifest, installedNative, failedUpdate}) {
  if (!identity || identity.testing !== true) {
    return {kind: 'unavailable', reason: 'not-testing'};
  }
  const valid = validateNativeManifest(nativeManifest);
  if (!valid.ok) {
    return {kind: 'unavailable', reason: 'native-manifest-invalid',
      error: valid.error};
  }
  const m = valid.manifest;
  const installed = installedNative && typeof installedNative === 'object'
    ? installedNative : null;
  const installedFingerprint = installed
      && isSha256(installed.nativeFingerprint)
    ? installed.nativeFingerprint : identity.nativeFingerprint;
  const installedVersionDisplay =
    (installed && parseVersionParts(installed.versionDisplay)
      && installed.versionDisplay)
    || (parseVersionParts(identity.versionDisplay)
      && identity.versionDisplay)
    || (parseVersionParts(identity.baseVersionDisplay)
      && identity.baseVersionDisplay)
    || null;
  if (m.nativeFingerprint === installedFingerprint) {
    return {kind: 'up-to-date', reason: 'same-native', remote: m,
      installedVersionDisplay};
  }
  if (failedUpdate && typeof failedUpdate === 'object'
      && String(failedUpdate.toVersion
          || failedUpdate.versionDisplay || '') === m.versionDisplay
      && failedUpdate.nativeFingerprint === m.nativeFingerprint) {
    return {kind: 'up-to-date', reason: 'previous-boot-failed',
      remote: m, installedVersionDisplay};
  }
  const remoteVersion = parseVersionParts(m.versionDisplay);
  const installedVersion = parseVersionParts(installedVersionDisplay);
  if (!remoteVersion || !installedVersion) {
    return {kind: 'up-to-date', reason: 'native-not-newer', remote: m,
      installedVersionDisplay};
  }
  const cmp = compareVersionParts(remoteVersion, installedVersion);
  if (cmp > 0) {
    return {kind: 'native-update', remote: m, installedVersionDisplay};
  }
  const installedCommit = (installed && installed.sourceCommit)
    || identity.sourceCommit || null;
  if (cmp === 0 && m.sourceCommit && installedCommit
      && m.sourceCommit !== installedCommit) {
    return {kind: 'native-update', reason: 'same-version-new-commit',
      remote: m, installedVersionDisplay};
  }
  return {kind: 'up-to-date', reason: 'native-not-newer', remote: m,
    installedVersionDisplay};
}

/** Classify one native-update-result.json read for the run the
 * app just launched. A result from another run (stale id) or an
 * unreadable one is 'waiting', never a terminal outcome: only
 * this run's failed/succeeded/up-to-date ends the wait. That is
 * what unsticks the pop-up when the updater dies before closing
 * the app (0.4.85Testing parse error, Davi video 2026-12-29). */
function classifyNativeUpdateResult(result, resultId) {
  if (!result || typeof result !== 'object'
      || !resultId || String(result.resultId || '') !== String(resultId)) {
    return {kind: 'waiting'};
  }
  const message = typeof result.message === 'string'
    ? result.message : '';
  if (result.state === 'failed') {
    return {kind: 'failed', stage: result.stage || '',
      message: message || 'A atualização falhou. O aplicativo '
        + 'continua utilizável nesta versão.'};
  }
  if (result.state === 'up-to-date') {
    return {kind: 'up-to-date', stage: result.stage || '',
      message: message || 'Você já está na versão mais recente.'};
  }
  if (result.state === 'succeeded') {
    return {kind: 'succeeded', stage: result.stage || '', message};
  }
  return {kind: 'running', stage: result.stage || '', message};
}

module.exports = {
  HOTUPDATE_BASE,
  HOTUPDATE_MANIFEST_URL,
  NATIVEUPDATE_MANIFEST_URL,
  decideNativeUpdate,
  classifyNativeUpdateResult,
  validateNativeManifest,
  isSafeNativePath,
  isAllowedNativePath,
  HOTUPDATE_LIMITS,
  isAllowedHotUpdatePath,
  isTextHotUpdatePath,
  validateManifest,
  decideUpdate,
  parseVersionParts,
  compareVersionParts,
  hotUpdateFileUrl,
  sha256Hex,
  sha256Bytes,
  base64Encode,
  utf8Bytes,
  describeInstalledHotUpdate,
};
