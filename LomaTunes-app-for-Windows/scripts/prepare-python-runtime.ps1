# Prepares the embedded CPython runtime for the Windows package.
# Run on Windows (or CI windows-latest) BEFORE building the .sln.
#
# Audit notes (Phase 5):
# - The embeddable zip has NO pip, NO headers (Python.h) and NO import
#   library (python312.lib). The old script used whatever `python` was on
#   PATH, which could be any version/architecture.
# - This script downloads two official artifacts for the exact same
#   CPython version:
#     1. python-<ver>-embed-amd64.zip (python.org) -> runtime/python
#     2. NuGet package "python" <ver> (Python Software Foundation)
#        -> preparation interpreter + include/ + libs/
# - The preparation interpreter is invoked by explicit path, version and
#   architecture are verified. No third-party packages are installed:
#   the provider uses only the standard library.
# - VC++ runtime DLLs are copied next to python312.dll when a VS
#   redistributable folder is found.
param(
  [string]$PythonVersion = "3.12.10",
  [string]$OutDir = "$PSScriptRoot\..\runtime\python",
  [string]$VcRedistDir = ""
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$minor = ($PythonVersion -split '\.')[0..1] -join ''
$work = Join-Path $env:TEMP "lomatunes-python-prep-$PythonVersion"
New-Item -ItemType Directory -Force $work, $OutDir | Out-Null
function Get-File($url, $dest) {
  # Reuse the Actions cache when present; either way record the SHA-256
  # so a corrupt cached download is visible in the log, and extraction
  # plus the interpreter version/architecture checks below fail closed.
  if (Test-Path $dest) {
    Write-Host "Reusing cached download: $dest"
  } else {
    Write-Host "Downloading: $url"
    Invoke-WebRequest $url -OutFile $dest
  }
  Write-Host "SHA256 $(Split-Path $dest -Leaf): $((Get-FileHash $dest -Algorithm SHA256).Hash)"
}

# 1. Embeddable distribution -> runtime/python
$zip = "python-$PythonVersion-embed-amd64.zip"
Get-File "https://www.python.org/ftp/python/$PythonVersion/$zip" "$work\$zip"
Expand-Archive "$work\$zip" -DestinationPath $OutDir -Force
if (-not (Test-Path "$OutDir\python$minor.dll")) { throw "python$minor.dll missing after extracting $zip" }
$pth = Get-ChildItem $OutDir -Filter "python*._pth" | Select-Object -First 1
$lines = (Get-Content $pth.FullName) -replace '^#import site', 'import site'
if ($lines -notcontains 'Lib\site-packages') { $lines += 'Lib\site-packages' }
Set-Content $pth.FullName $lines

# 2. Official NuGet python package: prep interpreter + headers/libs
$nupkg = "$work\python.$PythonVersion.nupkg"
Get-File "https://www.nuget.org/api/v2/package/python/$PythonVersion" $nupkg
$nugetDir = "$work\nuget"
if (Test-Path $nugetDir) { Remove-Item $nugetDir -Recurse -Force }
Expand-Archive $nupkg -DestinationPath $nugetDir -Force
$tools = "$nugetDir\tools"
$prepPython = "$tools\python.exe"
if (-not (Test-Path $prepPython)) { throw "Preparation interpreter not found: $prepPython" }
foreach ($needed in @("$tools\include\Python.h", "$tools\libs\python$minor.lib")) {
  if (-not (Test-Path $needed)) { throw "Official package is missing $needed" }
}
$probe = & $prepPython -c "import sys,platform;print(sys.version_info[0],sys.version_info[1],sys.version_info[2],platform.machine())"
if ($LASTEXITCODE -ne 0) { throw "Preparation interpreter failed to run" }
$parts = $probe.Trim() -split '\s+'
$expected = $PythonVersion -split '\.'
if ($parts[0] -ne $expected[0] -or $parts[1] -ne $expected[1] -or $parts[2] -ne $expected[2]) {
  throw "Preparation interpreter is $($parts[0]).$($parts[1]).$($parts[2]), expected $PythonVersion"
}
if ($parts[3] -ne 'AMD64') { throw "Preparation interpreter architecture is $($parts[3]), expected AMD64" }
Write-Host "Preparation interpreter: CPython $PythonVersion AMD64 ($prepPython)"
Copy-Item "$tools\include" "$OutDir\include" -Recurse -Force
New-Item -ItemType Directory -Force "$OutDir\libs" | Out-Null
Copy-Item "$tools\libs\python$minor.lib" "$OutDir\libs\" -Force
if (-not (Test-Path "$OutDir\libs\python$minor.lib")) { throw "python$minor.lib not in place" }

# 3. No third-party dependencies: standard library only. Keep an empty
# site-packages so the embeddable ._pth entry stays valid.
$sitePackages = "$OutDir\Lib\site-packages"
New-Item -ItemType Directory -Force $sitePackages | Out-Null

# 4. Shared Python package (single source: shared/python, also used
# by Android/Chaquopy) -> runtime/python-app
$appDir = "$PSScriptRoot\..\runtime\python-app"
if (Test-Path $appDir) { Remove-Item $appDir -Recurse -Force }
Copy-Item "$PSScriptRoot\..\..\shared\python" $appDir -Recurse -Force
Get-ChildItem $appDir -Recurse -Directory -Filter __pycache__ -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force
# A locally generated Android oauth-client.json may sit in the shared
# tree; Windows only ever gets that file from its own env below.
if (Test-Path "$appDir\ytdlp\oauth-client.json") { Remove-Item "$appDir\ytdlp\oauth-client.json" -Force }

# 4b. Google OAuth TV client (device-flow login), generated from CI
# secrets/variables; never committed. Absence only disables YouTube login.
if ($env:LOMATUNES_GOOGLE_CLIENT_ID -and $env:LOMATUNES_GOOGLE_CLIENT_SECRET) {
  @{ client_id = $env:LOMATUNES_GOOGLE_CLIENT_ID; client_secret = $env:LOMATUNES_GOOGLE_CLIENT_SECRET } |
    ConvertTo-Json | Set-Content "$appDir\ytdlp\oauth-client.json" -Encoding utf8
  Write-Host "Google OAuth client config written (values not printed)"
} else {
  Write-Host "Google OAuth client not configured; YouTube login disabled in this build"
}

# 5. VC++ runtime DLLs next to python312.dll
if (-not $VcRedistDir) {
  $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
  if (Test-Path $vswhere) {
    $vsPath = & $vswhere -latest -products * -property installationPath
    if ($vsPath) {
      $crtDll = Get-ChildItem "$vsPath\VC\Redist" -Recurse -Filter 'vcruntime140.dll' -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -match '\\x64\\' } |
        Sort-Object FullName -Descending | Select-Object -First 1
      if ($crtDll) { $VcRedistDir = $crtDll.DirectoryName }
    }
  }
}
$vcCopied = @()
if ($VcRedistDir -and (Test-Path $VcRedistDir)) {
  foreach ($dll in @('vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll')) {
    if (Test-Path "$VcRedistDir\$dll") { Copy-Item "$VcRedistDir\$dll" "$OutDir\$dll" -Force; $vcCopied += $dll }
  }
}
if ($vcCopied.Count -eq 0 -and (Test-Path "$env:SystemRoot\System32\vcruntime140.dll")) {
  foreach ($dll in @('vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll')) {
    if (Test-Path "$env:SystemRoot\System32\$dll") { Copy-Item "$env:SystemRoot\System32\$dll" "$OutDir\$dll" -Force; $vcCopied += $dll }
  }
  if ($vcCopied.Count -gt 0) { Write-Host "VC++ runtime copied from System32: $($vcCopied -join ', ')" }
}
if ($vcCopied.Count -eq 0) {
  Write-Warning "VC++ runtime DLLs not copied (no redist folder found). Target machine will need VC++ 2015-2022 x64 redistributable."
} else { Write-Host "VC++ runtime copied: $($vcCopied -join ', ')" }

# 6. Verify with the embeddable interpreter itself (.pyd load check).
# Import EVERY shipped module, not a named few: windows_video is
# imported lazily by stream.py on the videoclip path, so a payload
# missing or breaking it passed this check and only failed when a
# clip was opened on a user's machine.
$embedPython = "$OutDir\python.exe"
# Path via environment, never interpolated into the Python
# string: an apostrophe in the checkout/profile path
# (C:\Users\O'Brien\...) broke the r'...' literal and the
# verification died with a SyntaxError on a healthy runtime.
$env:LOMATUNES_VERIFY_APP_DIR = $appDir
$verify = "import os, sys, pkgutil, importlib; sys.path.insert(0, os.environ['LOMATUNES_VERIFY_APP_DIR']); import ytdlp; mods = sorted(m.name for m in pkgutil.iter_modules(ytdlp.__path__)); [importlib.import_module('ytdlp.' + m) for m in mods]; assert 'windows_video' in mods, mods; print('embed-ok', sys.version.split()[0], ','.join(mods))"
& $embedPython -c $verify
if ($LASTEXITCODE -ne 0) { throw "Embedded runtime verification failed (imports/.pyd)" }
$pyd = Get-ChildItem $sitePackages -Recurse -Filter '*.pyd' -ErrorAction SilentlyContinue
Write-Host "Native modules (.pyd) in site-packages: $($pyd.Count)"
Write-Host "Embedded CPython $PythonVersion ready in $OutDir"
