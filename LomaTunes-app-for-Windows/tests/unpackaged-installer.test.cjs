// Static contract tests for the unpackaged Win32 distribution and the
// Inno Setup installer that replaced the MSIX. These prove the project
// is configured correctly; only a real Windows build + install run
// (workflow target "installer") proves it end to end.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(root, rel));

test('app project is unpackaged and produces LomaTunes.exe', () => {
  const vcxproj = read('windows/LomaTunesWindows/LomaTunesWindows.vcxproj');
  assert.match(vcxproj, /<AppxPackage>false<\/AppxPackage>/);
  assert.match(vcxproj, /<WindowsPackageType>None<\/WindowsPackageType>/);
  assert.match(vcxproj, /<WindowsAppSDKSelfContained>false<\/WindowsAppSDKSelfContained>/);
  assert.match(vcxproj, /<TargetName>LomaTunes<\/TargetName>/);
  // Explicit Bootstrapper call in WinMain: auto-initializer must be off
  // so initialization happens exactly once, with error handling.
  assert.match(vcxproj, /<WindowsAppSdkBootstrapInitialize>false<\/WindowsAppSdkBootstrapInitialize>/);
});

test('WinMain initializes Bootstrapper and AsyncStorage path without package identity', () => {
  const cpp = read('windows/LomaTunesWindows/LomaTunesWindows.cpp');
  assert.match(cpp, /MddBootstrapInitialize2\(/);
  assert.match(cpp, /WINDOWSAPPSDK_RELEASE_MAJORMINOR/);
  assert.match(cpp, /MddBootstrapShutdown\(\)/);
  // COM initialized before the Bootstrapper call (documented requirement).
  assert.ok(cpp.indexOf('init_apartment') < cpp.indexOf('MddBootstrapInitialize2'));
  // AsyncStorage must not fall back to ApplicationData::Current().
  assert.match(cpp, /React-Native-Community-Async-Storage-Database-Path/);
  assert.match(cpp, /FOLDERID_LocalAppData/);
  assert.doesNotMatch(cpp, /Package\.Current|ms-appx:/);
});

test('no MSIX packaging infrastructure remains', () => {
  assert.equal(exists('windows/LomaTunesWindows.Package'), false);
  assert.equal(exists('scripts/msix-dependencies.ps1'), false);
  const sln = read('windows/LomaTunesWindows.sln');
  assert.doesNotMatch(sln, /wapproj|LomaTunesWindows\.Package/);
  assert.match(sln, /LomaTunesWindows\.vcxproj/);
  assert.match(sln, /ReactNativeAsyncStorage\.vcxproj/);
  const workflow = read('../.github/workflows/lomatunes-windows.yml');
  assert.doesNotMatch(workflow, /Add-AppxPackage|AppxPackage|dev\.pfx|LomaTunes-dev\.cer|msix/i);
});

test('distribution script validates required files and rejects build artifacts', () => {
  const script = read('scripts/prepare-distribution.ps1');
  for (const must of [
    'LomaTunes.exe',
    'Bundle\\index.windows.bundle',
    'Microsoft.WindowsAppRuntime.Bootstrap.dll',
    'python\\python312.dll',
    'python\\vcruntime140.dll',
    'yt_dlp\\__init__.py',
    'python-app\\ytdlp\\main.py',
  ]) {
    assert.ok(script.includes(must), `distribution script must require ${must}`);
  }
  assert.match(script, /python\\include/);
  assert.match(script, /python\\libs/);
  assert.match(script, /dumpbin/);
  assert.match(script, /App-local VC\+\+ runtime/);
  assert.match(script, /'msvcp140\.dll'/);
  assert.match(script, /exactly LomaTunes\.exe/);
});

test('prerequisites come only from official Microsoft sources, signature-checked', () => {
  const script = read('scripts/download-prereqs.ps1');
  assert.match(script, /https:\/\/aka\.ms\/windowsappsdk\/1\.8\/latest\/windowsappruntimeinstall-x64\.exe/);
  assert.doesNotMatch(script, /vc_redist/);
  assert.match(script, /Get-AuthenticodeSignature/);
  assert.match(script, /Microsoft Corporation/);
  // WebView2 was audited as not needed; it must not sneak back in.
  assert.doesNotMatch(script, /WebView2.*\.exe|MicrosoftEdgeWebview2Setup/i);
});

test('Inno Setup script: per-user install, shortcuts, prerequisites, data preserved', () => {
  const iss = read('installer/LomaTunes.iss');
  assert.match(iss, /OutputBaseFilename=LomaTunes-Setup-\{#AppVersion\}/);
  assert.match(iss, /DefaultDirName=\{localappdata\}\\Programs\\LomaTunes/);
  assert.match(iss, /PrivilegesRequired=lowest/);
  assert.match(iss, /ArchitecturesAllowed=x64compatible/);
  // Start Menu shortcut always; desktop shortcut opt-in, unchecked.
  assert.match(iss, /\{userprograms\}\\LomaTunes/);
  assert.match(iss, /Name: "desktopicon"[^]*Flags: unchecked/);
  assert.match(iss, /\{userdesktop\}\\LomaTunes[^]*Tasks: desktopicon/);
  // Embedded prerequisite (offline build); VC++ runtime is app-local.
  assert.match(iss, /windowsappruntimeinstall-x64\.exe"; Flags: dontcopy/);
  assert.doesNotMatch(iss, /vc_redist/);
  // Online build: Microsoft prerequisites only from official aka.ms
  // links with Authenticode verification, Python payload only from
  // the public dependances repository with pinned SHA-256.
  assert.match(iss, /OnlineInstaller/);
  assert.match(iss, /https:\/\/aka\.ms\/windowsappsdk\/1\.8\/latest\/windowsappruntimeinstall-x64\.exe/);
  assert.match(iss, /Get-AuthenticodeSignature/);
  assert.match(iss, /Microsoft Corporation/);
  assert.match(iss, /PythonPayloadUrl/);
  assert.match(iss, /PythonPayloadSha256/);
  assert.match(iss, /Get-FileHash/);
  assert.match(iss, /Expand-Archive/);
  assert.match(iss, /LomaTunes-Python-dependances/);
  assert.match(iss, /lomatunes-setup-step\.ps1/);
  const payload = JSON.parse(read('installer/python-payload.json'));
  assert.match(payload.url, /^https:\/\/github\.com\/Davixdsh\/LomaTunes-Python-dependances\/releases\/download\//);
  assert.match(payload.sha256, /^[0-9A-Fa-f]{64}$/);
  assert.match(iss, /WinAppRuntime18Installed/);
  assert.match(iss, /Microsoft\.WindowsAppRuntime\.1\.8_/);
  // Per-user detection + unelevated runtime install: no UAC prompt.
  assert.match(iss, /Get-AppxPackage -Name ''Microsoft\.WindowsAppRuntime\.1\.8''/);
  assert.doesNotMatch(iss, /ShellExec\('runas'/);
  assert.match(iss, /ShellExec\('open'/);
  assert.match(iss, /--quiet/);
  // Visible download progress: percent, MB downloaded/total, MB/s.
  assert.match(iss, /DownloadTemporaryFile\(Url, FileName, RequiredSha256, @OnDownloadProgress\)/);
  assert.match(iss, /OnDownloadProgress/);
  assert.match(iss, /MB\/s/);
  assert.match(iss, /ProgressGauge\.Position/);
  assert.doesNotMatch(iss, /Invoke-WebRequest/);
  // Uninstaller exists (Inno default) and user data survives by default.
  assert.match(iss, /UninstallDisplayName=LomaTunes/);
  assert.match(iss, /UninstallDisplayIcon=\{app\}\\LomaTunes\.ico/);
  assert.equal((iss.match(/IconFilename: "\{app\}\\LomaTunes\.ico"/g) || []).length, 2);
  assert.match(iss, /CurUninstallStepChanged/);
  assert.match(iss, /MB_DEFBUTTON2/);
});

test('workflow builds installer, tests install/uninstall, uploads Setup artifact', () => {
  const workflow = read('../.github/workflows/lomatunes-windows.yml');
  assert.match(workflow, /options: \[debug, release, installer, all\]/);
  assert.match(workflow, /options: \[online, offline\]/);
  assert.match(workflow, /prepare-distribution\.ps1 -ExcludePython/);
  assert.match(workflow, /python-payload\.json/);
  assert.match(workflow, /prepare-distribution\.ps1/);
  assert.match(workflow, /download-prereqs\.ps1/);
  assert.match(workflow, /ISCC\.exe/);
  assert.match(workflow, /LomaTunes-Setup-\$version\.exe/);
  assert.doesNotMatch(workflow, /Output\\LomaTunes-Setup\.exe/);
  assert.match(workflow, /actions\/upload-artifact/);
  // Prerelease publishing happens only in the installer target, after
  // the install test step (success() gate), with the Setup as asset.
  assert.match(workflow, /NPM_CONFIG_CACHE=\$env:RUNNER_TEMP\\lomatunes-npm-cache/);
  assert.equal((workflow.match(/runner\.temp.*lomatunes-npm-cache/g) || []).length, 2);
  assert.match(workflow, /gh release create/);
  assert.match(workflow, /--prerelease/);
});

test('Release defines BUNDLE so installed app never waits for Metro', () => {
  const vcxproj = read('windows/LomaTunesWindows/LomaTunesWindows.vcxproj');
  assert.match(vcxproj, /NDEBUG;BUNDLE;/);
  const cpp = read('windows/LomaTunesWindows/LomaTunesWindows.cpp');
  assert.match(cpp, /#if BUNDLE[\s\S]{0,120}settings\.UseFastRefresh\(false\)/);
  assert.match(cpp, /startup\.log/);
  assert.match(cpp, /InstanceLoaded/);
  assert.match(cpp, /NativeLogger/);
});

test('installer mirrors LomaTube: per-user, nine languages, welcome/dir/tasks flow', () => {
  const iss = read('installer/LomaTunes.iss');
  assert.match(iss, /AppPublisher=ThisIsLoma/);
  assert.match(iss, /DisableWelcomePage=no/);
  for (const lang of ['BrazilianPortuguese','Spanish','French','German','Italian','Japanese','Korean','ChineseSimplified']) {
    assert.ok(iss.includes(lang + '.isl'), `missing language ${lang}`);
  }
  assert.match(iss, /desktopicon.*unchecked/s);
});

test('CI verifies mounted interface via UI Automation, publish is opt-in', () => {
  const workflow = read('../.github/workflows/lomatunes-windows.yml');
  assert.match(workflow, /check-ui\.ps1/);
  assert.match(workflow, /inputs\.publish/);
  assert.match(workflow, /ui_variant/);
  assert.ok(exists('index.minimal.js'));
  assert.match(read('index.minimal.js'), /LOMATUNES_JS_ROOT_OK/);
});

test('metro resolver rewrites react-native to react-native-windows', () => {
  const metro = read('metro.config.js');
  assert.match(metro, /moduleName = 'react-native-windows'/);
  assert.doesNotMatch(metro, /'react-native': path\.resolve/);
});
