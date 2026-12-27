param(
  [Parameter(Mandatory = $true)][ValidateSet('online', 'offline')][string]$Mode,
  [Parameter(Mandatory = $true)][string]$Destination,
  [string]$PythonUrl = '',
  [string]$PythonSha256 = '',
  [string]$OfflineRuntimeInstaller = '',
  [string]$OfflineWebView2Installer = ''
)
# .NET APIs for download/hash/zip: module cmdlets are not guaranteed
# to load in the Windows PowerShell 5.1 host NSIS invokes.
$ErrorActionPreference = 'Stop'
try { Start-Transcript -Path (Join-Path $env:TEMP 'lomatunes-prerequisites.log') -Force | Out-Null } catch {}
$ProgressPreference = 'SilentlyContinue'
$env:PSModulePath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\Modules"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
New-Item -ItemType Directory -Force $Destination | Out-Null

function Download-File([string]$Url, [string]$Path) {
  $client = New-Object System.Net.WebClient
  try { $client.DownloadFile($Url, $Path) } finally { $client.Dispose() }
}
function Get-Sha256([string]$Path) {
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
      return ([System.BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
  } finally { $stream.Dispose() }
}
function Remove-LegacyPythonPackages {
  # Standard library only: the immutable payload still contains the
  # removed third-party packages; delete them before the app runs.
  $site = Join-Path $Destination 'python\Lib\site-packages'
  foreach ($name in @('yt_dlp', 'ytmusicapi', 'pykakasi', 'pypinyin',
      'hangul_romanize', 'jaconv', 'unidecode')) {
    $path = Join-Path $site $name
    if (Test-Path $path) { Remove-Item $path -Recurse -Force }
  }
}
function Copy-PythonDlls {
  foreach ($dll in @('python312.dll', 'vcruntime140.dll',
      'vcruntime140_1.dll', 'msvcp140.dll')) {
    $source = Join-Path $Destination "python\$dll"
    if (Test-Path $source) {
      Copy-Item $source (Join-Path $Destination $dll) -Force
    }
    # Verify at the destination, not just the copy: a payload
    # missing one of these beside python312.dll (and no copy
    # already placed by the installer) silently left the exe
    # unable to load, yet the payload marker below was still
    # written and the next install skipped the repair. Throw
    # here, before the marker, so the install fails honestly
    # and a retry re-downloads/repairs.
    if (-not (Test-Path (Join-Path $Destination $dll))) {
      throw "Python runtime DLL is missing: $dll"
    }
  }
}

# Windows App SDK Runtime 1.8, per-user, no elevation.
$runtimeReady = $false
try {
  $runtimeReady = [bool](Get-AppxPackage -Name 'Microsoft.WindowsAppRuntime.1.8' |
    Where-Object { $_.Architecture -eq 'X64' })
} catch { $runtimeReady = $false }
if (-not $runtimeReady) {
  $runtimeInstaller = $OfflineRuntimeInstaller
  if ($Mode -eq 'online') {
    $runtimeInstaller = Join-Path $env:TEMP 'windowsappruntimeinstall-x64.exe'
    Download-File 'https://aka.ms/windowsappsdk/1.8/latest/windowsappruntimeinstall-x64.exe' $runtimeInstaller
    Import-Module Microsoft.PowerShell.Security
    $signature = Get-AuthenticodeSignature -LiteralPath $runtimeInstaller
    if ($signature.Status -ne 'Valid' -or
        $signature.SignerCertificate.Subject -notmatch 'Microsoft Corporation') {
      throw "Authenticode verification failed: $($signature.Status)"
    }
  }
  if (-not $runtimeInstaller -or -not (Test-Path $runtimeInstaller)) {
    throw 'Windows App SDK Runtime installer is missing.'
  }
  $process = Start-Process $runtimeInstaller -ArgumentList '--quiet' -Wait -PassThru
  if ($process.ExitCode -notin @(0, 1638, 3010)) {
    throw "Windows App SDK Runtime install failed: $($process.ExitCode)"
  }
}

# Microsoft Edge WebView2 Runtime (system Chromium) for the optional
# YouTube Music web-session login window. Detected by the documented
# EdgeUpdate client registry key; installed per-user from the
# official Microsoft Evergreen Bootstrapper when missing. The whole
# Chromium is never packaged with LomaTunes.
function Test-WebView2Runtime {
  $guid = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  foreach ($key in @(
      "HKCU:\Software\Microsoft\EdgeUpdate\Clients\$guid",
      "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$guid",
      "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\$guid")) {
    try {
      $pv = (Get-ItemProperty -Path $key -Name 'pv' -ErrorAction Stop).pv
      if ($pv -and $pv -ne '0.0.0.0') { return $true }
    } catch {}
  }
  return $false
}
if (-not (Test-WebView2Runtime)) {
  $webView2Installer = $OfflineWebView2Installer
  if ($Mode -eq 'online') {
    $webView2Installer = Join-Path $env:TEMP 'MicrosoftEdgeWebview2Setup.exe'
    Download-File 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' $webView2Installer
    Import-Module Microsoft.PowerShell.Security
    $signature = Get-AuthenticodeSignature -LiteralPath $webView2Installer
    if ($signature.Status -ne 'Valid' -or
        $signature.SignerCertificate.Subject -notmatch 'Microsoft Corporation') {
      throw "WebView2 Authenticode verification failed: $($signature.Status)"
    }
  }
  if (-not $webView2Installer -or -not (Test-Path $webView2Installer)) {
    throw 'Microsoft Edge WebView2 Runtime installer is missing.'
  }
  $process = Start-Process $webView2Installer -ArgumentList '/silent', '/install' -Wait -PassThru
  if ($process.ExitCode -notin @(0, 1638, 3010)) {
    throw "Microsoft Edge WebView2 Runtime install failed: $($process.ExitCode)"
  }
  if (-not (Test-WebView2Runtime)) {
    throw 'Microsoft Edge WebView2 Runtime was not detected after install.'
  }
}

$pendingMarker = $null
if ($Mode -eq 'online') {
  $marker = Join-Path $Destination 'python\.payload-sha256'
  # Marker + dll alone proved too little: a tree with the marker
  # and python312.dll but a gutted stdlib (partial delete,
  # antivirus quarantine) read as current and was never
  # repaired. Require the stdlib entry points the app imports
  # at startup too.
  # The four root DLLs beside the exe are deliberately NOT
  # part of "current": with an intact python\ tree a deleted
  # root DLL is repaired locally by Copy-PythonDlls below
  # (which copies from python\ and throws if it cannot), so
  # requiring them here forced a payload re-download -- and
  # failed the whole install offline -- for damage that
  # needed no network at all. The four python\ SOURCES are
  # part of "current", though: a source deleted from python\
  # while its root copy survived read as current, and the
  # day the root copy also went, local repair had nothing to
  # copy from and the install threw instead of re-downloading
  # the payload while it still could.
  $current = (Test-Path $marker) -and
    ((Get-Content $marker -Raw).Trim().ToLowerInvariant() -eq $PythonSha256.ToLowerInvariant()) -and
    (Test-Path (Join-Path $Destination 'python\python312.dll')) -and
    (Test-Path (Join-Path $Destination 'python\vcruntime140.dll')) -and
    (Test-Path (Join-Path $Destination 'python\vcruntime140_1.dll')) -and
    (Test-Path (Join-Path $Destination 'python\msvcp140.dll')) -and
    (Test-Path (Join-Path $Destination 'python\Lib\encodings\__init__.py')) -and
    (Test-Path (Join-Path $Destination 'python\Lib\site-packages'))
  if (-not $current) {
    # Download, hash-verify and extract to staging BEFORE touching
    # the installed Python tree: the old order deleted python\
    # first, so a failed download/hash left the app with no
    # Python at all. The previous tree is renamed aside and only
    # deleted after the new one verifies in place (rollback on
    # any failure in between).
    $zip = Join-Path $env:TEMP 'lomatunes-python-payload.zip'
    Download-File $PythonUrl $zip
    if ((Get-Sha256 $zip) -ne $PythonSha256.ToLowerInvariant()) {
      throw 'Python payload SHA-256 mismatch.'
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    # Extract to staging first: the payload root also carries runtime
    # DLLs (vcruntime140.dll etc.) that the installer already placed
    # in $Destination, and ExtractToDirectory refuses to overwrite.
    $staging = Join-Path $env:TEMP 'lomatunes-python-payload-extract'
    if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zip, $staging)
    if (-not (Test-Path (Join-Path $staging 'python\python312.dll'))) {
      throw 'Downloaded Python components are incomplete.'
    }
    $pythonDir = Join-Path $Destination 'python'
    $pythonBackup = Join-Path $env:TEMP 'lomatunes-python-previous'
    if (Test-Path $pythonBackup) { Remove-Item $pythonBackup -Recurse -Force }
    try {
      if (Test-Path $pythonDir) { Move-Item $pythonDir $pythonBackup }
      Copy-Item (Join-Path $staging '*') $Destination -Recurse -Force
      if (-not (Test-Path (Join-Path $Destination 'python\python312.dll'))) {
        throw 'Downloaded Python components are incomplete.'
      }
      # Marker is written only after Remove-LegacyPythonPackages
      # and Copy-PythonDlls below also succeed (see $pendingMarker
      # at the end): writing it here marked a payload current
      # even when those steps then failed, so the next install
      # skipped the download over a tree that still carried the
      # legacy packages / lacked the root DLLs.
      $pendingMarker = $marker
    } catch {
      if (Test-Path $pythonDir) {
        Remove-Item $pythonDir -Recurse -Force -ErrorAction SilentlyContinue
      }
      if (Test-Path $pythonBackup) { Move-Item $pythonBackup $pythonDir }
      throw
    }
    # Cleanup after success must not abort the install: the new
    # tree already verified in place, so a locked backup/staging
    # leftover in TEMP is cosmetic, not a failed prerequisite.
    try {
      if (Test-Path $pythonBackup) { Remove-Item $pythonBackup -Recurse -Force -ErrorAction Stop }
    } catch {}
    try { Remove-Item $staging -Recurse -Force -ErrorAction Stop } catch {}
    try { Remove-Item $zip -Force -ErrorAction Stop } catch {}
  }
}
Remove-LegacyPythonPackages
Copy-PythonDlls
if ($pendingMarker) {
  Set-Content -Path $pendingMarker -Value $PythonSha256.ToLowerInvariant() -NoNewline
}

try { Stop-Transcript | Out-Null } catch {}
