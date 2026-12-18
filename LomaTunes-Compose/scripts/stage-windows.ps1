# Assemble the Windows Compose distribution folder that the NSIS
# installer packages. Layout (everything resolved relative to the exe):
#   LomaTunesCompose.exe   Compose Desktop launcher (bundled JVM)
#   app\                   application jars + launcher config
#   runtime\               jlink runtime from createDistributable
#   native\                lomatunes_backend.dll (JNI -> EmbeddedPython
#                          + PlayerEngine, the existing native engines)
#   python-app\ytdlp\      local Python backend code
#   python\                embedded CPython (only with -IncludePython;
#                          the online NSIS setup downloads the pinned
#                          payload at install time instead)
#   LomaTunes.ico, LICENSE, NOTICE.md, THIRD_PARTY_NOTICES.md
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$AppImageDir,
  [Parameter(Mandatory = $true)][string]$NativeDll,
  [string]$PythonTree = '',
  [switch]$IncludePython,
  [string]$OutDir = (Join-Path $PSScriptRoot '..\dist\LomaTunesCompose')
)
$ErrorActionPreference = 'Stop'
$composeRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$repoRoot = (Resolve-Path (Join-Path $composeRoot '..')).Path

if (Test-Path $OutDir) { Remove-Item $OutDir -Recurse -Force }
New-Item -ItemType Directory -Force $OutDir | Out-Null
Copy-Item (Join-Path $AppImageDir '*') $OutDir -Recurse -Force
# jlink keeps link-time .lib files in runtime\lib; the app never loads
# them, so they are unnecessary components in the distribution.
Get-ChildItem (Join-Path $OutDir 'runtime\lib') -Filter '*.lib' -ErrorAction SilentlyContinue |
  Remove-Item -Force

New-Item -ItemType Directory -Force (Join-Path $OutDir 'native') | Out-Null
Copy-Item $NativeDll (Join-Path $OutDir 'native\lomatunes_backend.dll') -Force

$pythonApp = Join-Path $OutDir 'python-app'
New-Item -ItemType Directory -Force $pythonApp | Out-Null
Copy-Item (Join-Path $composeRoot 'backend\python\ytdlp') $pythonApp -Recurse -Force
Get-ChildItem $OutDir -Recurse -Directory -Filter '__pycache__' |
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

if ($IncludePython) {
  if (-not $PythonTree -or -not (Test-Path (Join-Path $PythonTree 'python312.dll'))) {
    throw "IncludePython requires -PythonTree with python312.dll"
  }
  Copy-Item $PythonTree (Join-Path $OutDir 'python') -Recurse -Force
  foreach ($never in @('python\include', 'python\libs')) {
    $path = Join-Path $OutDir $never
    if (Test-Path $path) { Remove-Item $path -Recurse -Force }
  }
  foreach ($dll in @('python312.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll')) {
    $src = Join-Path $OutDir "python\$dll"
    if (Test-Path $src) { Copy-Item $src (Join-Path $OutDir $dll) -Force }
  }
  Copy-Item (Join-Path $OutDir 'python\python312.dll') `
    (Join-Path $OutDir 'native\python312.dll') -Force
}

$icon = Join-Path $repoRoot 'LomaTunes-app-for-Windows\windows\LomaTunesWindows\LomaTunesWindows.ico'
Copy-Item $icon (Join-Path $OutDir 'LomaTunes.ico') -Force
foreach ($doc in @('LICENSE', 'NOTICE.md', 'THIRD_PARTY_NOTICES.md')) {
  Copy-Item (Join-Path $composeRoot $doc) (Join-Path $OutDir $doc) -Force
}

$required = @(
  'LomaTunesCompose.exe',
  'native\lomatunes_backend.dll',
  'python-app\ytdlp\main.py',
  'LomaTunes.ico',
  'LICENSE'
)
if ($IncludePython) {
  $required += @('python\python312.dll', 'python\Lib\site-packages\yt_dlp\__init__.py')
} elseif (Test-Path (Join-Path $OutDir 'python')) {
  throw 'Online distribution must not contain python\ (payload is downloaded at install)'
}
foreach ($must in $required) {
  if (-not (Test-Path (Join-Path $OutDir $must))) {
    throw "Distribution missing required file: $must"
  }
}
$leaked = @(Get-ChildItem $OutDir -Recurse -File |
  Where-Object { $_.Extension -in @('.pdb', '.lib', '.exp', '.obj', '.ilk') })
if ($leaked.Count -gt 0) {
  throw "Build-only files leaked into distribution: $($leaked.FullName -join ', ')"
}
$files = Get-ChildItem $OutDir -Recurse -File
$total = ($files | Measure-Object Length -Sum).Sum
Write-Host "Distribution ready: $($files.Count) files, $total bytes -> $OutDir"
