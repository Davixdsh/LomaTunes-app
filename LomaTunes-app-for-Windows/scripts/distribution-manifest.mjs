#!/usr/bin/env node
/**
 * Distribution manifest: SHA-256 + size of every file in the
 * assembled distribution folder, shipped inside it as
 * distribution-manifest.json.
 *
 *   node scripts/distribution-manifest.mjs write <distDir>
 *   node scripts/distribution-manifest.mjs verify <distDir> [options]
 *     --exe <name>            exactly this one .exe at the root
 *     --require <rel>         required file (repeatable)
 *     --forbid <rel>          path that must not exist (repeatable)
 *
 * The workflow regenerates it after the LAST distribution
 * mutation (FFmpeg staging, Testing rename, native fingerprint)
 * and verifies it before makensis, so the manifest the installer
 * carries describes the exact bytes being packaged. The NSIS
 * installer verifies the staged copy and the installed copy
 * against it (installer/distribution-files.ps1), uses the
 * previous install's copy to tell obsolete app files from user
 * files during reconciliation, and the uninstaller deletes only
 * the files it lists. It never lists itself.
 */
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const MANIFEST_NAME = 'distribution-manifest.json';

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function listDistributionFiles(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, {withFileTypes: true}).sort(
    (a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listDistributionFiles(full, base, out);
    } else if (entry.isFile()) {
      const rel = path.relative(base, full).replace(/\\/g, '/');
      if (rel !== MANIFEST_NAME) out.push(rel);
    }
  }
  return out.sort();
}

export function buildDistributionManifest(dir) {
  const files = listDistributionFiles(dir).map((rel) => {
    const data = fs.readFileSync(path.join(dir, rel));
    return {path: rel, size: data.length, sha256: sha256(data)};
  });
  return {
    format: 1,
    app: 'LomaTunes',
    platform: 'windows-x64',
    files,
    totalBytes: files.reduce((sum, f) => sum + f.size, 0),
  };
}

export function writeDistributionManifest(dir) {
  const manifest = buildDistributionManifest(dir);
  fs.writeFileSync(
    path.join(dir, MANIFEST_NAME),
    JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

const BUILD_ONLY_EXT = new Set([
  '.pdb', '.lib', '.exp', '.ipdb', '.iobj', '.ilk', '.obj', '.binlog',
]);

/**
 * Verify a distribution folder against its manifest plus the
 * structural rules the installer relies on. Returns a list of
 * problems (empty = valid) instead of throwing on the first, so
 * CI reports every defect in one run.
 */
export function verifyDistribution(dir, options = {}) {
  const problems = [];
  const manifestPath = path.join(dir, MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) {
    return [`${MANIFEST_NAME} missing in ${dir}`];
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    return [`${MANIFEST_NAME} is not valid JSON: ${e.message}`];
  }
  if (manifest.format !== 1 || !Array.isArray(manifest.files)) {
    return [`${MANIFEST_NAME} has an unknown format`];
  }
  const seen = new Set();
  for (const file of manifest.files) {
    if (!file || typeof file.path !== 'string'
        || file.path.includes('..') || path.isAbsolute(file.path)) {
      problems.push(`manifest lists an unsafe path: ${file && file.path}`);
      continue;
    }
    if (seen.has(file.path)) {
      problems.push(`manifest lists ${file.path} twice`);
      continue;
    }
    seen.add(file.path);
    const full = path.join(dir, file.path);
    if (!fs.existsSync(full)) {
      problems.push(`missing file listed in manifest: ${file.path}`);
      continue;
    }
    const data = fs.readFileSync(full);
    if (data.length !== file.size) {
      problems.push(
        `size mismatch: ${file.path} is ${data.length}, ` +
        `manifest says ${file.size}`);
    } else if (sha256(data) !== file.sha256) {
      problems.push(`SHA-256 mismatch: ${file.path}`);
    }
    if (BUILD_ONLY_EXT.has(path.extname(file.path).toLowerCase())) {
      problems.push(`build-only file in distribution: ${file.path}`);
    }
  }
  // Extra files on disk that the manifest does not list: the
  // installer stages/verifies/reconciles and the uninstaller
  // deletes by manifest, so an unlisted file would ship
  // unverified and survive uninstall. Flag every one (the
  // manifest itself is excluded by listDistributionFiles).
  for (const rel of listDistributionFiles(dir)) {
    if (!seen.has(rel)) {
      problems.push(`extra file not in manifest: ${rel}`);
      if (BUILD_ONLY_EXT.has(path.extname(rel).toLowerCase())) {
        problems.push(`build-only file in distribution: ${rel}`);
      }
    }
  }
  for (const rel of options.require ?? []) {
    if (!fs.existsSync(path.join(dir, rel))) {
      problems.push(`required file missing: ${rel}`);
    } else if (!seen.has(rel.replace(/\\/g, '/'))) {
      problems.push(`required file not in manifest: ${rel}`);
    }
  }
  for (const rel of options.forbid ?? []) {
    if (fs.existsSync(path.join(dir, rel))) {
      problems.push(`forbidden path present: ${rel}`);
    }
  }
  if (options.exe) {
    const exes = fs.readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith('.exe'));
    if (exes.length !== 1 || exes[0] !== options.exe) {
      problems.push(
        `distribution must contain exactly ${options.exe} at the ` +
        `root, found: ${exes.join(', ') || '(none)'}`);
    }
  }
  return problems;
}

function main(argv) {
  const [command, dir] = argv.slice(2);
  if (!dir || (command !== 'write' && command !== 'verify')) {
    console.error(
      'usage: distribution-manifest.mjs write|verify <distDir> ' +
      '[--exe <name>] [--require <rel>]... [--forbid <rel>]...');
    process.exit(1);
  }
  const resolved = path.resolve(dir);
  if (command === 'write') {
    const manifest = writeDistributionManifest(resolved);
    console.log(
      `distribution-manifest: ${manifest.files.length} files, ` +
      `${manifest.totalBytes} bytes -> ${path.join(resolved, MANIFEST_NAME)}`);
    return;
  }
  const options = {require: [], forbid: []};
  const args = argv.slice(4);
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] === '--exe') options.exe = args[i + 1];
    else if (args[i] === '--require') options.require.push(args[i + 1]);
    else if (args[i] === '--forbid') options.forbid.push(args[i + 1]);
    else {
      console.error(`unknown option: ${args[i]}`);
      process.exit(1);
    }
  }
  const problems = verifyDistribution(resolved, options);
  if (problems.length) {
    for (const problem of problems) console.error(`distribution: ${problem}`);
    process.exit(1);
  }
  console.log(`distribution verified: ${resolved}`);
}

if (process.argv[1]
    && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv);
}
