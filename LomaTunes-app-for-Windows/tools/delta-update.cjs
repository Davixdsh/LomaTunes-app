// Delta update packaging for LomaTunes for Windows.
//
// Every published version ships, next to the full Setup, two extra
// Release assets generated here:
//   update-manifest-<version>.json  SHA-256 + size of every file in the
//                                   distribution, plus the pinned Python
//                                   payload identity.
//   LomaTunes-Update-<version>.zip  only the files whose hash changed
//                                   versus the previous published
//                                   manifest, plus delta.json listing
//                                   changed/removed paths.
// The installed app carries update-manifest.json in its folder, and
// installer\LomaTunes-Update.ps1 compares hashes, downloads only the
// delta, verifies every file after applying, and falls back to the
// full Setup whenever anything does not line up (skipped versions,
// missing delta, hash mismatch). User data and the cover cache live
// outside the app folder and are never touched by an update.
//
// CLI (run by .github/workflows/lomatunes-windows.yml):
//   node tools/delta-update.cjs manifest --dir dist/LomaTunes \
//     --version 0.3.2 --payload-json installer/python-payload.json \
//     --out dist/LomaTunes/update-manifest.json
//   node tools/delta-update.cjs delta --dir dist/LomaTunes \
//     --manifest dist/LomaTunes/update-manifest.json \
//     --previous previous-manifest.json \
//     --out-zip installer/Output/LomaTunes-Update-0.3.2.zip \
//     --out-manifest installer/Output/update-manifest-0.3.2.json
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const MANIFEST_NAME = 'update-manifest.json';
const DELTA_META_NAME = 'delta.json';

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function listFiles(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, base, out);
    else if (entry.isFile()) {
      const rel = path.relative(base, full).split(path.sep).join('/');
      // The manifest never lists itself (it is written into the dist
      // folder so the installed copy knows its own file hashes).
      if (rel !== MANIFEST_NAME) out.push(rel);
    }
  }
  return out.sort();
}

function buildManifest(dir, version, pythonPayload) {
  const files = listFiles(dir).map((rel) => {
    const data = fs.readFileSync(path.join(dir, rel));
    return { path: rel, size: data.length, sha256: sha256(data) };
  });
  return {
    format: 1,
    app: 'LomaTunes',
    platform: 'windows-x64',
    version,
    pythonPayload: pythonPayload
      ? {
          version: pythonPayload.version,
          url: pythonPayload.url,
          sha256: String(pythonPayload.sha256).toLowerCase(),
          size: pythonPayload.size,
        }
      : null,
    files,
    totalBytes: files.reduce((sum, f) => sum + f.size, 0),
    delta: null,
  };
}

// Files that must be downloaded to go from `previous` to `next`:
// new paths and paths whose hash changed. Removed paths are deleted
// by the updater (only when they were in the previous manifest).
function diffManifests(previous, next) {
  const before = new Map(
    (previous ? previous.files : []).map((f) => [f.path, f.sha256]),
  );
  const after = new Map(next.files.map((f) => [f.path, f.sha256]));
  const changed = next.files
    .filter((f) => before.get(f.path) !== f.sha256)
    .map((f) => f.path);
  const removed = [...before.keys()].filter((p) => !after.has(p));
  const changedBytes = next.files
    .filter((f) => changed.includes(f.path))
    .reduce((sum, f) => sum + f.size, 0);
  return { changed, removed, changedBytes };
}

// --- Minimal deterministic ZIP writer (deflate) ---------------------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipBuffer(entries) {
  // entries: [{ name, data: Buffer }] with forward-slash names.
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10); // fixed time/date: deterministic zip
    local.writeUInt16LE(0x21, 12); // 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, compressed);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(8, 10);
    header.writeUInt16LE(0, 12);
    header.writeUInt16LE(0x21, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(compressed.length, 20);
    header.writeUInt32LE(data.length, 24);
    header.writeUInt16LE(nameBuf.length, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  const centralSize = central.reduce((sum, b) => sum + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...central, end]);
}

function buildDelta(dir, manifest, previous) {
  const { changed, removed, changedBytes } = diffManifests(previous, manifest);
  const meta = {
    format: 1,
    fromVersion: previous ? previous.version : null,
    toVersion: manifest.version,
    files: changed,
    removed,
  };
  const entries = changed.map((rel) => ({
    name: rel,
    data: fs.readFileSync(path.join(dir, rel)),
  }));
  entries.push({
    name: DELTA_META_NAME,
    data: Buffer.from(`${JSON.stringify(meta, null, 2)}\n`, 'utf8'),
  });
  const zip = zipBuffer(entries);
  return { zip, meta, changedBytes };
}

function argValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : null;
}

function main(argv) {
  const command = argv[2];
  if (command === 'manifest') {
    const dir = argValue(argv, '--dir');
    const version = argValue(argv, '--version');
    const payloadPath = argValue(argv, '--payload-json');
    const out = argValue(argv, '--out');
    const payload = payloadPath
      ? JSON.parse(fs.readFileSync(payloadPath, 'utf8'))
      : null;
    const manifest = buildManifest(dir, version, payload);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(
      `update-manifest ${version}: ${manifest.files.length} files, ` +
        `${manifest.totalBytes} bytes -> ${out}`,
    );
    return;
  }
  if (command === 'delta') {
    const dir = argValue(argv, '--dir');
    const manifest = JSON.parse(
      fs.readFileSync(argValue(argv, '--manifest'), 'utf8'),
    );
    const previousPath = argValue(argv, '--previous');
    const previous =
      previousPath && fs.existsSync(previousPath)
        ? JSON.parse(fs.readFileSync(previousPath, 'utf8'))
        : null;
    const outZip = argValue(argv, '--out-zip');
    const outManifest = argValue(argv, '--out-manifest');
    const { zip, meta, changedBytes } = buildDelta(dir, manifest, previous);
    fs.mkdirSync(path.dirname(outZip), { recursive: true });
    fs.writeFileSync(outZip, zip);
    manifest.delta = {
      file: path.basename(outZip),
      sha256: sha256(zip),
      size: zip.length,
      fromVersion: meta.fromVersion,
      changedFiles: meta.files.length,
      removedFiles: meta.removed.length,
    };
    fs.mkdirSync(path.dirname(outManifest), { recursive: true });
    fs.writeFileSync(outManifest, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(
      `delta ${meta.fromVersion || '(none)'} -> ${meta.toVersion}: ` +
        `${meta.files.length} changed (${changedBytes} bytes raw), ` +
        `${meta.removed.length} removed, zip ${zip.length} bytes -> ${outZip}`,
    );
    return;
  }
  throw new Error(`unknown command: ${command || '(none)'}`);
}

if (require.main === module) main(process.argv);

module.exports = {
  MANIFEST_NAME,
  DELTA_META_NAME,
  sha256,
  crc32,
  listFiles,
  buildManifest,
  diffManifests,
  zipBuffer,
  buildDelta,
};
