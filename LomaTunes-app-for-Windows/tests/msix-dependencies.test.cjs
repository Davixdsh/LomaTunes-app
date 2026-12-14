// MSIX sideload dependency selection, cache and timing wiring.
//
// Regression covered: the 2026-12-14 install test passed every file in
// Dependencies\ (x86 AND x64 variants of the same framework packages)
// to Add-AppxPackage, which failed with 0x80073CF9 ("the same package
// ... is specified multiple times"). The package itself was fine.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const workflow = fs.readFileSync(
  path.join(root, '..', '.github', 'workflows', 'lomatunes-windows.yml'),
  'utf8');
const selector = fs.readFileSync(
  path.join(root, 'scripts', 'msix-dependencies.ps1'), 'utf8');

// Port of Select-MsixDependencies (scripts/msix-dependencies.ps1) so the
// selection rules are exercised without a Windows runner.
function select(files) {
  const usable = [];
  for (const file of files) {
    const base = file.split(/[\\/]/).pop().replace(/\.(msix|appx)$/i, '');
    const parts = base.split('_');
    const segments = file.split(/[\\/]/);
    let arch = null;
    const depIndex = segments.indexOf('Dependencies');
    if (depIndex >= 0 && depIndex + 1 < segments.length) {
      const folder = segments[depIndex + 1].toLowerCase();
      if (['x64', 'x86', 'arm', 'arm64', 'neutral'].includes(folder)) arch = folder;
      else if (folder === 'win32') arch = 'x86';
    }
    if (!arch) {
      arch = parts.find(p =>
        ['x64', 'x86', 'arm', 'arm64', 'neutral'].includes(p));
    }
    if (arch === 'x64' || arch === 'neutral') {
      usable.push({ file, name: base.includes('_') ? parts[0] : base, version: parts[1], arch });
    }
  }
  if (usable.length === 0) throw new Error('no usable dependencies');
  const byIdentity = new Map();
  for (const item of usable) {
    const key = `${item.name}|${item.arch}`;
    const current = byIdentity.get(key);
    if (!current || item.version > current.version) byIdentity.set(key, item);
  }
  return [...byIdentity.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(item => item.file);
}

const deps = [
  'Dependencies\\Microsoft.WindowsAppRuntime.1.8_8000.859.21.0_x86__8wekyb3d8bbwe.msix',
  'Dependencies\\Microsoft.WindowsAppRuntime.1.8_8000.859.21.0_x64__8wekyb3d8bbwe.msix',
  'Dependencies\\Microsoft.VCLibs.140.00_14.0.33519.0_x86__8wekyb3d8bbwe.appx',
  'Dependencies\\Microsoft.VCLibs.140.00_14.0.33519.0_x64__8wekyb3d8bbwe.appx',
  'Dependencies\\Microsoft.UI.Xaml.2.8_8.2501.31001.0_x64__8wekyb3d8bbwe.appx',
];

test('only x64 dependencies are selected, x86 variants dropped', () => {
  const selected = select(deps);
  assert.equal(selected.length, 3);
  assert.ok(selected.every(f => f.includes('_x64__')));
});

test('real packaging layout: architecture folder selects x64 only', () => {
  const real = [
    'AppPackages\\LomaTunesWindows.Package_1.0.0.0_x64_Test\\Dependencies\\ARM64\\Microsoft.VCLibs.ARM64.14.00.appx',
    'AppPackages\\LomaTunesWindows.Package_1.0.0.0_x64_Test\\Dependencies\\ARM64\\Microsoft.WindowsAppRuntime.1.8.msix',
    'AppPackages\\LomaTunesWindows.Package_1.0.0.0_x64_Test\\Dependencies\\win32\\Microsoft.WindowsAppRuntime.1.8.msix',
    'AppPackages\\LomaTunesWindows.Package_1.0.0.0_x64_Test\\Dependencies\\x64\\Microsoft.VCLibs.x64.14.00.appx',
    'AppPackages\\LomaTunesWindows.Package_1.0.0.0_x64_Test\\Dependencies\\x64\\Microsoft.VCLibs.x64.14.00.Desktop.appx',
    'AppPackages\\LomaTunesWindows.Package_1.0.0.0_x64_Test\\Dependencies\\x64\\Microsoft.WindowsAppRuntime.1.8.msix',
    'AppPackages\\LomaTunesWindows.Package_1.0.0.0_x64_Test\\Dependencies\\x86\\Microsoft.VCLibs.x86.14.00.appx',
    'AppPackages\\LomaTunesWindows.Package_1.0.0.0_x64_Test\\Dependencies\\x86\\Microsoft.WindowsAppRuntime.1.8.msix',
  ];
  const selected = select(real);
  assert.equal(selected.length, 3);
  assert.ok(selected.every(f => f.includes('\\Dependencies\\x64\\')));
});

test('architecture-neutral dependencies are kept', () => {
  const selected = select([
    ...deps,
    'Dependencies\\Microsoft.NET.Native.Framework.2.2_2.2.29512.0_neutral__8wekyb3d8bbwe.appx',
  ]);
  assert.equal(selected.length, 4);
  assert.ok(selected.some(f => f.includes('_neutral__')));
});

test('duplicate identities are de-duplicated, highest version wins', () => {
  const selected = select([
    'Dependencies\\Microsoft.VCLibs.140.00_14.0.30035.0_x64__8wekyb3d8bbwe.appx',
    'Dependencies\\Microsoft.VCLibs.140.00_14.0.33519.0_x64__8wekyb3d8bbwe.appx',
  ]);
  assert.deepEqual(selected, [
    'Dependencies\\Microsoft.VCLibs.140.00_14.0.33519.0_x64__8wekyb3d8bbwe.appx',
  ]);
});

test('no usable dependency fails clearly instead of installing bare', () => {
  assert.throws(() => select([
    'Dependencies\\Microsoft.WindowsAppRuntime.1.8_8000.859.21.0_x86__8wekyb3d8bbwe.msix',
  ]), /no usable/);
  assert.match(selector, /No x64 or architecture-neutral/);
});

test('workflow installs through the selector, never raw Dependencies', () => {
  assert.match(workflow, /Select-MsixDependencies -Files \$depFiles/);
  assert.match(workflow, /msix-dependencies\.ps1/);
  assert.doesNotMatch(workflow, /-DependencyPath \$depFiles/);
});

test('caches cover downloads only, keyed by version and hashes', () => {
  assert.match(workflow, /actions\/cache\/(restore|save)@v4/);
  assert.match(workflow, /windows-x64-cpython-3\.12\.10/);
  assert.match(workflow, /windows-x64-pip-py3\.12\.10-\$\{\{ hashFiles/);
  assert.match(workflow, /windows-x64-nuget-\$\{\{ hashFiles/);
  assert.match(workflow, /cache: npm/);
  // Never cache signing material or a previous MSIX.
  assert.doesNotMatch(workflow, /path:.*\.pfx/);
  assert.doesNotMatch(workflow, /path:.*AppPackages/);
});

test('timing marks and summary report are wired', () => {
  for (const mark of ['cache_restore_start', 'cache_restore_end',
    'deps_prep_end', 'msbuild_start', 'msbuild_end', 'inspect_end',
    'install_end', 'publish_end']) {
    assert.match(workflow, new RegExp(`workflow-timing\\.ps1 mark ${mark}`));
  }
  assert.match(workflow, /workflow-timing\.ps1 report/);
});
