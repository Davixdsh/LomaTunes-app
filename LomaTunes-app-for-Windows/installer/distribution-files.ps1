# Distribution file bookkeeping for the NSIS installer/uninstaller.
#
# The distribution carries distribution-manifest.json (SHA-256 of
# every shipped file, written by scripts/distribution-manifest.mjs
# after the last packaging mutation). This helper is the only
# place that decides which files in an install folder belong to
# the app:
#
#   -Mode Verify    -Root <dir>
#     Every manifest-listed file exists with the recorded size
#     and SHA-256. Used on the staged copy before the swap and
#     on the installed copy after it (post-copy hash verify).
#   -Mode Preserve  -Root <oldInstall> -Staging <stagingDir>
#     Copy user files from the previous install into staging:
#     files the previous manifest does NOT list (so obsolete app
#     files from the old version are reconciled away by the
#     swap, never resurrected) and that staging does not already
#     carry. App-owned trees (python, Bundle, ffmpeg, python-app)
#     and installer bookkeeping are never preserved this way;
#     the online Python tree is carried over separately.
#   -Mode Uninstall -Root <installDir>
#     Delete only manifest-listed files plus the app-owned trees
#     and bookkeeping files. Anything else in the folder is the
#     user's and stays. Without a manifest (installs predating
#     it) only the known app files/trees are removed; unknown
#     DLLs stay rather than guessing they are ours.
#
# Exit code 0 = done/verified, 1 = problem (details on stdout).
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('Verify', 'Preserve', 'Uninstall')][string]$Mode,
  [Parameter(Mandatory = $true)][string]$Root,
  [string]$Staging = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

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

function Read-Manifest([string]$Dir) {
  $path = Join-Path $Dir 'distribution-manifest.json'
  if (-not (Test-Path -LiteralPath $path)) {
    # Older main installs carry update-manifest.json with the
    # same files[] shape; it identifies app files just as well.
    $path = Join-Path $Dir 'update-manifest.json'
    if (-not (Test-Path -LiteralPath $path)) { return $null }
  }
  $manifest = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
  if (-not $manifest.files) { return $null }
  return $manifest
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

# Trees the app owns outright: their whole content is replaced by
# every install and removed by uninstall, manifest or not.
$script:OwnedTrees = @('Bundle', 'ffmpeg', 'python', 'python-app')
# Bookkeeping files the installer/updater own, plus the root
# DLLs placed beside the exe (embedded-Python loader DLL and
# the app-local VC++/WindowsAppRuntime runtime). With a
# manifest these are deleted by listing anyway; without one
# (pre-manifest installs, online payload copies) they must
# still not survive uninstall as orphaned app binaries.
$script:OwnedFiles = @(
  'distribution-manifest.json', 'update-manifest.json',
  'native-fingerprint.json', 'uninstall.exe',
  'LomaTunes.exe', 'LomaTunesTesting.exe', 'LomaTunes.ico',
  'LomaTunes-Update.ps1', 'THIRD-PARTY-NOTICES.txt',
  'python312.dll', 'vcruntime140.dll', 'vcruntime140_1.dll',
  'msvcp140.dll', 'Microsoft.WindowsAppRuntime.Bootstrap.dll',
  # Installer swap sentinels (see LomaTunes.nsi): bookkeeping,
  # never preserved as user files or left by uninstall.
  '.lomatunes-new-install', '.lomatunes-backup'
)

function Test-OwnedPath([string]$Rel) {
  $normalized = $Rel -replace '\\', '/'
  $first = ($normalized -split '/')[0]
  if ($script:OwnedTrees -contains $first) { return $true }
  if ($normalized -notmatch '/' -and
      $script:OwnedFiles -contains $normalized) { return $true }
  if ($normalized -match '(^|/)__pycache__(/|$)') { return $true }
  return $false
}

function Get-RelativeFiles([string]$Dir) {
  $base = [System.IO.Path]::GetFullPath($Dir).TrimEnd('\')
  $result = @()
  if (-not (Test-Path -LiteralPath $base)) { return $result }
  foreach ($file in (Get-ChildItem -LiteralPath $base -Recurse -File -Force)) {
    $result += $file.FullName.Substring($base.Length).TrimStart('\') `
      -replace '\\', '/'
  }
  return $result
}

if ($Mode -eq 'Verify') {
  $manifest = Read-Manifest $Root
  if (-not $manifest) {
    Write-Host "distribution-manifest.json missing in $Root"
    exit 1
  }
  $problems = @()
  foreach ($file in $manifest.files) {
    if (-not (Test-SafeRelativePath $file.path)) {
      $problems += "unsafe path in manifest: $($file.path)"
      continue
    }
    $full = Join-Path $Root ($file.path -replace '/', '\')
    if (-not (Test-Path -LiteralPath $full)) {
      $problems += "missing: $($file.path)"
      continue
    }
    if ((Get-Item -LiteralPath $full).Length -ne $file.size) {
      $problems += "size mismatch: $($file.path)"
      continue
    }
    if ($file.sha256 -and (Get-Sha256 $full) -ne $file.sha256.ToLowerInvariant()) {
      $problems += "SHA-256 mismatch: $($file.path)"
    }
  }
  if ($problems.Count -gt 0) {
    $problems | ForEach-Object { Write-Host "verify: $_" }
    exit 1
  }
  Write-Host "verify: $($manifest.files.Count) files OK in $Root"
  exit 0
}

if ($Mode -eq 'Preserve') {
  if (-not $Staging) { Write-Host 'Preserve needs -Staging'; exit 1 }
  $oldManifest = Read-Manifest $Root
  $oldAppFiles = @{}
  if ($oldManifest) {
    foreach ($file in $oldManifest.files) { $oldAppFiles[$file.path] = $true }
  }
  $preserved = 0
  foreach ($rel in (Get-RelativeFiles $Root)) {
    if ($oldAppFiles.ContainsKey($rel)) { continue }  # obsolete or replaced
    if (Test-OwnedPath $rel) { continue }
    if (-not $oldManifest -and $rel -notmatch '/' -and
        $rel -match '\.(dll|exe)$') {
      # No manifest to prove ownership: a root DLL/exe from a
      # pre-manifest install is treated as an obsolete app file,
      # not resurrected over the new distribution.
      continue
    }
    $dest = Join-Path $Staging ($rel -replace '/', '\')
    if (Test-Path -LiteralPath $dest) { continue }
    New-Item -ItemType Directory -Force (Split-Path $dest -Parent) | Out-Null
    Copy-Item -LiteralPath (Join-Path $Root ($rel -replace '/', '\')) `
      -Destination $dest -Force
    $preserved++
    Write-Host "preserve: kept user file $rel"
  }
  Write-Host "preserve: $preserved user file(s) carried over"
  exit 0
}

if ($Mode -eq 'Uninstall') {
  $manifest = Read-Manifest $Root
  $removed = 0
  if ($manifest) {
    foreach ($file in $manifest.files) {
      if (-not (Test-SafeRelativePath $file.path)) { continue }
      $full = Join-Path $Root ($file.path -replace '/', '\')
      if (Test-Path -LiteralPath $full) {
        Remove-Item -LiteralPath $full -Force
        $removed++
      }
    }
  }
  foreach ($tree in $script:OwnedTrees) {
    $path = Join-Path $Root $tree
    if (Test-Path -LiteralPath $path) {
      Remove-Item -LiteralPath $path -Recurse -Force
    }
  }
  foreach ($name in $script:OwnedFiles) {
    if ($name -eq 'uninstall.exe') { continue }  # NSIS removes itself
    $path = Join-Path $Root $name
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
  }
  # Prune now-empty directories bottom-up; a directory holding a
  # user file is not empty and stays, with the file.
  $dirs = @(Get-ChildItem -LiteralPath $Root -Recurse -Directory -Force |
    Sort-Object { $_.FullName.Length } -Descending)
  foreach ($dir in $dirs) {
    if (-not (Get-ChildItem -LiteralPath $dir.FullName -Force)) {
      Remove-Item -LiteralPath $dir.FullName -Force
    }
  }
  $remaining = @(Get-RelativeFiles $Root |
    Where-Object { $_ -ne 'uninstall.exe' })
  Write-Host "uninstall: removed $removed manifest file(s); " +
    "$($remaining.Count) non-app file(s) left in place"
  foreach ($rel in $remaining) { Write-Host "uninstall: left $rel" }
  # Success means the app is gone, not that the folder is empty.
  foreach ($exe in @('LomaTunes.exe', 'LomaTunesTesting.exe')) {
    if (Test-Path -LiteralPath (Join-Path $Root $exe)) {
      Write-Host "uninstall: $exe still present"
      exit 1
    }
  }
  exit 0
}
