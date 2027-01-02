// Static contract tests for the unpackaged Win32 distribution and the
// NSIS installer that replaced the MSIX. These prove the project
// is configured correctly; only a real Windows build + install run
// (workflow target "installer") proves it end to end.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
// Windows checkouts may carry CRLF; contracts below are written with LF.
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
  .replace(/\r\n/g, '\n');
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
  assert.match(nsi, /InstallDir "\$LOCALAPPDATA\\Programs\\\$\{INSTALLDIRNAME\}"/);
  assert.match(nsi, /!define INSTALLDIRNAME "LomaTunes"/);
  assert.match(nsi, /Testing versions ALWAYS end in/);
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
  for (const key of ['createDesktop', 'componentsFailed', 'pythonIncomplete', 'ffmpegIncomplete', 'removeUserData']) {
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
  assert.match(nsi, /WriteUninstaller "\$StagingDir\\uninstall\.exe"/);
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
  // Executed for real in adapter-contract.test.cjs; here only
  // the pin that must NOT exist in the config.
  const metro = read('metro.config.js');
  assert.doesNotMatch(metro, /'react-native': path\.resolve/);
  const resolver = read('metro-resolver.cjs');
  assert.match(resolver, /moduleName = 'react-native-windows'/);
});

test('bundled FFmpeg: minimal static build from pinned source, CI gates', () => {
  // Pin: official FFmpeg release tarball, exact size + SHA-256,
  // minimal configure flags. No prebuilt bundle ships.
  const pin = JSON.parse(read('installer/ffmpeg-payload.json'));
  assert.equal(pin.asset, `ffmpeg-${pin.version}.tar.xz`);
  assert.equal(pin.url, `https://ffmpeg.org/releases/${pin.asset}`);
  assert.equal(pin.sourceUrl, pin.url);
  assert.match(pin.sha256, /^[0-9a-f]{64}$/);
  assert.ok(pin.size > 1_000_000, 'pinned tarball size recorded');
  assert.equal(pin.license, 'LGPL-2.1-or-later');
  for (const flag of [
    '--disable-everything', '--disable-doc', '--disable-ffplay',
    '--disable-ffprobe', '--disable-autodetect',
    '--disable-x86asm', '--enable-small',
    // One merged flag per kind: FFmpeg's configuration line
    // single-quotes list values and the payload gate checks
    // components (CI runs 51659180505-51661740554).
    '--enable-demuxer=mov,matroska,ogg,mp3,flac,wav,aac',
    '--enable-muxer=mp4,pcm_f32le',
    '--enable-parser=h264,aac,opus,vorbis,mpegaudio,flac',
    '--enable-bsf=aac_adtstoasc,extract_extradata',
    // LomaAudioEngine decode set (Testing opt-in): network via
    // schannel TLS + audio decoders, still LGPL, no GPL/nonfree.
    '--enable-network', '--enable-schannel',
    '--enable-decoder=aac,mp3float,opus,vorbis,flac,alac,pcm_s16le,pcm_f32le',
    '--enable-protocol=file,http,https,tcp,tls,crypto,pipe',
    '--enable-filter=null,anull,aresample,aformat',
    '--enable-encoder=pcm_f32le',
  ]) {
    assert.ok(pin.configureFlags.includes(flag), `pin must carry ${flag}`);
  }
  assert.ok(!pin.configureFlags.some((f) => /enable-(gpl|nonfree|version3)/.test(f)),
    'pin must not enable GPL/nonfree/version3');

  // Build script: verifies the tarball, builds static with MSYS2
  // mingw64, stages only exe + license + notice, license gate,
  // objdump static-import gate, fixture remux smoke.
  assert.equal(exists('tools/fetch-ffmpeg.ps1'), false, 'prebuilt fetch script is gone');
  const build = read('tools/build-ffmpeg.ps1');
  assert.match(build, /ffmpeg-payload\.json/);
  assert.match(build, /Get-FileHash -LiteralPath \$Path -Algorithm SHA256/);
  assert.match(build, /MSYSTEM = 'MINGW64'/);
  assert.match(build, /pacman -Sy --needed --noconfirm mingw-w64-x86_64-gcc/);
  assert.match(build, /--target-os=mingw64/);
  assert.match(build, /--extra-ldflags=-static/);
  assert.match(build, /COPYING\.LGPLv2\.1/);
  assert.match(build, /FFMPEG-NOTICE\.txt/);
  assert.match(build, /LOMATUNES_FFMPEG_PATH/);
  assert.match(build, /--enable-gpl/);
  assert.match(build, /--enable-nonfree/);
  assert.match(build, /objdump -p/);
  assert.match(build, /libwinpthread/);
  assert.match(build, /'-c', 'copy'/);
  assert.match(build, /moov/);
  assert.match(build, /must ship no DLLs/);
  assert.match(build, /skipping compile/);

  // Committed smoke fixtures: tiny synthetic h264 + aac pair.
  for (const fixture of ['tools/ffmpeg-test/video-only.mp4', 'tools/ffmpeg-test/audio-only.m4a']) {
    assert.ok(exists(fixture), `missing fixture ${fixture}`);
    const size = fs.statSync(path.join(root, fixture)).size;
    assert.ok(size > 0 && size < 60_000, `${fixture} must stay tiny, is ${size}`);
  }
  const video = fs.readFileSync(path.join(root, 'tools/ffmpeg-test/video-only.mp4'));
  assert.ok(video.includes(Buffer.from('avc1')), 'video fixture must be h264');
  const audio = fs.readFileSync(path.join(root, 'tools/ffmpeg-test/audio-only.m4a'));
  assert.ok(audio.includes(Buffer.from('mp4a')), 'audio fixture must be aac');

  // Workflow: staged folder cached keyed by pin + script, build
  // after distribution assembly and before manifest/NSIS, install
  // test proves the installed static ffmpeg runs with no DLLs,
  // release notes disclose the LGPL component.
  const workflow = read('../.github/workflows/lomatunes-windows.yml');
  assert.match(workflow, /path: LomaTunes-app-for-Windows\/dist\/LomaTunes\/ffmpeg/);
  assert.match(workflow, /windows-x64-ffmpeg-\$\{\{ hashFiles\('LomaTunes-app-for-Windows\/installer\/ffmpeg-payload\.json', 'LomaTunes-app-for-Windows\/tools\/build-ffmpeg\.ps1'\) \}\}/);
  assert.match(workflow, /build-ffmpeg\.ps1 -Destination dist\\LomaTunes\\ffmpeg/);
  assert.doesNotMatch(workflow, /fetch-ffmpeg/);
  const distAt = workflow.indexOf('prepare-distribution.ps1');
  const buildAt = workflow.indexOf('build-ffmpeg.ps1 -Destination');
  const manifestAt = workflow.indexOf('tools/delta-update.cjs manifest');
  const nsisAt = workflow.indexOf('Build NSIS installer');
  assert.ok(distAt < buildAt && buildAt < manifestAt && buildAt < nsisAt,
    'FFmpeg build must run after distribution assembly, before manifest/NSIS');
  assert.match(workflow, /'ffmpeg\\ffmpeg\.exe','ffmpeg\\ffmpeg\.exe\.sha256','ffmpeg\\LICENSE\.txt','ffmpeg\\FFMPEG-NOTICE\.txt'/);
  assert.match(workflow, /must contain no DLLs/);
  assert.match(workflow, /Installed FFmpeg OK/);
  assert.match(workflow, /FFmpeg 8\.1 \(LGPL-2\.1-or-later/);
  assert.match(workflow, /LOMATUNES_FFMPEG_PATH/);

  // Installer refuses a distribution without FFmpeg or its license
  // (both variants ride File /r DISTDIR, so dist/ffmpeg is in).
  const nsi = read('installer/LomaTunes.nsi');
  assert.match(nsi, /File \/r "\$\{DISTDIR\}\\\*\.\*"/);
  assert.match(nsi, /IfFileExists "\$INSTDIR\\ffmpeg\\ffmpeg\.exe"/);
  assert.match(nsi, /IfFileExists "\$INSTDIR\\ffmpeg\\LICENSE\.txt"/);
  assert.match(nsi, /Abort "\$\(ffmpegIncomplete\)"/);
  assert.doesNotMatch(nsi, /fetch-ffmpeg/);

  // Docs carry license, corresponding source and replacement, and
  // the accurate quality/muxed-vs-pair architecture.
  const license = read('docs/ffmpeg-license.md');
  assert.match(license, /LGPL-2\.1-or-later/);
  assert.ok(license.includes(pin.sha256), 'license doc records the pinned SHA-256');
  assert.ok(license.includes(pin.asset), 'license doc records the pinned tarball');
  assert.match(license, /LOMATUNES_FFMPEG_PATH/);
  assert.match(license, /Updating the pin/);
  assert.doesNotMatch(license, /BtbN|LGPL-3/);
  const clip = read('docs/windows-mp4-videoclip.md');
  assert.match(clip, /ffmpeg\\ffmpeg\.exe/);
  assert.match(clip, /1080p for\s+the flip/);
  assert.match(clip, /720p for Windows prefetch/);
  assert.match(clip, /muxed MP4 preferred/);
  assert.match(clip, /Range proxy/);
  assert.match(read('README.md'), /ffmpeg-license\.md/);
  assert.doesNotMatch(read('README.md'), /fetch-ffmpeg/);
});

test('FFmpeg payload verified before overwrite; orphan ffmpeg killed; notice accurate', () => {
  const build = read('tools/build-ffmpeg.ps1');
  const pin = JSON.parse(read('installer/ffmpeg-payload.json'));
  // Component gate on the binary's own lists (mov/mp4/aac/bsf),
  // not only the configuration line.
  for (const list of ['-demuxers', '-muxers', '-decoders', '-encoders', '-bsfs']) {
    assert.ok(build.includes(list), `gate must query ${list}`);
  }
  for (const name of ['mov demuxer', 'mp4 muxer', 'aac decoder',
      'aac_adtstoasc bitstream filter']) {
    assert.ok(build.includes(name), `gate must require ${name}`);
  }
  // The list-line patterns match real ffmpeg output shapes
  // (mov is a comma group, decoders carry a flags column).
  const samples = [
    [/^\s*D\s+mov(,|\s)/m, ' D   mov,mp4,m4a,3gp,3g2,mj2 QuickTime / MOV'],
    [/^\s*E\s+mp4\s/m, '  E  mp4             MP4 (MPEG-4 Part 14)'],
    [/^\s*A\S*\s+aac\s/m, ' A....D aac                  AAC'],
    [/^\s*aac_adtstoasc\s*$/m, 'aac_adtstoasc'],
  ];
  for (const [pattern, line] of samples) assert.match(line, pattern);
  // Notice describes BOTH jobs and the full replacement set.
  assert.match(build, /LomaAudioEngine spawns ffmpeg\.exe/);
  assert.match(build, /Videoclip remux/);
  assert.doesNotMatch(build, /uses FFmpeg only to remux/);
  assert.match(build, /fails the videoclip remux and audio/);
  // Verify-before-overwrite: gate/smoke run on the built exe and
  // the staged folder is swapped with rollback, never deleted
  // first. Hash sidecar + license + notice verified in staging
  // and again after the swap; fast path re-verifies them too.
  assert.match(build, /Test-FFmpegGate \$builtExe \$pin/);
  assert.match(build, /Test-FFmpegSmoke \$builtExe/);
  assert.ok(build.indexOf('Test-FFmpegGate $builtExe') <
            build.indexOf('Move-Item -LiteralPath $stageDir'),
    'gate must run before the staged folder is overwritten');
  assert.match(build, /ffmpeg\.exe\.sha256/);
  assert.match(build, /Test-StagedFFmpegFiles \$stageDir \$pin/);
  assert.match(build, /Test-StagedFFmpegFiles \$destFull \$pin/);
  assert.match(build, /rolled back/);
  assert.doesNotMatch(build, /Remove-Item -LiteralPath \$destFull -Recurse -Force\n\}\nNew-Item -ItemType Directory -Force \$destFull/);

  const nsi = read('installer/LomaTunes.nsi');
  // Compile-time: no installer from a distribution missing the
  // FFmpeg payload or the lazily-imported windows_video module.
  for (const rel of ['ffmpeg\\ffmpeg.exe', 'ffmpeg\\LICENSE.txt',
      'ffmpeg\\FFMPEG-NOTICE.txt', 'ffmpeg\\ffmpeg.exe.sha256',
      'python-app\\ytdlp\\windows_video.py']) {
    assert.ok(nsi.includes(`!if /FileExists "\${DISTDIR}\\${rel}"`),
      `NSIS must compile-check ${rel}`);
  }
  // Runtime: payload hash/version/notice verified from a temp
  // extraction BEFORE the app is killed or files overwritten.
  assert.ok(nsi.indexOf('Call VerifyFFmpegPayload') <
            nsi.indexOf('taskkill /IM "${EXENAME}"'),
    'payload verification must precede killing/overwriting');
  // PowerShell $ is NSIS-escaped ($$) and paths travel via the
  // environment, never interpolated into the PS string (an
  // apostrophe in the profile path must not break it).
  assert.match(nsi, /SHA256\]::Create\(\)/);
  assert.match(nsi, /ffmpeg version \$\{FFMPEG_VERSION\}/);
  assert.match(nsi, /LomaAudioEngine/);
  assert.match(nsi, /SetEnvironmentVariable\(t "LOMATUNES_FFMPEG_VERIFY"/);
  assert.match(nsi, /SetEnvironmentVariable\(t "LOMATUNES_INSTDIR", t "\$INSTDIR"\)/);
  assert.doesNotMatch(nsi, /\$\\'\$INSTDIR\\ffmpeg\\ffmpeg\.exe\$\\'/);
  assert.doesNotMatch(nsi, /\$\\'\$TEMP\\lomatunes-ffmpeg-verify\$\\'/);
  // Orphan ffmpeg killed, scoped to this install's exact path,
  // in both installer and uninstaller (un. copy).
  assert.match(nsi, /Get-Process ffmpeg/);
  assert.match(nsi, /Join-Path \$\$env:LOMATUNES_INSTDIR \$\\'ffmpeg\\ffmpeg\.exe\$\\'/);
  assert.match(nsi, /Call KillOrphanFFmpeg/);
  assert.match(nsi, /Call un\.KillOrphanFFmpeg/);
  // Orphan-ffmpeg kill retries like the app kill loop, and the
  // payload-verify temp dir is unique per run (no fixed path
  // colliding with a concurrent/crashed installer).
  assert.match(nsi, /orphanFFmpegKillLoop/);
  assert.match(nsi, /IntCmp \$R6 20 orphanFFmpegKillFailed/);
  assert.match(nsi, /GetTempFileName\(t "\$TEMP", t "ltv"/);
  assert.doesNotMatch(nsi, /lomatunes-ffmpeg-verify/);
  assert.doesNotMatch(nsi, /taskkill \/IM "ffmpeg\.exe"/);
  // Post-overwrite notice/sidecar/windows_video must have landed.
  assert.match(nsi, /IfFileExists "\$INSTDIR\\ffmpeg\\FFMPEG-NOTICE\.txt"/);
  assert.match(nsi, /IfFileExists "\$INSTDIR\\ffmpeg\\ffmpeg\.exe\.sha256"/);
  assert.match(nsi, /IfFileExists "\$INSTDIR\\python-app\\ytdlp\\windows_video\.py"/);
  // NSIS default version cannot drift from the pin; the workflow
  // passes the pinned version explicitly.
  assert.ok(nsi.includes(`!define FFMPEG_VERSION "${pin.version}"`));
  const workflow = read('../.github/workflows/lomatunes-windows.yml');
  assert.match(workflow, /\/DFFMPEG_VERSION=\$\(\$ffmpegPin\.version\)/);
  assert.match(workflow, /ffmpeg\\ffmpeg\.exe\.sha256/);
  assert.match(workflow, /python-app\\ytdlp\\windows_video\.py/);
  assert.match(workflow, /Installed ffmpeg\.exe hash does not match/);

  // windows_video payload: required in both distribution
  // variants, every shared module checked, and the prepared
  // runtime imports every shipped module (not a named few).
  const dist = read('scripts/prepare-distribution.ps1');
  assert.match(dist, /'python-app\\ytdlp\\windows_video\.py'/);
  assert.ok(dist.indexOf("windows_video.py") <
            dist.indexOf('if (-not $ExcludePython)'),
    'windows_video must be required in both variants');
  assert.match(dist, /Distribution missing Python module/);
  const prep = read('scripts/prepare-python-runtime.ps1');
  assert.match(prep, /pkgutil\.iter_modules/);
  assert.match(prep, /'windows_video' in mods/);
  // Verify path travels via environment: an apostrophe in the
  // checkout path must not break the Python string literal.
  assert.match(prep, /LOMATUNES_VERIFY_APP_DIR/);
  assert.doesNotMatch(prep, /r'\$appDir'/);
  // Payload marker lands only after legacy removal + DLL copy
  // succeed; post-success cleanup cannot abort the install;
  // $current requires more than marker + dll.
  const prereq = read('installer/install-prerequisites.ps1');
  assert.ok(prereq.search(/Remove-LegacyPythonPackages\r?\nCopy-PythonDlls/) >= 0 &&
    prereq.search(/Remove-LegacyPythonPackages\r?\nCopy-PythonDlls/)
    < prereq.indexOf('Set-Content -Path $pendingMarker'),
    'marker must be written after legacy removal/DLL copy');
  assert.match(prereq, /Cleanup after success must not abort/);
  assert.match(prereq, /Lib\\encodings\\__init__\.py/);
});

test('re-review: root DLL verification and FFmpeg temp cleanup on error', () => {
  const prereq = read('installer/install-prerequisites.ps1');
  // Copy-PythonDlls verifies all four DLLs at the destination
  // and throws before the payload marker is written.
  const copy = prereq.slice(prereq.indexOf('function Copy-PythonDlls'),
    prereq.indexOf('# Windows App SDK Runtime'));
  for (const dll of ['python312.dll', 'vcruntime140.dll',
      'vcruntime140_1.dll', 'msvcp140.dll']) {
    assert.ok(copy.includes(dll), `Copy-PythonDlls must cover ${dll}`);
  }
  assert.match(copy, /if \(-not \(Test-Path \(Join-Path \$Destination \$dll\)\)\) \{\s+throw "Python runtime DLL is missing: \$dll"/);
  assert.ok(/Copy-PythonDlls\r?\nif \(\$pendingMarker\)/.test(prereq),
    'DLL verification runs before the marker write');
  // $current must NOT require the four root DLLs beside the
  // exe: an intact python\ tree lets Copy-PythonDlls repair a
  // deleted root DLL locally, so requiring them here forced
  // a payload re-download (failing offline) for damage that
  // needed no network. Copy-PythonDlls verify+throw above is
  // the guard when a DLL is missing everywhere.
  const current = prereq.slice(prereq.indexOf('$current ='),
    prereq.indexOf('if (-not $current)'));
  for (const dll of ['python312.dll', 'vcruntime140.dll',
      'vcruntime140_1.dll', 'msvcp140.dll']) {
    assert.ok(!current.includes(`Join-Path $Destination '${dll}'`),
      `$current must not require root ${dll} (local repair)`);
  }
  // But all four python\ SOURCES are part of "current": a
  // source deleted from python\ while its root copy survived
  // read as current, and once the root copy also went, local
  // repair had nothing to copy from and threw instead of
  // re-downloading the payload.
  for (const dll of ['python312.dll', 'vcruntime140.dll',
      'vcruntime140_1.dll', 'msvcp140.dll']) {
    assert.ok(current.includes(`Join-Path $Destination 'python\\${dll}'`),
      `$current must require python\\${dll} source`);
  }
  // VerifyFFmpegPayload removes its temp extraction on every
  // error path before aborting, and never RMDirs an unset $R6.
  const nsi = read('installer/LomaTunes.nsi');
  const verify = nsi.slice(nsi.indexOf('Function VerifyFFmpegPayload'),
    nsi.indexOf('Section "Install"'));
  assert.match(verify, /StrCpy \$R6 ""/);
  const bad = verify.slice(verify.indexOf('ffmpegPayloadBad:'));
  assert.ok(bad.indexOf('RMDir /r "$R6"') >= 0 &&
            bad.indexOf('RMDir /r "$R6"') < bad.indexOf('Abort "'),
    'temp dir removed before abort on the error path');
  assert.match(bad, /StrCmp \$R6 "" ffmpegPayloadAbort/);
});

test('infra: distribution manifest write/verify is behavioral', async () => {
  const os = require('node:os');
  const {writeDistributionManifest, verifyDistribution} = await import(
    '../scripts/distribution-manifest.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loma-dist-'));
  try {
    fs.mkdirSync(path.join(dir, 'Bundle'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'LomaTunes.exe'), 'exe');
    fs.writeFileSync(path.join(dir, 'Bundle/index.windows.bundle'), 'bundle');
    const manifest = writeDistributionManifest(dir);
    assert.deepEqual(manifest.files.map((f) => f.path),
      ['Bundle/index.windows.bundle', 'LomaTunes.exe']);
    assert.deepEqual(verifyDistribution(dir, {
      exe: 'LomaTunes.exe', require: ['Bundle/index.windows.bundle'],
    }), []);
    // Tampered byte, missing required and forbidden tree all fail.
    fs.writeFileSync(path.join(dir, 'LomaTunes.exe'), 'exf');
    assert.ok(verifyDistribution(dir, {}).some(
      (p) => p.includes('SHA-256 mismatch')));
    fs.writeFileSync(path.join(dir, 'LomaTunes.exe'), 'exe');
    assert.ok(verifyDistribution(dir, {
      require: ['ffmpeg/ffmpeg.exe']}).some(
      (p) => p.includes('required file missing')));
    fs.mkdirSync(path.join(dir, 'python'), {recursive: true});
    assert.ok(verifyDistribution(dir, {forbid: ['python']}).some(
      (p) => p.includes('forbidden path present')));
    assert.ok(verifyDistribution(dir, {exe: 'Other.exe'}).some(
      (p) => p.includes('exactly Other.exe')));
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('infra: installer staging, gates, prereqs-first, own-files uninstall', () => {
  const nsi = read('installer/LomaTunes.nsi');
  // Platform gates before anything is touched.
  assert.match(nsi, /RunningX64/);
  assert.match(nsi, /AtLeastWin10/);
  assert.match(nsi, /CurrentBuildNumber/);
  assert.match(nsi, /17763/);
  // Prerequisites phase before kill/swap; Python phase after.
  const prereqAt = nsi.indexOf('-Phase Prerequisites');
  const killAt = nsi.indexOf('taskkill /IM "${EXENAME}"');
  const swapAt = nsi.indexOf('Rename "$StagingDir" "$INSTDIR"');
  const pythonAt = nsi.indexOf('-Phase Python');
  assert.ok(prereqAt > 0 && prereqAt < killAt, 'prereqs before kill');
  assert.ok(swapAt > killAt && pythonAt > swapAt, 'python after swap');
  // Staged, verified, recoverable.
  assert.match(nsi, /\.lomatunes-staging/);
  assert.match(nsi, /\.lomatunes-backup/);
  assert.match(nsi, /distribution-files\.ps1" -Mode Verify -Root "\$StagingDir"/);
  assert.match(nsi, /distribution-files\.ps1" -Mode Verify -Root "\$INSTDIR"/);
  assert.match(nsi, /-Mode Preserve -Root "\$INSTDIR" -Staging "\$StagingDir"/);
  assert.match(nsi, /restoring the previous installation/);
  assert.match(nsi, /Rename "\$BackupDir" "\$INSTDIR"/);
  // Hot update dropped only after the new install verifies.
  assert.ok(nsi.indexOf('-Phase Python') <
            nsi.indexOf('hotupdate\\current'),
    'hotupdate removal after python phase');
  // Uninstaller deletes only own files, never RMDir /r the folder.
  const uninstall = nsi.slice(nsi.indexOf('Section "Uninstall"'));
  assert.match(uninstall, /-Mode Uninstall -Root "\$INSTDIR"/);
  assert.doesNotMatch(uninstall, /RMDir \/r "\$INSTDIR"/);
  assert.match(uninstall, /RMDir "\$INSTDIR"/);
  // Compile-time manifest requirement + unsafe folder guard.
  assert.match(nsi, /distribution-manifest\.json \(run scripts/);
  assert.match(nsi, /CheckInstallDirSafe/);
  // Install-dir safety resolves the real folder (8.3 aliases,
  // junctions, subst) before comparing, and rejects
  // descendants of protected folders -- only the per-user
  // Programs tree may be descended into.
  assert.match(nsi, /CanonicalizeInstallPath/);
  assert.match(nsi, /GetFinalPathNameByHandle/);
  assert.match(nsi, /RejectProtectedDescendant \$ProtWinDir windir 0/);
  assert.match(nsi, /RejectProtectedDescendant \$ProtProgramFiles programfiles 0/);
  assert.match(nsi, /RejectProtectedDescendant \$ProtAppData appdata 0/);
  assert.match(nsi, /RejectProtectedDescendant \$ProtLocal localappdata 1/);
  assert.match(nsi, /RejectProtectedDescendant \$ProtProfile profile 1/);
  assert.match(nsi, /CanonProtected \$\{un\}CanonicalizeInstallPath \$LOCALAPPDATA \$ProtLocal/);
  const helper = read('installer/distribution-files.ps1');
  assert.match(helper, /obsolete or replaced/);
  assert.match(helper, /non-app file\(s\) left in place/);
  assert.match(helper, /Test-SafeRelativePath/);
});

test('infra: WebView2 version/health, offline honesty, phase split', () => {
  const ps1 = read('installer/install-prerequisites.ps1');
  assert.match(ps1, /WebView2MinVersion = \[version\]'120\.0\.0\.0'/);
  assert.match(ps1, /Get-WebView2RuntimeInfo/);
  assert.match(ps1, /msedgewebview2\.exe/);
  assert.match(ps1, /present but not healthy/);
  assert.match(ps1, /still not healthy/);
  assert.match(ps1, /Evergreen BOOTSTRAPPER, not the runtime/);
  assert.match(ps1, /ValidateSet\('All', 'Prerequisites', 'Python'\)/);
  assert.match(ps1, /Version -ge \[version\]'1\.8\.0\.0'/);
  const nsi = read('installer/LomaTunes.nsi');
  assert.match(nsi, /only fully\s*\n; offline when a healthy WebView2/);
});

test('infra: distribution audit fails closed, bundle freshness, assets', () => {
  const dist = read('scripts/prepare-distribution.ps1');
  assert.match(dist, /throw 'dumpbin\.exe not found; PE dependency audit cannot run/);
  assert.doesNotMatch(dist, /PE dependency audit skipped/);
  assert.match(dist, /JS bundle is stale/);
  assert.match(dist, /Bundle\\assets/);
  assert.match(dist, /distribution-manifest\.mjs/);
  const ffmpeg = read('tools/build-ffmpeg.ps1');
  assert.match(ffmpeg, /objdump unavailable or produced no imports/);
  assert.doesNotMatch(ffmpeg, /static-import check skipped/);
});

test('infra: Testing identity is exact exe name, version not hardcoded', () => {
  const identity = read('native/LomaTunesPlayer/AppIdentity.h');
  assert.match(identity, /L"LomaTunesTesting\.exe"/);
  assert.match(identity, /CompareStringOrdinal/);
  assert.doesNotMatch(identity, /find\(L"Testing"\)/);
  assert.match(identity, /InstalledVersionDisplay/);
  const cpp = read('windows/LomaTunesWindows/LomaTunesWindows.cpp');
  assert.doesNotMatch(cpp, /0\.1\.0Testing/);
  assert.match(cpp, /InstalledVersionDisplay\(\)/);
});

test('infra: CI codegen gate, log paths, F11 gate, clip honesty', () => {
  const workflow = read('../.github/workflows/lomatunes-windows.yml');
  assert.match(workflow, /Codegen\/autolink sync gate/);
  assert.match(workflow, /git diff --exit-code --ignore-cr-at-eol/);
  assert.match(workflow, /distribution-manifest\.mjs write dist\/LomaTunes/);
  assert.match(workflow, /Final distribution verification failed/);
  assert.match(workflow, /Stage startup log for upload/);
  assert.match(workflow, /ci-logs\/\*\.log/);
  assert.doesNotMatch(workflow, /~\\AppData\\Local\\LomaTunes Testing\\logs\\startup\.log/);
  assert.match(workflow, /Videoclip diagnostic: NOT evidenced in CI/);
  assert.match(workflow, /obsolete-app-file\.dll/);
  assert.match(workflow, /user-keep\.txt/);
  const checkUi = read('scripts/check-ui.ps1');
  assert.match(checkUi, /\$AppName\\logs\\startup\.log/);
  assert.doesNotMatch(checkUi, /LOCALAPPDATA\\LomaTunes\\logs/);
  assert.match(checkUi, /F11 gate FAILED/);
  assert.match(checkUi, /presenterAfter=fullscreen/);
  assert.match(checkUi, /presenterAfter=overlapped/);
});

test('bootstrapper: single version-less installer, app downloaded by difference', () => {
  const nsi = read('installer/LomaTunes.nsi');
  const bootstrap = read('installer/LomaTunes-Bootstrap.ps1');
  const workflow = read('../.github/workflows/lomatunes-windows.yml');
  // One stable name, no app version in it; VERSION is the
  // bootstrapper's own metadata version, identity defaults are
  // the Testing identity the payload carries.
  assert.match(nsi, /!define OUTFILE "Output\\LomaTunes-Testing-Setup\.exe"/);
  assert.match(nsi, /!ifdef BOOTSTRAPPER[\s\S]{0,600}!define VERSION "1\.0\.0"/);
  assert.match(nsi, /!define PRODUCTNAME "LomaTunes Testing"/);
  assert.match(nsi, /!define EXENAME "LomaTunesTesting\.exe"/);
  assert.match(nsi, /!define BOOTSTRAP_BRANCH "nativeupdate-testing"/);
  assert.match(nsi, /!define BOOTSTRAP_REPO "Davixdsh\/LomaTunes-app"/);
  // No distribution is packaged or compile-checked in this mode:
  // the DISTDIR checks and the File /r extraction are both behind
  // the embedded branch, and only the helper scripts ride along.
  assert.match(nsi, /!ifndef BOOTSTRAPPER\n!if \/FileExists "\$\{DISTDIR\}\\ffmpeg\\ffmpeg\.exe"/);
  assert.match(nsi, /File "LomaTunes-Bootstrap\.ps1"/);
  assert.match(nsi, /DetailPrint "Staged downloaded app \$AppVersionDisplay"/);
  // Download stage order: prerequisites, then download into
  // staging, only then close the app and swap. A failed download
  // (no network on first install) aborts with the localized
  // components error before anything is overwritten.
  const prereqAt = nsi.indexOf('-Phase Prerequisites');
  const bootstrapAt = nsi.indexOf('LomaTunes-Bootstrap.ps1" -StagingDir');
  const killAt = nsi.indexOf('taskkill /IM "${EXENAME}"');
  assert.ok(prereqAt > 0 && prereqAt < bootstrapAt && bootstrapAt < killAt,
    'prerequisites -> bootstrap download -> kill/swap');
  const bootstrapBlock = nsi.slice(bootstrapAt, killAt);
  assert.match(bootstrapBlock, /RMDir \/r "\$StagingDir"/);
  assert.match(bootstrapBlock, /Abort "\$\(componentsFailed\)"/);
  assert.match(bootstrapBlock, /Call ReadBootstrapResult/);
  // The downloaded staging is never deleted by the leftover
  // reconciliation, and the installed version everywhere is the
  // payload's, read at runtime.
  assert.match(nsi, /Staging is the verified download from above/);
  assert.match(nsi, /WriteRegStr HKCU "\$\{UNINSTKEY\}" "DisplayVersion" "\$AppVersionDisplay"/);
  assert.match(nsi, /FileWrite \$0 "\$AppVersionDisplay"/);
  assert.doesNotMatch(nsi, /"DisplayVersion" "\$\{VERSIONDISPLAY\}"/);
  // Nine languages preserved, no new installer texts: the
  // bootstrapper reuses componentsFailed (check connection, try
  // again) in all nine, diagnostics stay in the detail log.
  const langKeys = [...new Set([...nsi.matchAll(/LangString (\w+) \$\{LANG_/g)]
    .map((m) => m[1]))].sort();
  assert.deepEqual(langKeys, [
    'closeAppFailed', 'componentsFailed', 'createDesktop',
    'ffmpegIncomplete', 'installFailed', 'pythonIncomplete',
    'removeUserData', 'uninstallFailed',
  ]);
  for (const lang of ['ENGLISH', 'PORTUGUESEBR', 'SPANISH', 'FRENCH',
      'GERMAN', 'ITALIAN', 'JAPANESE', 'KOREAN', 'SIMPCHINESE']) {
    assert.ok(nsi.includes(`LangString componentsFailed \${LANG_${lang}}`),
      `componentsFailed ${lang}`);
  }
  // Download stage contract: anonymous manifest from the payload
  // branch, SHA-256 per file, reuse by hash (delta reinstall),
  // staging removed on any failure, install folder untouched.
  assert.match(bootstrap, /raw\.githubusercontent\.com\/\$Repo\/\$Branch\/native-manifest\.json/);
  assert.match(bootstrap, /nativeupdate-testing/);
  assert.doesNotMatch(bootstrap, /Authorization|access-token|GH_TOKEN/);
  assert.match(bootstrap, /Get-Sha256 \$candidate/);
  assert.match(bootstrap, /reused from the current install/);
  assert.match(bootstrap, /Integrity check failed/);
  assert.match(bootstrap, /Staged file failed verification/);
  assert.match(bootstrap, /Remove-Item -LiteralPath \$stagingFull -Recurse -Force/);
  assert.match(bootstrap, /refusing to downgrade/);
  // Credential never rides the payload and the installed copy is
  // carried over; removed[] objects and a missing distribution
  // manifest are both handled; optional python/requires fields
  // let the payload evolve without a new bootstrapper.
  assert.match(bootstrap, /Payload must not carry oauth-client\.json/);
  assert.match(bootstrap, /kept installed oauth-client\.json/);
  assert.match(bootstrap, /\$removed\.path/);
  assert.match(bootstrap, /distribution-manifest\.json/);
  assert.match(bootstrap, /\$manifest\.python/);
  assert.match(bootstrap, /\$manifest\.requires/);
  assert.match(bootstrap, /versionDisplay=\$\(\$manifest\.versionDisplay\)/);
  for (const required of ['Bundle/index.windows.bundle',
      'native-fingerprint.json', 'ffmpeg/ffmpeg.exe',
      'python-app/ytdlp/windows_video.py']) {
    assert.ok(bootstrap.includes(required),
      `bootstrap must require ${required} in the payload`);
  }
  // CI generates the bootstrapper in the installer step (scripts
  // only, size-gated), installs it in the install test including
  // a delta reinstall, and uploads it under its version-less name.
  assert.match(workflow, /'LomaTunes-Testing-Setup\.exe'/);
  assert.match(workflow, /\/DBOOTSTRAPPER/);
  assert.match(workflow, /must carry scripts only, never the app/);
  assert.match(workflow, /Bootstrapper delta reinstall OK/);
  assert.match(workflow, /Bootstrapper delta counts/);
  assert.match(nsi, /Arquivos baixados: \$BootstrapDownloaded/);
  assert.match(bootstrap, /bytesReused=/);
  assert.match(workflow, /Output\/LomaTunes\*-Setup\*\.exe/);
  assert.match(workflow, /\/DVERSIONDISPLAY=\$deliveryVersion/);
});

test('bootstrapper download stage is behavioral (PowerShell)', () => {
  const os = require('node:os');
  const crypto = require('node:crypto');
  const {spawnSync} = require('node:child_process');
  const ps = ['powershell.exe', 'pwsh'].find((candidate) =>
    spawnSync(candidate, ['-NoProfile', '-Command', 'exit 0'],
      {timeout: 30000}).status === 0);
  if (!ps) {
    // Linux dev/CI-less runs have no PowerShell; the Windows
    // workflow's npm test is where this executes for real.
    console.log('skip: no PowerShell on this platform');
    return;
  }
  const sha = (text) => crypto.createHash('sha256')
    .update(text).digest('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loma-bootstrap-'));
  try {
    const contents = {
      'LomaTunesTesting.exe': 'exe-v2',
      'Bundle/index.windows.bundle': 'bundle-v2',
      'native-fingerprint.json': JSON.stringify({
        nativeFingerprint: 'a'.repeat(64),
        versionDisplay: '0.4.82Testing',
        baseVersionDisplay: '0.4.44Testing',
        baseCommit: 'b'.repeat(40),
        sourceCommit: 'c'.repeat(40),
      }),
      'LomaTunes.ico': 'ico',
      'ffmpeg/ffmpeg.exe': 'ffmpeg-binary',
      'ffmpeg/LICENSE.txt': 'GNU LESSER GENERAL PUBLIC LICENSE',
      'ffmpeg/FFMPEG-NOTICE.txt': 'FFmpeg 8.1 for LomaAudioEngine',
      'python-app/ytdlp/main.py': 'main',
      'python-app/ytdlp/innertube.py': 'innertube',
      'python-app/ytdlp/windows_video.py': 'windows_video',
      // The payload's own distribution manifest describes the CI
      // tree (including excluded files); the bootstrapper must
      // replace it with one listing exactly the staged payload.
      'distribution-manifest.json': JSON.stringify({format: 1, files: [
        {path: 'gone.dll', size: 1, sha256: '0'.repeat(64)}]}),
    };
    contents['ffmpeg/ffmpeg.exe.sha256'] = sha(contents['ffmpeg/ffmpeg.exe']);
    const filesDir = path.join(dir, 'files');
    const entries = [];
    for (const [rel, text] of Object.entries(contents)) {
      const dest = path.join(filesDir, rel);
      fs.mkdirSync(path.dirname(dest), {recursive: true});
      fs.writeFileSync(dest, text);
      entries.push({path: rel, size: Buffer.byteLength(text),
        sha256: sha(text)});
    }
    const manifest = {
      format: 1, variant: 'testing', versionDisplay: '0.4.82Testing',
      sourceCommit: 'c'.repeat(40), nativeFingerprint: 'a'.repeat(64),
      removed: [{path: 'old.dll', sha256: '0'.repeat(64)}],
      files: entries,
    };
    const manifestPath = path.join(dir, 'native-manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    // Previous install: bundle already current (reused), exe
    // stale (downloaded), credential + older identity present.
    const installDir = path.join(dir, 'Programs', 'LomaTunes Testing');
    fs.mkdirSync(path.join(installDir, 'Bundle'), {recursive: true});
    fs.mkdirSync(path.join(installDir, 'python-app/ytdlp'),
      {recursive: true});
    fs.writeFileSync(path.join(installDir, 'Bundle/index.windows.bundle'),
      contents['Bundle/index.windows.bundle']);
    fs.writeFileSync(path.join(installDir, 'LomaTunesTesting.exe'), 'exe-v1');
    fs.writeFileSync(
      path.join(installDir, 'python-app/ytdlp/oauth-client.json'),
      '{"installed":true}');
    fs.writeFileSync(path.join(installDir, 'native-fingerprint.json'),
      JSON.stringify({versionDisplay: '0.4.80Testing'}));
    const script = path.join(root, 'installer/LomaTunes-Bootstrap.ps1');
    const run = (staging, manifestArg) => spawnSync(ps, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script,
      '-StagingDir', staging,
      '-InstallDir', installDir,
      '-ManifestUrl', manifestArg,
      '-FilesBaseUrl', filesDir,
      '-ResultFile', path.join(dir, 'result.txt'),
    ], {encoding: 'utf8', timeout: 120000,
      env: {...process.env, TEMP: dir, TMP: dir}});

    const staging = `${installDir}.lomatunes-staging`;
    const ok = run(staging, manifestPath);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(fs.readFileSync(
      path.join(staging, 'LomaTunesTesting.exe'), 'utf8'), 'exe-v2');
    assert.equal(fs.readFileSync(
      path.join(staging, 'python-app/ytdlp/oauth-client.json'), 'utf8'),
      '{"installed":true}', 'installed credential carried over');
    const distribution = JSON.parse(fs.readFileSync(
      path.join(staging, 'distribution-manifest.json'), 'utf8')
      .replace(/^\uFEFF/, ''));
    assert.ok(distribution.files.some(
      (f) => f.path === 'LomaTunesTesting.exe'),
      'distribution manifest synthesized for verify/uninstall');
    assert.ok(!distribution.files.some((f) => f.path === 'gone.dll'),
      'synthesized manifest must not list excluded payload files');
    assert.ok(!distribution.files.some(
      (f) => f.path === 'distribution-manifest.json'),
      'synthesized manifest never lists itself');
    const result = fs.readFileSync(path.join(dir, 'result.txt'), 'utf8');
    assert.match(result, /versionDisplay=0\.4\.82Testing/);
    assert.match(result, /filesReused=[1-9]/);
    assert.match(result, /filesDownloaded=[1-9]/);
    // Exact counts (Davi 2026-12-29): only the bundle was
    // already current on disk, so exactly one file is reused
    // and every other staged file downloads. The comparison
    // is installed-on-disk vs the latest manifest, so a
    // person who skipped versions still downloads only what
    // differs from what they have.
    const stagedCount = entries.length - 1; // minus distribution-manifest
    assert.match(result, /filesReused=1\r?\n/);
    assert.match(result, new RegExp(
      `filesDownloaded=${stagedCount - 1}\\r?\\n`));
    assert.match(ok.stdout, /Arquivos: \d+ baixado\(s\).*reaproveitado\(s\)/);
    // First install (nothing on disk): everything downloads,
    // nothing is reused.
    const freshInstall = path.join(dir, 'fresh', 'LomaTunes Testing');
    fs.mkdirSync(freshInstall, {recursive: true});
    const freshStaging = path.join(dir, 'fresh-staging');
    const fresh = spawnSync(ps, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script,
      '-StagingDir', freshStaging,
      '-InstallDir', freshInstall,
      '-ManifestUrl', manifestPath,
      '-FilesBaseUrl', filesDir,
      '-ResultFile', path.join(dir, 'fresh-result.txt'),
    ], {encoding: 'utf8', timeout: 120000,
      env: {...process.env, TEMP: dir, TMP: dir}});
    assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr);
    const freshResult = fs.readFileSync(
      path.join(dir, 'fresh-result.txt'), 'utf8');
    assert.match(freshResult, /filesReused=0\r?\n/);
    assert.match(freshResult, new RegExp(
      `filesDownloaded=${stagedCount}\\r?\\n`));
    // Same delivery over itself: zero downloads, all reused.
    const againStaging = path.join(dir, 'again-staging');
    const again = spawnSync(ps, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script,
      '-StagingDir', againStaging,
      '-InstallDir', freshStaging,
      '-ManifestUrl', manifestPath,
      '-FilesBaseUrl', filesDir,
      '-ResultFile', path.join(dir, 'again-result.txt'),
    ], {encoding: 'utf8', timeout: 120000,
      env: {...process.env, TEMP: dir, TMP: dir}});
    assert.equal(again.status, 0, again.stdout + again.stderr);
    const againResult = fs.readFileSync(
      path.join(dir, 'again-result.txt'), 'utf8');
    assert.match(againResult, /filesDownloaded=0\r?\n/);
    assert.match(againResult, new RegExp(
      `filesReused=${stagedCount}\\r?\\n`));
    // Install folder untouched by the download stage.
    assert.equal(fs.readFileSync(
      path.join(installDir, 'LomaTunesTesting.exe'), 'utf8'), 'exe-v1');

    // Hash mismatch: fails, staging removed, install untouched.
    const badManifest = JSON.parse(JSON.stringify(manifest));
    badManifest.files[0].sha256 = sha('something else');
    const badPath = path.join(dir, 'bad-manifest.json');
    fs.writeFileSync(badPath, JSON.stringify(badManifest));
    const badStaging = path.join(dir, 'bad-staging');
    const bad = run(badStaging, badPath);
    assert.notEqual(bad.status, 0, 'hash mismatch must fail');
    assert.equal(fs.existsSync(badStaging), false,
      'failed staging is removed, nothing half-installed');
    assert.equal(fs.readFileSync(
      path.join(installDir, 'LomaTunesTesting.exe'), 'utf8'), 'exe-v1');

    // No network on the manifest fetch: same honest failure.
    const offlineStaging = path.join(dir, 'offline-staging');
    const offline = run(offlineStaging,
      'https://127.0.0.1:9/native-manifest.json');
    assert.notEqual(offline.status, 0, 'unreachable manifest must fail');
    assert.equal(fs.existsSync(offlineStaging), false);

    // Downgrade refusal: installed newer than published.
    fs.writeFileSync(path.join(installDir, 'native-fingerprint.json'),
      JSON.stringify({versionDisplay: '0.4.99Testing'}));
    const downStaging = path.join(dir, 'down-staging');
    const down = run(downStaging, manifestPath);
    assert.notEqual(down.status, 0, 'downgrade must be refused');
    assert.equal(fs.existsSync(downStaging), false);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
