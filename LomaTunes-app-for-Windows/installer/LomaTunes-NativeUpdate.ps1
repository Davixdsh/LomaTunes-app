# LomaTunes Testing native update via GitHub (Windows x64).
# Downloads the native payload manifest published on the
# nativeupdate-testing branch (anonymous HTTPS, public repo, no
# credentials), downloads only files whose SHA-256 differs from the
# installed distribution, verifies every hash, closes ONLY this
# Testing install, swaps with backup/rollback, clears the stale
# JS/Python hot-update copy (it was built for the old native), and
# restarts the app. User data is never touched.
[CmdletBinding()]
param(
  [string]$AppDir = $PSScriptRoot,
  [string]$Repo = 'Davixdsh/LomaTunes-app',
  [string]$Branch = 'nativeupdate-testing',
  [switch]$CheckOnly,
  [switch]$NoRestart
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# Relocate to TEMP first: the payload includes this very script,
# and replacing a running script file can fail/be inconsistent.
if ($PSScriptRoot -and $env:LOMATUNES_NATIVE_UPDATE_RELOCATED -ne '1') {
  $selfCopy = Join-Path $env:TEMP ("lomatunes-native-update-self-" + [Guid]::NewGuid().ToString('N') + '.ps1')
  Copy-Item -LiteralPath $PSCommandPath -Destination $selfCopy -Force
  $env:LOMATUNES_NATIVE_UPDATE_RELOCATED = '1'
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $selfCopy -AppDir $AppDir -Repo $Repo -Branch $Branch -CheckOnly:$CheckOnly -NoRestart:$NoRestart
  exit $LASTEXITCODE
}
$ExeName = 'LomaTunesTesting.exe'
$ExePath = Join-Path $AppDir $ExeName
if (-not (Test-Path -LiteralPath $ExePath)) {
  throw "Native update is Testing-only: $ExeName not found in $AppDir"
}
$BaseUrl = "https://raw.githubusercontent.com/$Repo/$Branch"
$TempDir = Join-Path $env:TEMP ("lomatunes-native-update-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $TempDir | Out-Null

function Get-Sha256([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
function Test-SafeRelativePath([string]$Rel) {
  if (-not $Rel -or [System.IO.Path]::IsPathRooted($Rel)) { return $false }
  foreach ($segment in ($Rel -split '[/\\]')) {
    if ($segment -eq '..' -or $segment -eq '.' -or $segment -eq '') { return $false }
  }
  return $true
}

try {
  $manifestPath = Join-Path $TempDir 'native-manifest.json'
  Invoke-WebRequest -Uri "$BaseUrl/native-manifest.json" -OutFile $manifestPath -UseBasicParsing
  $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
  if ($manifest.format -ne 1 -or $manifest.variant -ne 'testing') {
    throw 'Native manifest is not a Testing payload.'
  }
  $changed = @()
  foreach ($file in $manifest.files) {
    if (-not (Test-SafeRelativePath $file.path)) { throw "Unsafe path in manifest: $($file.path)" }
    $installed = Join-Path $AppDir ($file.path -replace '/', '\')
    if (-not (Test-Path -LiteralPath $installed) -or
        (Get-Sha256 $installed) -ne $file.sha256) {
      $changed += $file
    }
  }
  Write-Host "Native update $($manifest.versionDisplay): $($changed.Count) file(s) to update."
  if ($CheckOnly -or $changed.Count -eq 0) { exit 0 }

  # Download + verify everything BEFORE closing the app.
  $stage = Join-Path $TempDir 'stage'
  foreach ($file in $changed) {
    $dest = Join-Path $stage ($file.path -replace '/', '\')
    New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
    $escaped = (($file.path -split '/') | ForEach-Object { [Uri]::EscapeDataString($_) }) -join '/'
    $url = "$BaseUrl/files/$escaped"
    Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing
    if ((Get-Item -LiteralPath $dest).Length -ne $file.size -or
        (Get-Sha256 $dest) -ne $file.sha256) {
      throw "Integrity check failed: $($file.path)"
    }
  }

  # Close only this install's app + its orphan ffmpeg.
  Get-Process LomaTunesTesting -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $ExePath } | ForEach-Object {
      [void]$_.CloseMainWindow()
      if (-not $_.WaitForExit(5000)) { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }
    }
  $ffmpegExe = Join-Path $AppDir 'ffmpeg\ffmpeg.exe'
  Get-Process ffmpeg -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $ffmpegExe } | ForEach-Object {
      Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
    }
  Start-Sleep -Milliseconds 500

  $backup = Join-Path $TempDir 'backup'
  $applied = @()
  try {
    foreach ($file in $changed) {
      $rel = $file.path -replace '/', '\'
      $target = Join-Path $AppDir $rel
      $backupFile = Join-Path $backup $rel
      if (Test-Path -LiteralPath $target) {
        New-Item -ItemType Directory -Force (Split-Path $backupFile) | Out-Null
        Copy-Item -LiteralPath $target -Destination $backupFile -Force
      }
      New-Item -ItemType Directory -Force (Split-Path $target) | Out-Null
      Copy-Item -LiteralPath (Join-Path $stage $rel) -Destination $target -Force
      $applied += $file
      if ((Get-Sha256 $target) -ne $file.sha256) { throw "Post-apply hash mismatch: $($file.path)" }
    }
  } catch {
    # Rollback every file already replaced.
    foreach ($file in $applied) {
      $rel = $file.path -replace '/', '\'
      $backupFile = Join-Path $backup $rel
      $target = Join-Path $AppDir $rel
      if (Test-Path -LiteralPath $backupFile) {
        Copy-Item -LiteralPath $backupFile -Destination $target -Force
      } elseif (Test-Path -LiteralPath $target) {
        Remove-Item -LiteralPath $target -Force
      }
    }
    throw
  }

  # Stale JS/Python hot copy was built for the old native binary:
  # remove current/previous so the new base bundle runs; the next
  # "Verificar atualizações" fetches the matching payload.
  $hotRoot = Join-Path $env:LOCALAPPDATA 'LomaTunes Testing\hotupdate'
  foreach ($name in @('current', 'previous', 'staging')) {
    $dir = Join-Path $hotRoot $name
    if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
  }
  Write-Host "Native update applied: $($manifest.versionDisplay)"
  if (-not $NoRestart) { Start-Process -FilePath $ExePath -WorkingDirectory $AppDir }
} finally {
  Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
