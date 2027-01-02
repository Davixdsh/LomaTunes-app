param(
  [Parameter(Mandatory = $true)][ValidateSet('online', 'offline')][string]$Mode,
  [Parameter(Mandatory = $true)][string]$Destination,
  # Prerequisites = Windows App SDK + WebView2 only; runs BEFORE
  # the installer overwrites anything, so a missing/broken
  # runtime or a failed download aborts with the previous
  # installation untouched. Python = the embedded-Python payload
  # into Destination; runs after the staged swap (the app is
  # closed by then). All = both, for manual/delta use.
  [ValidateSet('All', 'Prerequisites', 'Python')][string]$Phase = 'All',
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
# Destination is only written by the Python phase; the
# prerequisites phase must not create/touch the install folder.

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

if ($Phase -ne 'Python') {
# Windows App SDK Runtime 1.8, per-user, no elevation.
$runtimeReady = $false
try {
  # Presence is not enough: an x64 package of the 1.8 family at
  # a real version. A stub/older registration must trigger the
  # installer instead of a bootstrapper failure at first launch.
  $runtimeReady = [bool](Get-AppxPackage -Name 'Microsoft.WindowsAppRuntime.1.8' |
    Where-Object {
      $_.Architecture -eq 'X64' -and $_.Version -ge [version]'1.8.0.0'
    })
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
  $runtimeReady = $false
  try {
    $runtimeReady = [bool](Get-AppxPackage -Name 'Microsoft.WindowsAppRuntime.1.8' |
      Where-Object {
        $_.Architecture -eq 'X64' -and $_.Version -ge [version]'1.8.0.0'
      })
  } catch { $runtimeReady = $false }
  if (-not $runtimeReady) {
    throw 'Windows App SDK Runtime 1.8 x64 was not detected after install.'
  }
}

# Microsoft Edge WebView2 Runtime (system Chromium) for the optional
# YouTube Music web-session login window. Detected by the documented
# EdgeUpdate client registry key; installed per-user from the
# official Microsoft Evergreen Bootstrapper when missing. The whole
# Chromium is never packaged with LomaTunes.
# Minimum Evergreen runtime the clip/login surfaces are tested
# against. Presence alone (any pv in the registry) let a years-old
# or half-removed runtime through: the registry said installed,
# CoreWebView2 creation then failed at first clip with no
# installer error to act on. Health = version at/above the floor
# AND the runtime executable actually present under the recorded
# location (or the standard per-machine/per-user folders).
$script:WebView2MinVersion = [version]'120.0.0.0'
function Get-WebView2RuntimeInfo {
  $guid = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  # Every registration is checked until a HEALTHY one is found:
  # a stale per-user key (old version, exe deleted) used to
  # shadow a healthy per-machine runtime registered later in
  # the list, so the bootstrapper ran -- and could fail the
  # install -- over a runtime that was already fine. The first
  # unhealthy registration is kept only for diagnostics when
  # no healthy one exists anywhere.
  $unhealthy = $null
  foreach ($key in @(
      "HKCU:\Software\Microsoft\EdgeUpdate\Clients\$guid",
      "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$guid",
      "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\$guid")) {
    try {
      $props = Get-ItemProperty -Path $key -ErrorAction Stop
      $pv = $props.pv
      if (-not $pv -or $pv -eq '0.0.0.0') { continue }
      $version = $null
      try { $version = [version]$pv } catch { continue }
      $candidates = @()
      if ($props.location) {
        $candidates += (Join-Path $props.location "$pv\msedgewebview2.exe")
        $candidates += (Join-Path $props.location 'msedgewebview2.exe')
      }
      foreach ($base in @(
          "$env:ProgramFiles\Microsoft\EdgeWebView\Application",
          "${env:ProgramFiles(x86)}\Microsoft\EdgeWebView\Application",
          "$env:LOCALAPPDATA\Microsoft\EdgeWebView\Application")) {
        if ($base) { $candidates += (Join-Path $base "$pv\msedgewebview2.exe") }
      }
      $exe = $candidates | Where-Object { Test-Path -LiteralPath $_ } |
        Select-Object -First 1
      $info = @{ Version = $version; Exe = $exe; Key = $key }
      if ($version -ge $script:WebView2MinVersion -and $exe) {
        return $info
      }
      if (-not $unhealthy) { $unhealthy = $info }
    } catch {}
  }
  return $unhealthy
}
function Test-WebView2Runtime {
  $info = Get-WebView2RuntimeInfo
  return [bool]($info -and $info.Version -ge $script:WebView2MinVersion `
    -and $info.Exe)
}
if (-not (Test-WebView2Runtime)) {
  $before = Get-WebView2RuntimeInfo
  if ($before) {
    Write-Host ("WebView2 runtime present but not healthy: version " +
      "$($before.Version), exe '$($before.Exe)' (need >= " +
      "$script:WebView2MinVersion with msedgewebview2.exe present); " +
      'running the Microsoft bootstrapper to repair/update it.')
  }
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
  # NOTE (offline honesty): MicrosoftEdgeWebview2Setup.exe is the
  # Evergreen BOOTSTRAPPER, not the runtime. Embedding it does
  # not make the offline setup self-contained for WebView2: when
  # the runtime is missing/unhealthy it still downloads ~150 MB
  # from Microsoft. With a healthy runtime present (the normal
  # Windows 11 case) nothing is downloaded. The failure below
  # says so instead of a generic components error.
  $process = Start-Process $webView2Installer -ArgumentList '/silent', '/install' -Wait -PassThru
  if ($process.ExitCode -notin @(0, 1638, 3010)) {
    throw ("Microsoft Edge WebView2 Runtime install failed: " +
      "$($process.ExitCode). The bootstrapper downloads the runtime " +
      'from Microsoft; check the internet connection and try again.')
  }
  if (-not (Test-WebView2Runtime)) {
    $after = Get-WebView2RuntimeInfo
    $detail = if ($after) {
      "version $($after.Version), exe '$($after.Exe)'"
    } else { 'not detected' }
    throw ("Microsoft Edge WebView2 Runtime is still not healthy " +
      "after install ($detail; need >= $script:WebView2MinVersion). " +
      'The bootstrapper downloads the runtime from Microsoft; ' +
      'check the internet connection and try again.')
  }
}
}  # Phase -ne 'Python'

if ($Phase -eq 'Prerequisites') {
  try { Stop-Transcript | Out-Null } catch {}
  return
}
New-Item -ItemType Directory -Force $Destination | Out-Null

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
    ((Test-Path (Join-Path $Destination 'python\Lib\encodings\__init__.py')) -or
     (Test-Path (Join-Path $Destination 'python\python312.zip'))) -and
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
