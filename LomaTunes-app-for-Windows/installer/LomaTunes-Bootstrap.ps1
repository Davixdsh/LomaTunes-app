# LomaTunes Testing bootstrapper download stage (Windows x64).
#
# The single, version-independent installer (LomaTunes.nsi built
# with /DBOOTSTRAPPER) carries NO app files. This script is the
# only download stage: it fetches the native payload manifest
# published on the nativeupdate-testing branch (anonymous HTTPS,
# public repo, no credentials -- the same manifest
# LomaTunes-NativeUpdate.ps1 consumes for in-app updates), then
# builds a complete staging tree next to the install folder:
#
#   - a file whose installed copy already matches the manifest
#     SHA-256 is copied from the current install (reinstalling
#     with the bootstrapper is a delta update, not a re-download
#     of the whole app);
#   - every other file is downloaded from the branch's files/
#     tree and verified by size + SHA-256 before it is accepted.
#
# Nothing in the install folder is touched here, and the app is
# still running: the NSIS installer only closes the app and swaps
# staging into place (with its backup/rollback) after this script
# succeeds. Any failure -- no network on a first install, a hash
# mismatch, an incomplete payload -- removes the staging tree and
# exits nonzero with the previous installation (if any) and the
# user's data completely untouched, so running the installer
# again is always safe.
#
# Manifest contract consumed (unknown fields are ignored, so the
# payload can grow without a new bootstrapper):
#   format: 1 or 2, variant: "testing",
#   versionDisplay: delivery version, e.g. "0.4.82Testing",
#   sourceCommit / nativeFingerprint: recorded in the result,
#   files[]: { path, size, sha256 } for the whole app folder
#     except the CPython tree (python/),
#   removed[] (optional): { path, sha256 } dropped from the
#     distribution; staging is built fresh, so they never arrive,
#   python (optional): { url, sha256, version } CPython payload
#     pin; when present it overrides the pin baked into the
#     bootstrapper, so a Python bump needs no new installer,
#   requires (optional): { windowsAppSdk, webview2 } minimum
#     runtime versions; unmet means this bootstrapper is too old
#     and the install stops honestly before downloading the app.
#
# -ManifestUrl / -FilesBaseUrl accept a local path as well as an
# https URL; that exists for the installer tests and for mirrors.
# The shipped installer always uses the GitHub defaults.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$StagingDir,
  [Parameter(Mandatory = $true)][string]$InstallDir,
  [string]$Repo = 'Davixdsh/LomaTunes-app',
  [string]$Branch = 'nativeupdate-testing',
  [string]$ManifestUrl = '',
  [string]$FilesBaseUrl = '',
  [string]$ResultFile = '',
  [string]$ExeName = 'LomaTunesTesting.exe',
  [switch]$AllowDowngrade
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
if (-not $ManifestUrl) {
  $ManifestUrl = "https://raw.githubusercontent.com/$Repo/$Branch/native-manifest.json"
}
if (-not $FilesBaseUrl) {
  $FilesBaseUrl = "https://raw.githubusercontent.com/$Repo/$Branch/files"
}

function Get-Sha256([string]$Path) {
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
      return ([System.BitConverter]::ToString(
        $sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
  } finally { $stream.Dispose() }
}

# Same safe-relative-path rule as the native updater and the
# distribution helper, plus the characters Windows would reinterpret
# (':' is an alternate-data-stream separator, trailing dots/spaces
# are stripped): a manifest path must name exactly the file it
# claims to name, inside the staging tree.
function Test-SafeRelativePath([string]$Rel) {
  if (-not $Rel -or [System.IO.Path]::IsPathRooted($Rel)) { return $false }
  foreach ($segment in ($Rel -split '[/\\]')) {
    if ($segment -eq '..' -or $segment -eq '.' -or $segment -eq '') {
      return $false
    }
    if ($segment -match '[\x00-\x1f<>:"|?*]') { return $false }
    if ($segment -match '[. ]$') { return $false }
  }
  return $true
}

function Save-RemoteFile([string]$Source, [string]$Destination) {
  # Local path (tests/mirror) or https download; the caller
  # hash-verifies the result either way.
  if ($Source -match '^https?://') {
    $client = New-Object System.Net.WebClient
    try {
      $client.Headers.Add('User-Agent', 'LomaTunes-Bootstrap')
      $client.DownloadFile($Source, $Destination)
    } finally { $client.Dispose() }
  } else {
    Copy-Item -LiteralPath $Source -Destination $Destination -Force
  }
}

function Save-WithRetry([string]$Source, [string]$Destination) {
  # A transient network failure on one file of fifty must not
  # abort the whole first install; three attempts, then the
  # honest error (nothing installed, retry the installer).
  $lastError = $null
  foreach ($attempt in 1..3) {
    try {
      Save-RemoteFile $Source $Destination
      return
    } catch {
      $lastError = $_
      if (Test-Path -LiteralPath $Destination) {
        Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
      }
      if ($attempt -lt 3) { Start-Sleep -Seconds $attempt }
    }
  }
  throw "Download failed: $Source ($($lastError.Exception.Message))"
}

function ConvertTo-VersionParts([string]$VersionDisplay) {
  if ($VersionDisplay -notmatch '^(\d+(?:\.\d+)+)Testing$') { return $null }
  return @($Matches[1] -split '\.' | ForEach-Object { [int]$_ })
}

function Compare-VersionParts($Left, $Right) {
  $count = [Math]::Max($Left.Count, $Right.Count)
  for ($i = 0; $i -lt $count; $i++) {
    $l = if ($i -lt $Left.Count) { $Left[$i] } else { 0 }
    $r = if ($i -lt $Right.Count) { $Right[$i] } else { 0 }
    if ($l -ne $r) { return ($l - $r) }
  }
  return 0
}

# Staging must be its own tree: never the install folder, never
# inside it (the swap renames both), never a drive root. The NSIS
# installer passes "$INSTDIR.lomatunes-staging"; this guard keeps
# a standalone run from deleting the wrong folder below.
$stagingFull = [System.IO.Path]::GetFullPath($StagingDir).TrimEnd('\')
$installFull = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
if ($stagingFull.Length -le 3 -or
    $stagingFull -eq $installFull -or
    $stagingFull.StartsWith($installFull + '\') -or
    $installFull.StartsWith($stagingFull + '\')) {
  throw "Refusing unsafe staging folder: $StagingDir"
}

$tempDir = Join-Path $env:TEMP ("lomatunes-bootstrap-" +
  [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $tempDir | Out-Null
try {
  # --- Manifest first: no network / bad payload stops here,
  # before staging exists and before anything is closed.
  $manifestPath = Join-Path $tempDir 'native-manifest.json'
  Save-WithRetry $ManifestUrl $manifestPath
  $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
  if ($manifest.format -notin @(1, 2) -or $manifest.variant -ne 'testing') {
    throw ('The published payload is not a Testing payload this ' +
      'installer understands; download the current installer and ' +
      'try again.')
  }
  $versionParts = ConvertTo-VersionParts ([string]$manifest.versionDisplay)
  if (-not $versionParts) {
    throw "Payload version is not a Testing version: $($manifest.versionDisplay)"
  }
  $files = @($manifest.files)
  if ($files.Count -eq 0 -or $files.Count -gt 2000) {
    throw "Payload file list is implausible: $($files.Count) files."
  }
  $seen = @{}
  $totalBytes = [int64]0
  foreach ($file in $files) {
    if (-not (Test-SafeRelativePath ([string]$file.path))) {
      throw "Unsafe path in payload manifest: $($file.path)"
    }
    $key = ([string]$file.path).ToLowerInvariant()
    if ($seen.ContainsKey($key)) {
      throw "Duplicate path in payload manifest: $($file.path)"
    }
    $seen[$key] = $file
    if ([string]$file.sha256 -notmatch '^[0-9a-fA-F]{64}$') {
      throw "Bad SHA-256 in payload manifest: $($file.path)"
    }
    if ([int64]$file.size -lt 0 -or [int64]$file.size -gt 268435456) {
      throw "Implausible size in payload manifest: $($file.path)"
    }
    $totalBytes += [int64]$file.size
    # The login credential must never ride the public payload,
    # and the installed copy must never be overwritten by one.
    if ($key -eq 'python-app/ytdlp/oauth-client.json') {
      throw 'Payload must not carry oauth-client.json.'
    }
  }
  if ($totalBytes -gt 1073741824) {
    throw "Payload is implausibly large: $totalBytes bytes."
  }
  foreach ($removed in @($manifest.removed)) {
    # removed[] entries are { path, sha256 } objects (the hash
    # proves ownership for the in-app updater's delete); staging
    # is built fresh here, so a removed file simply never arrives
    # and only the path shape needs validating.
    $removedPath = if ($removed -is [string]) { $removed }
      elseif ($removed) { [string]$removed.path } else { '' }
    if ($removedPath -and -not (Test-SafeRelativePath $removedPath)) {
      throw "Unsafe removed path in payload manifest: $removedPath"
    }
  }
  # A payload missing any of these would install an app that
  # cannot start, play clips or show its icon; refuse it whole.
  foreach ($required in @($ExeName, 'Bundle/index.windows.bundle',
      'native-fingerprint.json', 'LomaTunes.ico',
      'ffmpeg/ffmpeg.exe', 'ffmpeg/LICENSE.txt',
      'ffmpeg/FFMPEG-NOTICE.txt', 'ffmpeg/ffmpeg.exe.sha256',
      'python-app/ytdlp/main.py', 'python-app/ytdlp/innertube.py',
      'python-app/ytdlp/windows_video.py')) {
    if (-not $seen.ContainsKey($required.ToLowerInvariant())) {
      throw "Payload is incomplete: missing $required"
    }
  }

  # Optional runtime floor declared by the payload (study section
  # 5): if a future app needs a newer Windows App SDK / WebView2
  # than this bootstrapper installs, say so instead of swapping
  # in an app that cannot start.
  if ($manifest.requires) {
    if ($manifest.requires.windowsAppSdk) {
      $need = [version]([string]$manifest.requires.windowsAppSdk)
      $have = $null
      try {
        $have = Get-AppxPackage -Name 'Microsoft.WindowsAppRuntime.*' |
          Where-Object { $_.Architecture -eq 'X64' } |
          ForEach-Object { $_.Version } |
          Sort-Object -Descending | Select-Object -First 1
      } catch { $have = $null }
      if (-not $have -or [version]$have -lt $need) {
        throw ("This version needs Windows App SDK $need or later " +
          "(found: $have). Download the current installer.")
      }
    }
    if ($manifest.requires.webview2) {
      $need = [version]([string]$manifest.requires.webview2)
      $have = $null
      $guid = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
      foreach ($key in @(
          "HKCU:\Software\Microsoft\EdgeUpdate\Clients\$guid",
          "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$guid",
          "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\$guid")) {
        try {
          $pv = (Get-ItemProperty -Path $key -ErrorAction Stop).pv
          if ($pv -and $pv -ne '0.0.0.0' -and
              (-not $have -or [version]$pv -gt $have)) {
            $have = [version]$pv
          }
        } catch {}
      }
      if (-not $have -or $have -lt $need) {
        throw ("This version needs WebView2 Runtime $need or later " +
          "(found: $have). Download the current installer.")
      }
    }
  }

  # Optional CPython pin from the payload; validated here, handed
  # to the installer through the result file. Absent = the pin
  # baked into the bootstrapper is used (today's payload).
  $pythonUrl = ''
  $pythonSha256 = ''
  # The published manifest carries the pin in components[]
  # (name=python); manifest.python never existed in it, so the
  # payload pin was silently ignored for the baked one.
  $pythonPin = $manifest.python
  if (-not $pythonPin -and $manifest.components) {
    $pythonPin = @($manifest.components |
      Where-Object { [string]$_.name -eq 'python' })[0]
  }
  if ($pythonPin) {
    $pythonUrl = [string]$pythonPin.url
    $pythonSha256 = ([string]$pythonPin.sha256).ToLowerInvariant()
    if ($pythonUrl -notmatch '^https://' -or
        $pythonSha256 -notmatch '^[0-9a-f]{64}$') {
      throw 'Payload CPython component is malformed.'
    }
  }

  # Reinstalling must never silently downgrade: the branch is the
  # current version, so an older manifest means publishing is
  # broken, not that the user asked for an old app. Repairing the
  # same version (equal) always proceeds.
  $installedFingerprint = Join-Path $installFull 'native-fingerprint.json'
  if (-not $AllowDowngrade -and (Test-Path -LiteralPath $installedFingerprint)) {
    try {
      $installed = Get-Content -LiteralPath $installedFingerprint -Raw |
        ConvertFrom-Json
      $installedParts = ConvertTo-VersionParts ([string]$installed.versionDisplay)
      if ($installedParts -and
          (Compare-VersionParts $versionParts $installedParts) -lt 0) {
        throw ("Published version $($manifest.versionDisplay) is older " +
          "than the installed $($installed.versionDisplay); refusing " +
          'to downgrade. Try again later.')
      }
    } catch {
      if ($_.Exception.Message -match 'refusing to downgrade') { throw }
      # Unreadable installed identity = repair install; proceed.
    }
  }

  # --- Build staging: reuse by hash, download the difference.
  if (Test-Path -LiteralPath $stagingFull) {
    Remove-Item -LiteralPath $stagingFull -Recurse -Force
  }
  New-Item -ItemType Directory -Force $stagingFull | Out-Null
  $downloaded = 0
  $reused = 0
  $downloadedBytes = [int64]0
  $reusedBytes = [int64]0
  # A crashed earlier install can leave the previous app in the
  # installer's backup sibling ("$INSTDIR.lomatunes-backup", the
  # NSIS swap naming) with no install folder: reuse from there
  # too, by the same hash rule, instead of re-downloading all.
  $backupFull = "$installFull.lomatunes-backup"
  foreach ($file in $files) {
    # The payload's own distribution-manifest.json describes the
    # CI distribution tree, including files the payload excludes
    # (oauth-client.json, sourcemaps): staging it would make the
    # installer's staged verify demand files that must not ship.
    # It is synthesized from this manifest below instead.
    if (([string]$file.path).ToLowerInvariant() -eq
        'distribution-manifest.json') { continue }
    $rel = ([string]$file.path) -replace '/', '\'
    $dest = Join-Path $stagingFull $rel
    New-Item -ItemType Directory -Force (Split-Path $dest -Parent) | Out-Null
    $expectedHash = ([string]$file.sha256).ToLowerInvariant()
    $reuseSource = $null
    foreach ($candidate in @((Join-Path $installFull $rel),
        (Join-Path $backupFull $rel))) {
      if ((Test-Path -LiteralPath $candidate) -and
          (Get-Item -LiteralPath $candidate).Length -eq [int64]$file.size -and
          (Get-Sha256 $candidate) -eq $expectedHash) {
        $reuseSource = $candidate
        break
      }
    }
    if ($reuseSource) {
      Copy-Item -LiteralPath $reuseSource -Destination $dest -Force
      $reused++
      $reusedBytes += [int64]$file.size
      continue
    }
    $escaped = (([string]$file.path -split '/') |
      ForEach-Object { [Uri]::EscapeDataString($_) }) -join '/'
    $source = if ($FilesBaseUrl -match '^https?://') {
      "$($FilesBaseUrl.TrimEnd('/'))/$escaped"
    } else {
      Join-Path $FilesBaseUrl $rel
    }
    $part = "$dest.part"
    Save-WithRetry $source $part
    if ((Get-Item -LiteralPath $part).Length -ne [int64]$file.size -or
        (Get-Sha256 $part) -ne $expectedHash) {
      Remove-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue
      throw "Integrity check failed: $($file.path)"
    }
    Move-Item -LiteralPath $part -Destination $dest -Force
    $downloaded++
    $downloadedBytes += [int64]$file.size
    Write-Host ("downloaded $($file.path) " +
      "($([Math]::Round([int64]$file.size / 1MB, 2)) MB)")
  }

  # The installed login credential is user state, not payload:
  # carry it over exactly like the CPython tree, or a bootstrapper
  # reinstall would silently log the user out.
  $oauthInstalled = Join-Path $installFull 'python-app\ytdlp\oauth-client.json'
  if (-not (Test-Path -LiteralPath $oauthInstalled)) {
    $oauthInstalled = Join-Path $backupFull 'python-app\ytdlp\oauth-client.json'
  }
  $oauthStaged = Join-Path $stagingFull 'python-app\ytdlp\oauth-client.json'
  if ((Test-Path -LiteralPath $oauthInstalled) -and
      -not (Test-Path -LiteralPath $oauthStaged)) {
    New-Item -ItemType Directory -Force (Split-Path $oauthStaged -Parent) |
      Out-Null
    Copy-Item -LiteralPath $oauthInstalled -Destination $oauthStaged -Force
    Write-Host 'kept installed oauth-client.json (never downloaded)'
  }

  # The installer's staged verify, user-file preserve and
  # uninstaller all key off distribution-manifest.json, and it
  # must list exactly the files this payload staged (never
  # itself, never the excluded credential/sourcemaps): always
  # synthesize it from the native manifest, whether or not the
  # payload carried its own copy.
  $distribution = @{
    format = 1
    files = @($files | Where-Object {
      ([string]$_.path).ToLowerInvariant() -ne 'distribution-manifest.json'
    } | ForEach-Object {
      @{ path = [string]$_.path; size = [int64]$_.size
         sha256 = ([string]$_.sha256).ToLowerInvariant() }
    })
  }
  # UTF-8 without BOM: PS 5.1 -Encoding utf8 writes a BOM that
  # strict JSON parsers (the app's JS) reject.
  [System.IO.File]::WriteAllText(
    (Join-Path $stagingFull 'distribution-manifest.json'),
    ($distribution | ConvertTo-Json -Depth 4),
    (New-Object System.Text.UTF8Encoding($false)))

  # FFmpeg license/notice/sidecar proof on the staged bytes, the
  # same checks the embedded installer ran on its carried payload
  # (hash alone would not catch a payload whose notice/license
  # were swapped for unrelated text with matching manifest hashes
  # regenerated over them).
  $ffmpegExe = Join-Path $stagingFull 'ffmpeg\ffmpeg.exe'
  $sidecar = (Get-Content -LiteralPath (Join-Path $stagingFull `
    'ffmpeg\ffmpeg.exe.sha256') -Raw).Trim().ToLowerInvariant()
  if ((Get-Sha256 $ffmpegExe) -ne $sidecar) {
    throw 'FFmpeg payload hash does not match its sidecar.'
  }
  $notice = Get-Content -LiteralPath (Join-Path $stagingFull `
    'ffmpeg\FFMPEG-NOTICE.txt') -Raw
  if (-not $notice.Contains('FFmpeg') -or
      -not $notice.Contains('LomaAudioEngine')) {
    throw 'FFmpeg notice is incomplete.'
  }
  $license = Get-Content -LiteralPath (Join-Path $stagingFull `
    'ffmpeg\LICENSE.txt') -Raw
  if ($license -notmatch 'GNU LESSER GENERAL PUBLIC LICENSE') {
    throw 'FFmpeg license is incomplete.'
  }

  # Final whole-tree verification: reused copies included, so a
  # copy that corrupted on the way into staging cannot swap in.
  foreach ($file in $files) {
    if (([string]$file.path).ToLowerInvariant() -eq
        'distribution-manifest.json') { continue }
    $dest = Join-Path $stagingFull (([string]$file.path) -replace '/', '\')
    if (-not (Test-Path -LiteralPath $dest) -or
        (Get-Item -LiteralPath $dest).Length -ne [int64]$file.size -or
        (Get-Sha256 $dest) -ne ([string]$file.sha256).ToLowerInvariant()) {
      throw "Staged file failed verification: $($file.path)"
    }
  }

  if ($ResultFile) {
    @(
      "versionDisplay=$($manifest.versionDisplay)"
      "sourceCommit=$($manifest.sourceCommit)"
      "nativeFingerprint=$($manifest.nativeFingerprint)"
      "pythonUrl=$pythonUrl"
      "pythonSha256=$pythonSha256"
      "filesTotal=$($files.Count)"
      "filesDownloaded=$downloaded"
      "filesReused=$reused"
      "bytesDownloaded=$downloadedBytes"
      "bytesReused=$reusedBytes"
    ) | Set-Content -LiteralPath $ResultFile -Encoding Ascii
  }
  # Davi 2026-12-29: the detail list only named downloaded
  # files, concatenated, so every reinstall looked like a full
  # download. The summary names both sides with sizes: first
  # install downloads everything; with an install present, only
  # files whose on-disk hash differs from the LATEST manifest
  # download (skipped versions included -- the comparison is
  # installed-vs-latest, never previous-vs-latest).
  Write-Host ("Bootstrap: LomaTunes Testing $($manifest.versionDisplay) " +
    "staged: $downloaded file(s) downloaded " +
    "($([Math]::Round($downloadedBytes / 1MB, 2)) MB), " +
    "$reused reused from the current install " +
    "($([Math]::Round($reusedBytes / 1MB, 2)) MB).")
  Write-Host ("Arquivos: $downloaded baixado(s) " +
    "($([Math]::Round($downloadedBytes / 1MB, 2)) MB), " +
    "$reused reaproveitado(s) da instalacao atual " +
    "($([Math]::Round($reusedBytes / 1MB, 2)) MB).")
} catch {
  # Nothing half-staged survives a failure, and the install
  # folder was never touched: retrying the installer starts clean.
  if (Test-Path -LiteralPath $stagingFull) {
    Remove-Item -LiteralPath $stagingFull -Recurse -Force `
      -ErrorAction SilentlyContinue
  }
  throw
} finally {
  Remove-Item -LiteralPath $tempDir -Recurse -Force `
    -ErrorAction SilentlyContinue
}
