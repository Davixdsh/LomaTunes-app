// Static contract tests for the unpackaged Win32 distribution and the
// NSIS installer that replaced the MSIX. These prove the project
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
    'python-app\\ytdlp\\innertube.py',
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
  // WebView2 Runtime bootstrapper: official Microsoft link only,
  // signature-checked like every prerequisite (system Chromium for
  // the optional web-session login; never packaged Chromium).
  assert.match(script, /MicrosoftEdgeWebview2Setup\.exe/);
  assert.match(script, /https:\/\/go\.microsoft\.com\/fwlink\/p\/\?LinkId=2124703/);
});

test('NSIS script: per-user install, shortcuts, prerequisites, data preserved', () => {
  const nsi = read('installer/LomaTunes.nsi');
  const ps1 = read('installer/install-prerequisites.ps1');
  assert.match(nsi, /LomaTunes-Setup-\$\{VERSION\}\.exe/);
  assert.match(nsi, /InstallDir "\$LOCALAPPDATA\\Programs\\LomaTunes"/);
  assert.match(nsi, /RequestExecutionLevel user/);
  assert.match(nsi, /CreateShortCut "\$SMPROGRAMS\\\$\{PRODUCTNAME\}\.lnk"/);
  assert.doesNotMatch(nsi, /MUI_FINISHPAGE_SHOWREADME_NOTCHECKED/);
  // No language selector dialog and no stale saved choice: language
  // follows the Windows UI language (pt-BR on a Portuguese system).
  assert.doesNotMatch(nsi, /MUI_LANGDLL_DISPLAY/);
  assert.match(nsi, /GetUserDefaultUILanguage\(\) i\.r0/);
  // English UI + Brazilian locale must still open in pt-BR, and
  // comparisons are decimal (hex literals fell back to English).
  assert.match(nsi, /GetUserDefaultLangID\(\) i\.r2/);
  assert.match(nsi, /\$R9 == 22[\s\S]{0,80}LANG_PORTUGUESEBR/);
  assert.doesNotMatch(nsi, /\$[0-9R]+ == 0x/);
  assert.match(nsi, /"Installer Language" "\$LANGUAGE"/);
  // Script must be UTF-8 with BOM or makensis reads it as ANSI and
  // every non-ASCII LangString becomes mojibake (Korean finish page
  // with a garbled desktop-shortcut checkbox, 0.3.3).
  assert.equal(nsi.charCodeAt(0), 0xFEFF, 'LomaTunes.nsi must start with a UTF-8 BOM');
  for (const key of ['createDesktop', 'componentsFailed', 'pythonIncomplete', 'removeUserData']) {
    for (const lang of ['ENGLISH', 'PORTUGUESEBR', 'SPANISH', 'FRENCH', 'GERMAN', 'ITALIAN', 'JAPANESE', 'KOREAN', 'SIMPCHINESE']) {
      assert.ok(nsi.includes(`LangString ${key} \${LANG_${lang}}`), `missing ${key} ${lang}`);
    }
  }
  assert.match(nsi, /Criar atalho na área de trabalho/);
  assert.match(nsi, /바탕 화면 바로 가기 만들기/);
  assert.match(nsi, /windowsappruntimeinstall-x64\.exe/);
  assert.doesNotMatch(nsi + ps1, /vc_redist/);
  assert.match(ps1, /https:\/\/aka\.ms\/windowsappsdk\/1\.8\/latest\/windowsappruntimeinstall-x64\.exe/);
  assert.match(ps1, /Get-AuthenticodeSignature/);
  assert.match(ps1, /Microsoft Corporation/);
  assert.match(nsi, /PYTHON_URL/);
  assert.match(nsi, /PYTHON_SHA256/);
  assert.match(ps1, /SHA256/);
  assert.match(ps1, /ExtractToDirectory/);
  assert.match(nsi, /LomaTunes-Python-dependances/);
  const payload = JSON.parse(read('installer/python-payload.json'));
  assert.match(payload.url, /^https:\/\/github\.com\/Davixdsh\/LomaTunes-Python-dependances\/releases\/download\//);
  assert.match(payload.sha256, /^[0-9A-Fa-f]{64}$/);
  assert.match(ps1, /Get-AppxPackage -Name 'Microsoft\.WindowsAppRuntime\.1\.8'/);
  assert.match(ps1, /--quiet/);
  // WebView2 runtime guaranteed by the installer when missing:
  // registry detection, official bootstrapper, Authenticode,
  // silent per-user install, verified afterwards.
  assert.match(ps1, /F3017226-FE2A-4295-8BDF-00C3A9A7E4C5/);
  assert.match(ps1, /LinkId=2124703/);
  assert.match(ps1, /'\/silent', '\/install'/);
  assert.match(ps1, /Test-WebView2Runtime/);
  assert.match(nsi, /MicrosoftEdgeWebview2Setup\.exe/);
  assert.match(nsi, /OfflineWebView2Installer/);
  assert.match(nsi, /WriteUninstaller "\$INSTDIR\\uninstall\.exe"/);
  assert.match(nsi, /DisplayIcon" "\$INSTDIR\\LomaTunes\.ico"/);
  assert.match(nsi, /MB_DEFBUTTON2/);
});

test('workflow builds installer, tests install/uninstall, uploads Setup artifact', () => {
  const workflow = read('../.github/workflows/lomatunes-windows.yml');
  assert.match(workflow, /options: \[debug, release, installer, all\]/);
  assert.match(workflow, /options: \[online, offline\]/);
  assert.match(workflow, /prepare-distribution\.ps1 -ExcludePython/);
  assert.match(workflow, /python-payload\.json/);
  assert.match(workflow, /prepare-distribution\.ps1/);
  assert.match(workflow, /download-prereqs\.ps1/);
  assert.match(workflow, /makensis\.exe/);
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

test('installer mirrors LomaTube: per-user, nine languages, welcome/dir flow', () => {
  const nsi = read('installer/LomaTunes.nsi');
  assert.match(nsi, /PUBLISHER "ThisIsLoma"/);
  assert.match(nsi, /MUI_PAGE_WELCOME/);
  assert.match(nsi, /MUI_PAGE_DIRECTORY/);
  for (const lang of ['English','PortugueseBR','Spanish','French','German','Italian','Japanese','Korean','SimpChinese']) {
    assert.ok(nsi.includes(`MUI_LANGUAGE "${lang}"`), `missing language ${lang}`);
  }
  assert.doesNotMatch(nsi, /SHOWREADME_NOTCHECKED/);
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
