# LomaTunes delta updater (Windows x64, per-user install).
#
# Shipped inside the app folder. Compares the installed
# update-manifest.json (SHA-256 of every distribution file) with the
# manifest published in the newest GitHub Release and downloads only
# the delta package with the files that actually changed, instead of
# reinstalling everything. The Python payload is re-downloaded only
# when its pinned SHA-256 changed.
#
# Safety rules:
#   - Every downloaded package is SHA-256 verified before use, and
#     every installed file is hash-verified against the new manifest
#     after applying; a backup of replaced files allows rollback.
#   - Any mismatch (skipped versions whose files are not in the
#     delta, missing assets, failed verification) falls back to
#     downloading and running the full LomaTunes-Setup-<version>.exe.
#   - User data in %LOCALAPPDATA%\LomaTunes is preserved exactly as
#     in a full install: only disposable cache folders
#     (audio_cache, video_cache, cache) are cleared, never the
#     AsyncStorage database (playlists, settings, account and the
#     cover cache live there) and never downloads.
#
# Usage: powershell -ExecutionPolicy Bypass -File LomaTunes-Update.ps1
#        [-CheckOnly] [-NoFallback] [-AppDir <path>]
[CmdletBinding()]
param(
  [string]$AppDir = $PSScriptRoot,
  [string]$Repo = 'Davixdsh/LomaTunes-app',
  [switch]$CheckOnly,
  [switch]$NoFallback
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$DataDir = Join-Path $env:LOCALAPPDATA 'LomaTunes'
$TempDir = Join-Path $env:TEMP ("lomatunes-update-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $TempDir | Out-Null

function Get-Sha256([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Compare-Version([string]$A, [string]$B) {
  $pa = $A.Split('.') | ForEach-Object { [int]$_ }
  $pb = $B.Split('.') | ForEach-Object { [int]$_ }
  for ($i = 0; $i -lt [Math]::Max($pa.Count, $pb.Count); $i++) {
    $va = if ($i -lt $pa.Count) { $pa[$i] } else { 0 }
    $vb = if ($i -lt $pb.Count) { $pb[$i] } else { 0 }
    if ($va -ne $vb) { return ($va - $vb) }
  }
  return 0
}

# Close the app AND any orphan ffmpeg.exe it spawned (audio
# decoding / videoclip remux children survive a killed app and
# keep ffmpeg\ffmpeg.exe locked, so the delta copy failed or --
# worse -- left the old binary next to the new notice/license).
# Only ffmpeg processes running from THIS install's ffmpeg folder
# are touched; a user's own ffmpeg elsewhere is never killed.
# Returns $false when something is still running afterwards.
function Stop-AppAndOrphanFFmpeg([string]$AppDir) {
  # Only the exact instance from THIS install folder: another
  # LomaTunes copy (Testing, a second install, a dev build) is
  # never closed by this updater.
  $appExe = Join-Path $AppDir 'LomaTunes.exe'
  Get-Process LomaTunes -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $appExe } | ForEach-Object {
    [void]$_.CloseMainWindow()
    if (-not $_.WaitForExit(5000)) { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }
  }
  $ffmpegExe = Join-Path $AppDir 'ffmpeg\ffmpeg.exe'
  Get-Process ffmpeg -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $ffmpegExe } | ForEach-Object {
      Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
      [void]$_.WaitForExit(5000)
    }
  $stillApp = [bool](Get-Process LomaTunes -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $appExe })
  $stillFFmpeg = [bool](Get-Process ffmpeg -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $ffmpegExe })
  return (-not $stillApp -and -not $stillFFmpeg)
}

function Test-SafeRelativePath([string]$Rel) {
  if (-not $Rel -or [System.IO.Path]::IsPathRooted($Rel)) { return $false }
  foreach ($segment in ($Rel -split '[/\\]')) {
    if ($segment -eq '..' -or $segment -eq '.' -or $segment -eq '') {
      return $false
    }
  }
  return $true
}

# Prerequisite revalidation: a delta must not apply over a
# machine whose Windows App SDK / WebView2 runtime went missing
# or unhealthy since the full install. The delta cannot install
# prerequisites, so an unhealthy result falls back to the full
# setup, which can. Mirrors install-prerequisites.ps1.
function Test-PrerequisitesHealthy {
  $runtimeReady = $false
  try {
    $runtimeReady = [bool](
      Get-AppxPackage -Name 'Microsoft.WindowsAppRuntime.1.8' |
        Where-Object {
          $_.Architecture -eq 'X64' -and $_.Version -ge [version]'1.8.0.0'
        })
  } catch { $runtimeReady = $false }
  if (-not $runtimeReady) {
    Write-Host 'Windows App SDK Runtime 1.8 x64 not healthy.'
    return $false
  }
  $guid = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  foreach ($key in @(
      "HKCU:\Software\Microsoft\EdgeUpdate\Clients\$guid",
      "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$guid",
      "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\$guid")) {
    try {
      $props = Get-ItemProperty -Path $key -ErrorAction Stop
      $pv = $props.pv
      if (-not $pv -or $pv -eq '0.0.0.0') { continue }
      if ([version]$pv -lt [version]'120.0.0.0') { continue }
      $candidates = @()
      if ($props.location) {
        $candidates += (Join-Path $props.location "$pv\msedgewebview2.exe")
        $candidates += (Join-Path $props.location 'msedgewebview2.exe')
      }
      foreach ($base in @(
          "$env:ProgramFiles\Microsoft\EdgeWebView\Application",
          "${env:ProgramFiles(x86)}\Microsoft\EdgeWebView\Application",
          "$env:LOCALAPPDATA\Microsoft\EdgeWebView\Application")) {
        if ($base) {
          $candidates += (Join-Path $base "$pv\msedgewebview2.exe")
        }
      }
      if ($candidates | Where-Object { Test-Path -LiteralPath $_ }) {
        return $true
      }
    } catch {}
  }
  Write-Host 'Microsoft Edge WebView2 Runtime not healthy (need >= 120.0.0.0 with msedgewebview2.exe present).'
  return $false
}

function Invoke-FullSetupFallback([string]$Reason, $Release, [string]$Version) {
  Write-Host "Delta update not applicable: $Reason"
  if ($NoFallback) { throw $Reason }
  $setupName = "LomaTunes-Setup-$Version.exe"
  $asset = $Release.assets | Where-Object { $_.name -eq $setupName } | Select-Object -First 1
  if (-not $asset) { throw "Full setup asset $setupName not found in the release." }
  $setupPath = Join-Path $TempDir $setupName
  Write-Host "Downloading full setup $setupName..."
  Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $setupPath -UseBasicParsing
  # The hash sidecar is required, never optional: running an
  # unverified setup because the sidecar was missing turned a
  # publishing mistake into arbitrary code execution. (The
  # sidecar shares the release as its trust anchor; it proves
  # the download is the published bytes, not a pinned identity.)
  $hashAsset = $Release.assets | Where-Object { $_.name -eq "$setupName.sha256" } | Select-Object -First 1
  if (-not $hashAsset) { throw "Full setup hash asset $setupName.sha256 not found in the release; not running an unverified setup." }
  $expected = ((Invoke-WebRequest -Uri $hashAsset.browser_download_url -UseBasicParsing).Content -split '\s+')[0].ToLowerInvariant()
  if ($expected -notmatch '^[0-9a-f]{64}$') { throw 'Full setup SHA-256 sidecar is malformed; not running it.' }
  if ((Get-Sha256 $setupPath) -ne $expected) { throw 'Full setup SHA-256 mismatch; not running it.' }
  Write-Host 'Running full setup (user data and cover cache are preserved)...'
  $proc = Start-Process $setupPath -Wait -PassThru
  if ($proc.ExitCode -ne 0) { throw "Full setup exited with code $($proc.ExitCode)." }
}

try {
  $installedManifestPath = Join-Path $AppDir 'update-manifest.json'
  $installed = $null
  if (Test-Path $installedManifestPath) {
    $installed = Get-Content $installedManifestPath -Raw | ConvertFrom-Json
  }
  $installedVersion = if ($installed) { $installed.version } else { '0.0.0' }
  Write-Host "Installed LomaTunes version: $installedVersion"

  # Newest release (prereleases included) that carries a manifest.
  $releases = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases?per_page=20" `
    -Headers @{ 'User-Agent' = 'LomaTunes-Updater' }
  $release = $null; $manifestAsset = $null
  foreach ($candidate in $releases) {
    $asset = $candidate.assets | Where-Object { $_.name -match '^update-manifest-.+\.json$' } | Select-Object -First 1
    if ($asset) { $release = $candidate; $manifestAsset = $asset; break }
  }
  if (-not $release) { throw 'No published release with an update manifest was found.' }

  $manifestPath = Join-Path $TempDir 'update-manifest.json'
  Invoke-WebRequest -Uri $manifestAsset.browser_download_url -OutFile $manifestPath -UseBasicParsing
  $manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json
  Write-Host "Latest published version: $($manifest.version)"
  # Manifest paths are joined onto the app folder for writing
  # and deletion: a path escaping it (../) must never apply.
  foreach ($file in @($manifest.files)) {
    if (-not (Test-SafeRelativePath $file.path) -or
        $file.sha256 -notmatch '^[0-9a-f]{64}$') {
      Invoke-FullSetupFallback "manifest lists an unsafe file entry: $($file.path)" $release $manifest.version
      return
    }
  }
  if ($installed) {
    foreach ($file in @($installed.files)) {
      if (-not (Test-SafeRelativePath $file.path)) {
        Invoke-FullSetupFallback "installed manifest lists an unsafe path: $($file.path)" $release $manifest.version
        return
      }
    }
  }

  if ((Compare-Version $manifest.version $installedVersion) -le 0) {
    Write-Host 'Already up to date.'
    return
  }
  if ($CheckOnly) {
    Write-Host "Update available: $installedVersion -> $($manifest.version)"
    return
  }
  if (-not $manifest.delta) {
    Invoke-FullSetupFallback 'release has no delta package' $release $manifest.version
    return
  }

  # Which installed files actually differ from the new manifest?
  $needed = @()
  foreach ($file in $manifest.files) {
    $local = Join-Path $AppDir ($file.path -replace '/', '\')
    if (-not (Test-Path $local) -or (Get-Sha256 $local) -ne $file.sha256) {
      $needed += $file.path
    }
  }
  $removed = @()
  if ($installed) {
    $newPaths = @{}; $manifest.files | ForEach-Object { $newPaths[$_.path] = $true }
    $removed = @($installed.files | Where-Object { -not $newPaths.ContainsKey($_.path) } | ForEach-Object { $_.path })
  }
  Write-Host "Files to update: $($needed.Count) of $($manifest.files.Count); removed: $($removed.Count)"

  # Download and verify the delta package (changed files only).
  $deltaAsset = $release.assets | Where-Object { $_.name -eq $manifest.delta.file } | Select-Object -First 1
  if (-not $deltaAsset) {
    Invoke-FullSetupFallback 'delta asset missing from the release' $release $manifest.version
    return
  }
  $deltaZip = Join-Path $TempDir $manifest.delta.file
  Write-Host "Downloading $($manifest.delta.file) ($([Math]::Round($manifest.delta.size / 1MB, 1)) MB)..."
  Invoke-WebRequest -Uri $deltaAsset.browser_download_url -OutFile $deltaZip -UseBasicParsing
  if ((Get-Sha256 $deltaZip) -ne $manifest.delta.sha256) {
    Invoke-FullSetupFallback 'delta package SHA-256 mismatch' $release $manifest.version
    return
  }
  $deltaDir = Join-Path $TempDir 'delta'
  Expand-Archive -LiteralPath $deltaZip -DestinationPath $deltaDir -Force
  $deltaMeta = Get-Content (Join-Path $deltaDir 'delta.json') -Raw | ConvertFrom-Json

  # The delta is built against the previous release. If this install
  # skipped versions and needs a file the delta does not carry, the
  # full setup is the only correct path.
  $inDelta = @{}; $deltaMeta.files | ForEach-Object { $inDelta[$_] = $true }
  $missing = @($needed | Where-Object { -not $inDelta.ContainsKey($_) })
  if ($missing.Count -gt 0) {
    Invoke-FullSetupFallback "delta does not contain $($missing.Count) needed file(s) (skipped versions)" $release $manifest.version
    return
  }

  # Python payload: only when its pinned identity changed.
  $payloadMarker = Join-Path $AppDir 'python\.payload-sha256'
  $payloadCurrent = (Test-Path $payloadMarker) -and
    ((Get-Content $payloadMarker -Raw).Trim().ToLowerInvariant() -eq $manifest.pythonPayload.sha256) -and
    (Test-Path (Join-Path $AppDir 'python\python312.dll'))
  $payloadZip = $null
  if (-not $payloadCurrent) {
    $payloadZip = Join-Path $TempDir 'lomatunes-python-payload.zip'
    Write-Host "Downloading Python payload $($manifest.pythonPayload.version)..."
    Invoke-WebRequest -Uri $manifest.pythonPayload.url -OutFile $payloadZip -UseBasicParsing
    if ((Get-Sha256 $payloadZip) -ne $manifest.pythonPayload.sha256) {
      Invoke-FullSetupFallback 'Python payload SHA-256 mismatch' $release $manifest.version
      return
    }
  } else {
    Write-Host 'Python payload already current; not downloading it again.'
  }

  # Verify every delta file against the manifest BEFORE closing
  # the app or overwriting anything: the zip hash proves the
  # package, this proves each file inside it (ffmpeg.exe and its
  # notice/license included) is the one the manifest promises.
  $manifestHash = @{}
  $manifest.files | ForEach-Object { $manifestHash[$_.path] = $_.sha256 }
  foreach ($rel in $needed) {
    $src = Join-Path $deltaDir ($rel -replace '/', '\')
    if (-not (Test-Path $src) -or (Get-Sha256 $src) -ne $manifestHash[$rel]) {
      Invoke-FullSetupFallback "delta file $rel does not match the manifest hash" $release $manifest.version
      return
    }
  }

  # Revalidate prerequisites before touching anything: an
  # unhealthy runtime means the full setup (which repairs it),
  # never a delta over a broken base.
  if (-not (Test-PrerequisitesHealthy)) {
    Invoke-FullSetupFallback 'prerequisites not healthy' $release $manifest.version
    return
  }

  # Close the app and any orphan ffmpeg child before replacing
  # files; a locked ffmpeg.exe must fall back, never half-apply.
  if (-not (Stop-AppAndOrphanFFmpeg $AppDir)) {
    Invoke-FullSetupFallback 'app or its ffmpeg child is still running' $release $manifest.version
    return
  }

  # Backup everything we are about to replace/remove, then apply.
  # The Python tree is backed up too (renamed aside, not copied):
  # replacing it used to be outside the rollback, so a failure
  # after the swap left the new/broken Python and payload marker
  # behind with the old app files restored around it.
  $backupDir = Join-Path $TempDir 'backup'
  New-Item -ItemType Directory -Force $backupDir | Out-Null
  $touched = @($needed) + @($removed)
  foreach ($rel in $touched) {
    $local = Join-Path $AppDir ($rel -replace '/', '\')
    if (Test-Path $local) {
      $backup = Join-Path $backupDir ($rel -replace '/', '\')
      New-Item -ItemType Directory -Force (Split-Path $backup -Parent) | Out-Null
      Copy-Item $local $backup -Force
    }
  }
  $pythonDir = Join-Path $AppDir 'python'
  $pythonBackup = Join-Path $backupDir 'python-tree'
  $markerBackup = $null
  if (Test-Path $payloadMarker) { $markerBackup = Get-Content $payloadMarker -Raw }
  $rootDlls = @('python312.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll')
  foreach ($dll in $rootDlls) {
    $localDll = Join-Path $AppDir $dll
    if (Test-Path $localDll) { Copy-Item $localDll (Join-Path $backupDir $dll) -Force }
  }
  try {
    foreach ($rel in $needed) {
      $src = Join-Path $deltaDir ($rel -replace '/', '\')
      $dest = Join-Path $AppDir ($rel -replace '/', '\')
      New-Item -ItemType Directory -Force (Split-Path $dest -Parent) | Out-Null
      Copy-Item $src $dest -Force
    }
    foreach ($rel in $removed) {
      Remove-Item (Join-Path $AppDir ($rel -replace '/', '\')) -Force -ErrorAction SilentlyContinue
    }
    if ($payloadZip) {
      if (Test-Path $pythonDir) { Move-Item $pythonDir $pythonBackup }
      Expand-Archive -LiteralPath $payloadZip -DestinationPath $AppDir -Force
      foreach ($needed in @('python312.dll', 'vcruntime140.dll',
          'vcruntime140_1.dll', 'msvcp140.dll')) {
        if (-not (Test-Path (Join-Path $pythonDir $needed))) {
          throw "Downloaded Python components are incomplete: $needed"
        }
      }
      # Stdlib is python312.zip in the pinned payload.
      if (-not (Test-Path (Join-Path $pythonDir 'python312.zip')) -and
          -not (Test-Path (Join-Path $pythonDir 'Lib\encodings\__init__.py'))) {
        throw 'Downloaded Python components are incomplete: stdlib'
      }
      # Standard library only, exactly like the installer: the
      # immutable payload still carries the legacy third-party
      # packages and they must not come back through a delta.
      $site = Join-Path $pythonDir 'Lib\site-packages'
      foreach ($name in @('yt_dlp', 'ytmusicapi', 'pykakasi', 'pypinyin',
          'hangul_romanize', 'jaconv', 'unidecode')) {
        $legacy = Join-Path $site $name
        if (Test-Path $legacy) { Remove-Item $legacy -Recurse -Force }
      }
      foreach ($dll in $rootDlls) {
        # Guarded copy: a payload without one of these beside
        # python312.dll must not fail on the copy itself; the
        # manifest verification below is what fails (and rolls
        # back) if a root DLL is actually missing/wrong.
        $dllSource = Join-Path $pythonDir $dll
        if (Test-Path $dllSource) {
          Copy-Item $dllSource (Join-Path $AppDir $dll) -Force
        }
      }
    }
    # Verify the whole distribution against the new manifest.
    foreach ($file in $manifest.files) {
      $local = Join-Path $AppDir ($file.path -replace '/', '\')
      if (-not (Test-Path $local) -or (Get-Sha256 $local) -ne $file.sha256) {
        throw "Verification failed for $($file.path)"
      }
    }
    # Only now is the Python payload current: writing the marker
    # before verification let a failed apply claim the new
    # payload was installed.
    if ($payloadZip) {
      Set-Content -LiteralPath $payloadMarker -Value $manifest.pythonPayload.sha256 -NoNewline
    }
  } catch {
    Write-Host "Applying the delta failed ($($_.Exception.Message)); rolling back."
    foreach ($rel in $touched) {
      $backup = Join-Path $backupDir ($rel -replace '/', '\')
      $dest = Join-Path $AppDir ($rel -replace '/', '\')
      if (Test-Path $backup) {
        New-Item -ItemType Directory -Force (Split-Path $dest -Parent) | Out-Null
        Copy-Item $backup $dest -Force
      } elseif (Test-Path $dest) {
        Remove-Item $dest -Force -ErrorAction SilentlyContinue
      }
    }
    if ($payloadZip) {
      # Roll the Python payload back with everything else: tree,
      # marker and the DLLs beside the exe.
      if (Test-Path $pythonDir) { Remove-Item $pythonDir -Recurse -Force -ErrorAction SilentlyContinue }
      if (Test-Path $pythonBackup) { Move-Item $pythonBackup $pythonDir }
      if ($null -ne $markerBackup) {
        New-Item -ItemType Directory -Force (Split-Path $payloadMarker -Parent) | Out-Null
        Set-Content -LiteralPath $payloadMarker -Value $markerBackup -NoNewline
      } elseif (Test-Path $payloadMarker) {
        Remove-Item $payloadMarker -Force -ErrorAction SilentlyContinue
      }
      foreach ($dll in $rootDlls) {
        $backupDll = Join-Path $backupDir $dll
        $localDll = Join-Path $AppDir $dll
        if (Test-Path $backupDll) { Copy-Item $backupDll $localDll -Force }
        elseif (Test-Path $localDll) { Remove-Item $localDll -Force -ErrorAction SilentlyContinue }
      }
    }
    # Prove the rollback actually restored a runnable Python
    # tree before claiming it; a half-restored tree is reported
    # as such and the full setup repairs it either way.
    if ($payloadZip -and $pythonBackup -and
        (Test-Path $pythonBackup) -and
        -not (Test-Path (Join-Path $pythonDir 'python312.dll'))) {
      Write-Host 'WARNING: Python rollback did not restore python312.dll; full setup will repair it.'
    }
    Invoke-FullSetupFallback 'delta apply/verify failed and was rolled back' $release $manifest.version
    return
  }

  # Record the new version and clear only disposable caches, exactly
  # like the full installer. AsyncStorage (playlists, settings,
  # account, cover cache) and downloads are preserved.
  Copy-Item $manifestPath $installedManifestPath -Force
  # Regenerate distribution-manifest.json from the new update
  # manifest so the uninstaller/reconciliation bookkeeping
  # describes the tree the delta just produced, not the old one.
  $distributionManifest = @{
    format = 1
    app = 'LomaTunes'
    platform = 'windows-x64'
    files = @($manifest.files)
    totalBytes = $manifest.totalBytes
  }
  $distributionManifest | ConvertTo-Json -Depth 5 |
    Set-Content -LiteralPath (Join-Path $AppDir 'distribution-manifest.json') -Encoding utf8
  New-Item -ItemType Directory -Force $DataDir | Out-Null
  Set-Content -LiteralPath (Join-Path $DataDir 'installed-version.txt') -Value $manifest.version -NoNewline
  foreach ($cache in @('audio_cache', 'video_cache', 'cache')) {
    $cacheDir = Join-Path $DataDir $cache
    if (Test-Path $cacheDir) { Remove-Item $cacheDir -Recurse -Force }
  }
  $pycache = Join-Path $AppDir 'python-app\ytdlp\__pycache__'
  if (Test-Path $pycache) { Remove-Item $pycache -Recurse -Force }

  Write-Host "Updated LomaTunes $installedVersion -> $($manifest.version) downloading only $($needed.Count) changed file(s)."
} finally {
  Remove-Item $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
