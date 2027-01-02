# Assemble and validate the unpackaged Release distribution folder that the
# NSIS script packages into LomaTunes-Setup-<version>.exe.
#
# Layout (everything the app resolves relative to LomaTunes.exe):
#   LomaTunes.exe
#   LomaTunes.ico     shortcut/uninstall icon (Explorer does not reliably
#                     extract the exe resource icon for the desktop shortcut)
#   THIRD-PARTY-NOTICES.txt  MIT notices for compiled-in libraries
#   Bundle\index.windows.bundle
#   python\          embedded CPython 3.12 x64 (no include\, no libs\)
#   python-app\      shared Python code from shared/python (repo root)
#   *.dll            native dependencies copied by the build (RNW/Hermes/
#                    AsyncStorage/WindowsAppRuntime Bootstrap/VC runtime)
#
# The script fails closed: any missing required file, any build-only file
# leaking in, or any non-system DLL the executable imports that is not in
# the folder aborts packaging instead of shipping a broken installer.
[CmdletBinding()]
param(
  [string]$BuildOutputDir = '',
  [string]$DistributionDir = (Join-Path $PSScriptRoot '..\dist\LomaTunes'),
  [string]$BundleFile = (Join-Path $PSScriptRoot '..\build\index.windows.bundle'),
  # Online installer: python\ is NOT packaged (python-app\, our own
  # code, still ships inside the setup); the
  # setup downloads the pinned payload zip from the public
  # LomaTunes-Python-dependances repository at install time and
  # extracts it into the app folder (see installer\LomaTunes.nsi).
  [switch]$ExcludePython
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

if (-not $BuildOutputDir) {
  $candidates = @(Get-ChildItem (Join-Path $root 'windows') -Recurse -Filter 'LomaTunes.exe' -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match '\\x64\\Release\\' } | Sort-Object FullName)
  if ($candidates.Count -ne 1) {
    throw "Expected exactly 1 Release x64 LomaTunes.exe under windows\, found $($candidates.Count). Build Release x64 first."
  }
  $BuildOutputDir = $candidates[0].DirectoryName
}
Write-Host "Build output: $BuildOutputDir"
Write-Host "Distribution: $DistributionDir"

if (Test-Path $DistributionDir) { Remove-Item $DistributionDir -Recurse -Force }
New-Item -ItemType Directory -Force $DistributionDir | Out-Null
$DistributionDir = (Resolve-Path $DistributionDir).Path

# Copy the build output, dropping build-only artifacts. python\ and
# python-app\ are re-copied from runtime\ below so the shipped tree is
# exactly the prepared runtime, stripped of headers/import libraries.
$excludeExt = @('.pdb', '.lib', '.exp', '.ipdb', '.iobj', '.ilk', '.obj', '.binlog', '.log')
Get-ChildItem $BuildOutputDir -Recurse -File | ForEach-Object {
  $rel = $_.FullName.Substring($BuildOutputDir.Length).TrimStart('\')
  if ($rel -match '^(python|python-app)\\') { return }
  if ($excludeExt -contains $_.Extension.ToLowerInvariant()) { return }
  if ($rel -match '__pycache__') { return }
  $dest = Join-Path $DistributionDir $rel
  New-Item -ItemType Directory -Force (Split-Path $dest -Parent) | Out-Null
  Copy-Item $_.FullName $dest -Force
}

# Bundle: the RNW build normally copies Bundle\ next to the exe; fall back
# to the Metro bundle produced by `npm run bundle:windows`.
$bundleDest = Join-Path $DistributionDir 'Bundle\index.windows.bundle'
# Always ship the workflow-produced bundle: MSBuild also generates one
# next to the exe (entry index.js), which would silently override the
# variant the workflow bundled (e.g. the minimal diagnostic root).
if (-not (Test-Path $BundleFile)) { throw "JS bundle missing: $BundleFile" }
New-Item -ItemType Directory -Force (Split-Path $bundleDest -Parent) | Out-Null
Copy-Item $BundleFile $bundleDest -Force
Write-Host "Bundle shipped: $BundleFile -> $bundleDest ($((Get-Item $bundleDest).Length) bytes)"
# Bundle freshness: a stale bundle (older than the JS/config it
# was built from) must never ship silently -- the installer
# would carry last week's interface under this week's version.
# CI bundles minutes before packaging; a local run that forgot
# to rebundle after editing src fails here instead.
$bundleTime = (Get-Item $BundleFile).LastWriteTimeUtc
$newestInput = $null
foreach ($inputRoot in @((Join-Path $root 'index.js'),
    (Join-Path $root 'metro.config.js'),
    (Join-Path $root 'metro-resolver.cjs'),
    (Join-Path $root 'babel.config.js'),
    (Join-Path $root 'src'),
    (Join-Path $root '..\LomaTunes-app-for-Android\src'))) {
  if (-not (Test-Path $inputRoot)) { continue }
  $items = if ((Get-Item $inputRoot).PSIsContainer) {
    Get-ChildItem $inputRoot -Recurse -File
  } else { @(Get-Item $inputRoot) }
  foreach ($item in $items) {
    if (-not $newestInput -or
        $item.LastWriteTimeUtc -gt $newestInput.LastWriteTimeUtc) {
      $newestInput = $item
    }
  }
}
if ($newestInput -and
    $bundleTime -lt $newestInput.LastWriteTimeUtc.AddSeconds(-2)) {
  throw ("JS bundle is stale: $BundleFile ($bundleTime) is older than " +
    "$($newestInput.FullName) ($($newestInput.LastWriteTimeUtc)). " +
    'Re-run npm run bundle:windows.')
}
# Metro assets emitted beside the bundle (--assets-dest
# build/assets) ship as Bundle\assets, replacing whatever the
# MSBuild output carried: a bundle referencing a new asset over
# an old asset tree is a broken install, and the hot update
# payload carries the same Bundle/assets tree.
$assetsSrc = Join-Path (Split-Path $BundleFile -Parent) 'assets'
$assetsDest = Join-Path $DistributionDir 'Bundle\assets'
if (Test-Path $assetsDest) { Remove-Item $assetsDest -Recurse -Force }
if (Test-Path $assetsSrc) {
  $assetFiles = @(Get-ChildItem $assetsSrc -Recurse -File)
  if ($assetFiles.Count -gt 0) {
    Copy-Item $assetsSrc $assetsDest -Recurse -Force
    Write-Host "Bundle assets shipped: $($assetFiles.Count) file(s) -> $assetsDest"
  }
}

# Embedded CPython + shared Python code, minus build-time-only parts.
# Skipped for the online installer (payload downloaded at install).
foreach ($tree in $(if ($ExcludePython) { @('python-app') } else { @('python', 'python-app') })) {
  $src = Join-Path $root "runtime\$tree"
  if (-not (Test-Path $src)) { throw "Prepared runtime missing: $src (run scripts\prepare-python-runtime.ps1)" }
  Copy-Item $src (Join-Path $DistributionDir $tree) -Recurse -Force
}
# Standard library only: never ship legacy third-party Python packages.
foreach ($legacy in @('yt_dlp','ytmusicapi','pykakasi','pypinyin','hangul_romanize','jaconv','unidecode')) {
  $legacyPath = Join-Path $DistributionDir "python\Lib\site-packages\$legacy"
  if (Test-Path $legacyPath) { Remove-Item $legacyPath -Recurse -Force }
}
foreach ($never in @('python\include', 'python\libs')) {
  $p = Join-Path $DistributionDir $never
  if (Test-Path $p) { Remove-Item $p -Recurse -Force }
}
Get-ChildItem $DistributionDir -Recurse -Directory -Filter '__pycache__' |
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

# LomaTunes.exe links python312.lib, so the loader needs python312.dll
# (and its VC runtime) next to the executable at process start, in
# addition to the embedded runtime tree under python\.
foreach ($dll in $(if ($ExcludePython) { @() } else { @('python312.dll', 'vcruntime140.dll', 'vcruntime140_1.dll') })) {
  $srcDll = Join-Path $DistributionDir "python\$dll"
  if (Test-Path $srcDll) { Copy-Item $srcDll (Join-Path $DistributionDir $dll) -Force }
}

# App-local Visual C++ runtime: shipping the CRT DLLs beside the exe
# (Microsoft-supported app-local deployment) removes the system-wide
# VC++ Redistributable prerequisite, whose installer was the step
# demanding administrator rights (UAC password prompt) on install.
# Source is the prepared Python runtime tree, which already carries
# the exact redistributable DLLs copied by prepare-python-runtime.ps1;
# the online installer also copies msvcp140.dll from the payload.
foreach ($dll in @('msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll')) {
  $destDll = Join-Path $DistributionDir $dll
  if (Test-Path $destDll) { continue }
  $srcDll = Join-Path $root "runtime\python\$dll"
  if (-not (Test-Path $srcDll)) {
    throw "App-local VC++ runtime DLL missing: $srcDll (run scripts\prepare-python-runtime.ps1)"
  }
  Copy-Item $srcDll $destDll -Force
  Write-Host "App-local VC++ runtime: $dll"
}

# Third-party notices for the compiled-in audio engine
# (miniaudio) and the bundled FFmpeg payload.
$noticesSrc = Join-Path $root '..\shared\native\loma-audio-engine\THIRD-PARTY-NOTICES.txt'
if (-not (Test-Path $noticesSrc -PathType Leaf) -or (Get-Item $noticesSrc).Length -eq 0) { throw "Third-party notices missing or empty: $noticesSrc" }
Copy-Item $noticesSrc (Join-Path $DistributionDir 'THIRD-PARTY-NOTICES.txt') -Force
Write-Host "Third-party notices shipped: THIRD-PARTY-NOTICES.txt"

# Shortcut icon file: the desktop/Start Menu shortcuts and the uninstall
# entry point at this .ico explicitly (installer\LomaTunes.nsi
# IconFilename), because relying on Explorer extracting the icon embedded
# in LomaTunes.exe left the desktop shortcut blank on a real machine even
# though the taskbar/window icon (set at runtime) and the installer icon
# (SetupIconFile) showed fine.
$iconSrc = Join-Path $root 'windows\LomaTunesWindows\LomaTunesWindows.ico'
if (-not (Test-Path $iconSrc)) { throw "App icon missing: $iconSrc" }
Copy-Item $iconSrc (Join-Path $DistributionDir 'LomaTunes.ico') -Force
Write-Host "Shortcut icon shipped: LomaTunes.ico ($((Get-Item $iconSrc).Length) bytes)"

# Delta updater: shipped in the app folder so an installed copy can
# update by downloading only changed files (hash manifest published
# with each Release; see tools\delta-update.cjs). It falls back to
# the full Setup whenever the delta does not apply.
$updaterSrc = Join-Path $root 'installer\LomaTunes-Update.ps1'
if (-not (Test-Path $updaterSrc)) { throw "Delta updater missing: $updaterSrc" }
Copy-Item $updaterSrc (Join-Path $DistributionDir 'LomaTunes-Update.ps1') -Force
Write-Host "Delta updater shipped: LomaTunes-Update.ps1 ($((Get-Item $updaterSrc).Length) bytes)"
# Testing native updater (GitHub PowerShell): shipped in both
# trees here; the workflow removes it from main and removes the
# main delta updater from Testing, so each identity carries only
# its own updater.
$nativeUpdaterSrc = Join-Path $root 'installer\LomaTunes-NativeUpdate.ps1'
if (-not (Test-Path $nativeUpdaterSrc)) { throw "Native updater missing: $nativeUpdaterSrc" }
Copy-Item $nativeUpdaterSrc (Join-Path $DistributionDir 'LomaTunes-NativeUpdate.ps1') -Force
Write-Host "Native updater shipped: LomaTunes-NativeUpdate.ps1 ($((Get-Item $nativeUpdaterSrc).Length) bytes)"

# Required files, at the exact paths the native code resolves.
$required = @(
  'LomaTunes.exe',
  'LomaTunes.ico',
  'Bundle\index.windows.bundle',
  'Microsoft.WindowsAppRuntime.Bootstrap.dll',
  'msvcp140.dll',
  'vcruntime140.dll',
  'vcruntime140_1.dll',
  'LomaTunes-Update.ps1',
  'LomaTunes-NativeUpdate.ps1',
  'THIRD-PARTY-NOTICES.txt',
  # python-app\ ships inside the setup in BOTH variants (only the
  # CPython tree is downloaded online), so every module the app
  # imports is required in both -- windows_video.py included: it
  # is imported lazily by stream.py on the videoclip path, so a
  # distribution missing it only failed when a clip was opened.
  'python-app\ytdlp\main.py',
  'python-app\ytdlp\innertube.py',
  'python-app\ytdlp\stream.py',
  'python-app\ytdlp\windows_video.py'
)
# Payload completeness, not just the named modules: every .py in
# the shared source tree must be in the distribution, so the next
# lazily-imported module cannot silently go missing either.
$sharedPython = (Resolve-Path (Join-Path $root '..\shared\python\ytdlp')).Path
if (-not (Test-Path $sharedPython)) { throw "Shared Python source missing: $sharedPython" }
foreach ($module in @(Get-ChildItem $sharedPython -Recurse -Filter '*.py' -File)) {
  $relModule = $module.FullName.Substring($sharedPython.Length).TrimStart('\')
  $shipped = Join-Path $DistributionDir "python-app\ytdlp\$relModule"
  if (-not (Test-Path $shipped) -or (Get-Item $shipped).Length -eq 0) {
    throw "Distribution missing Python module: python-app\ytdlp\$relModule"
  }
}
if (-not $ExcludePython) {
  $required += @(
    'python\python312.dll',
    'python\vcruntime140.dll'
  )
} else {
  # The online setup must not silently ship a stale Python tree.
  foreach ($tree in @('python')) {
    if (Test-Path (Join-Path $DistributionDir $tree)) {
      throw "Online distribution must not contain $tree (payload is downloaded at install)"
    }
  }
}
foreach ($must in $required) {
  if (-not (Test-Path (Join-Path $DistributionDir $must))) {
    throw "Distribution missing required file: $must"
  }
}
# Exactly one main executable.
$exes = @(Get-ChildItem $DistributionDir -Filter '*.exe' -File)
if ($exes.Count -ne 1 -or $exes[0].Name -ne 'LomaTunes.exe') {
  throw "Distribution must contain exactly LomaTunes.exe, found: $($exes.Name -join ', ')"
}
# No build-only files may ship.
$leaked = @(Get-ChildItem $DistributionDir -Recurse -File |
  Where-Object { $excludeExt -contains $_.Extension.ToLowerInvariant() -or $_.Name -eq 'Python.h' })
if ($leaked.Count -gt 0) { throw "Build-only files leaked into distribution: $($leaked.FullName -join ', ')" }

# PE dependency audit: every DLL LomaTunes.exe imports must be either in
# the distribution folder or a Windows system DLL. dumpbin is
# REQUIRED: without it the audit cannot run, and shipping an
# unaudited distribution is exactly how a missing DLL reached
# users. Absence fails packaging, never a warning.
$dumpbinCmd = Get-Command dumpbin.exe -ErrorAction SilentlyContinue
$dumpbin = if ($dumpbinCmd) { $dumpbinCmd.Source } else { $null }
if (-not $dumpbin) {
  $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
  if (Test-Path $vswhere) {
    $vsPath = & $vswhere -latest -products * -property installationPath
    $found = Get-ChildItem "$vsPath\VC\Tools\MSVC" -Recurse -Filter 'dumpbin.exe' -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -match 'Hostx64\\x64' } | Select-Object -First 1
    if ($found) { $dumpbin = $found.FullName }
  }
}
if ($dumpbin) {
  $imports = & $dumpbin /dependents (Join-Path $DistributionDir 'LomaTunes.exe') |
    Select-String -Pattern '^\s+(\S+\.dll)\s*$' | ForEach-Object { $_.Matches[0].Groups[1].Value }
  Write-Host "LomaTunes.exe imports: $($imports -join ', ')"
  foreach ($dll in $imports) {
    $local = Test-Path (Join-Path $DistributionDir $dll)
    if ($ExcludePython -and $dll -match '^python312\.dll$') {
      # Copied beside the exe by the online installer after it
      # extracts the verified Python payload.
      $local = $true
    }
    # api-ms-win-*/ext-ms-* are API-set contracts resolved by the OS
    # loader (and the VC redistributable), not physical DLL files.
    $system = ($dll -match '^(api-ms-win-|ext-ms-)') -or
      (Test-Path (Join-Path $env:SystemRoot "System32\$dll"))
    if (-not $local -and -not $system) {
      throw "Imported DLL neither in distribution nor in System32: $dll"
    }
    Write-Host "  $dll -> $(if ($local) { 'distribution' } else { 'System32' })"
  }
} else {
  throw 'dumpbin.exe not found; PE dependency audit cannot run. Install the Visual Studio C++ tools or run from a VS developer environment.'
}

# Preliminary distribution manifest (hash of every shipped
# file). The workflow regenerates it after FFmpeg staging and
# the Testing rename/fingerprint, then verifies the final tree
# before makensis; this copy keeps a manual packaging run from
# producing an installer without one.
$manifestTool = Join-Path $PSScriptRoot 'distribution-manifest.mjs'
& node $manifestTool write $DistributionDir
if ($LASTEXITCODE -ne 0) { throw 'distribution-manifest generation failed' }

$files = Get-ChildItem $DistributionDir -Recurse -File
$total = ($files | Measure-Object Length -Sum).Sum
$exeItem = Get-Item (Join-Path $DistributionDir 'LomaTunes.exe')
$exeHash = (Get-FileHash $exeItem.FullName -Algorithm SHA256).Hash
Write-Host "LomaTunes.exe: $($exeItem.Length) bytes SHA256 $exeHash"
if ($env:GITHUB_STEP_SUMMARY) { "LomaTunes.exe: $($exeItem.Length) bytes, SHA256 $exeHash" >> $env:GITHUB_STEP_SUMMARY }
Write-Host "Distribution ready: $($files.Count) files, $total bytes"
$files | ForEach-Object { $_.FullName.Substring($DistributionDir.Length).TrimStart('\') } |
  Sort-Object | Select-Object -First 60
