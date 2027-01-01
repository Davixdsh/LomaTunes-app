# LomaTunes Testing native update via GitHub (Windows x64).
#
# Downloads the native payload manifest published on the
# nativeupdate-testing branch (anonymous HTTPS, public repo, no
# credentials), downloads only files whose SHA-256 differs from the
# installed distribution, verifies every hash BEFORE closing the
# app, closes ONLY this Testing install, swaps with a persistent
# backup + boot confirmation, and restarts the app automatically
# (no restart question -- Davi 2026-12-29).
#
# Coverage (etapas 2-3, 2026-12-29): the manifest lists every file
# in the app folder; files[] are added/replaced by difference,
# removed[] deletes only files proven app-owned (listed in the
# installed distribution-manifest.json or matching the sha256 the
# manifest carries for them) and never protected files such as the
# installed oauth-client.json or unknown user files, and
# components[] can carry the CPython tree (python\) as a pinned
# zip (URL + SHA-256) swapped whole with the app closed.
#
# Rollback / boot confirmation: the backup lives OUTSIDE %TEMP%,
# in %LOCALAPPDATA%\LomaTunes Testing\update-backup\<version>\,
# with an update-pending.json marker written before the first
# mutation. After the restart this script stays as watchdog: the
# new app confirms boot through the same ackBoot signal the hot
# update uses (JS ack on App mount clears hotupdate\state.json
# pending, which this script arms before restarting; a future
# native ack may instead write update-ack.json -- both are
# accepted). No confirmation within -BootTimeoutSeconds, or the
# new process exits unconfirmed, and the watchdog restores the
# backup, reopens the previous version and logs honestly. If this
# script itself dies mid-update (reboot, kill), the pending
# marker + backup survive and the next run (or -RecoverOnly)
# finishes the confirmation check or rolls back.
#
# User data (profiles, history, downloads, sessions) lives outside
# the app folder and is never touched; the only data-folder paths
# used are hotupdate\ (stale JS/Python copy, moved into the backup
# so rollback restores it), update-backup\, update-pending.json,
# update-ack.json and logs\native-update.log (no secrets, no
# credential-bearing URLs).
[CmdletBinding()]
param(
  [string]$AppDir = $PSScriptRoot,
  [string]$Repo = 'Davixdsh/LomaTunes-app',
  [string]$Branch = 'nativeupdate-testing',
  [switch]$CheckOnly,
  [switch]$NoRestart,
  # Only resolve a leftover update-pending.json (confirm or roll
  # back), without fetching a new manifest. For a future native
  # startup hook and for manual recovery.
  [switch]$RecoverOnly,
  [int]$BootTimeoutSeconds = 120,
  # Testing data root; overridable for CI/manual recovery tests.
  [string]$DataRoot = '',
  # Correlation id the app writes into native-update-result.json
  # before launching us; every stage/result below echoes it so a
  # stale result from an earlier run can never be read as this
  # run's outcome.
  [string]$ResultId = '',
  # CI only: load functions without relocating or running main.
  [switch]$LibraryOnly
)
$ErrorActionPreference = 'Stop'
# Never sit with cwd inside the install folder: it locks the
# folder rename for the installer/updater swap (Davi 2026-12-30).
Set-Location $env:TEMP
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# Relocate to TEMP first: the payload includes this very script,
# and replacing a running script file can fail/be inconsistent.
# Only the script copy lives in TEMP; backup/pending/log do not.
if (-not $LibraryOnly -and $PSScriptRoot -and $env:LOMATUNES_NATIVE_UPDATE_RELOCATED -ne '1') {
  $selfCopy = Join-Path $env:TEMP ("lomatunes-native-update-self-" + [Guid]::NewGuid().ToString('N') + '.ps1')
  Copy-Item -LiteralPath $PSCommandPath -Destination $selfCopy -Force
  $env:LOMATUNES_NATIVE_UPDATE_RELOCATED = '1'
  # Argument array, not a literal command line: Windows
  # PowerShell 5.1 drops empty-string arguments to native exes,
  # which would leave -DataRoot without a value on the default
  # path. Switches are only passed when set.
  $relocArgs = @('-NoProfile', '-NonInteractive', '-STA', '-WindowStyle',
    'Hidden', '-ExecutionPolicy', 'Bypass',
    '-File', $selfCopy, '-AppDir', $AppDir, '-Repo', $Repo,
    '-Branch', $Branch, '-BootTimeoutSeconds', $BootTimeoutSeconds)
  if ($CheckOnly) { $relocArgs += '-CheckOnly' }
  if ($NoRestart) { $relocArgs += '-NoRestart' }
  if ($RecoverOnly) { $relocArgs += '-RecoverOnly' }
  if ($DataRoot) { $relocArgs += @('-DataRoot', $DataRoot) }
  if ($ResultId) { $relocArgs += @('-ResultId', $ResultId) }
  & powershell.exe @relocArgs
  exit $LASTEXITCODE
}

if ($Repo -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' -or
    $Branch -notmatch '^[A-Za-z0-9_./-]+$' -or $Branch -match '\.\.') {
  throw 'Invalid repository or branch.'
}
if ($BootTimeoutSeconds -lt 10 -or $BootTimeoutSeconds -gt 1800) {
  throw 'BootTimeoutSeconds out of range (10-1800).'
}
$AppDir = [System.IO.Path]::GetFullPath($AppDir)
$ExeName = 'LomaTunesTesting.exe'
$ExePath = Join-Path $AppDir $ExeName
if (-not (Test-Path -LiteralPath $ExePath)) {
  throw "Native update is Testing-only: $ExeName not found in $AppDir"
}
if (-not $DataRoot) {
  $DataRoot = Join-Path $env:LOCALAPPDATA 'LomaTunes Testing'
}
$DataRoot = [System.IO.Path]::GetFullPath($DataRoot)
$BackupRoot = Join-Path $DataRoot 'update-backup'
$PendingPath = Join-Path $DataRoot 'update-pending.json'
$AckPath = Join-Path $DataRoot 'update-ack.json'
$HotRoot = Join-Path $DataRoot 'hotupdate'
$HotStatePath = Join-Path $HotRoot 'state.json'
$LogPath = Join-Path $DataRoot 'logs\native-update.log'
$BaseUrl = "https://raw.githubusercontent.com/$Repo/$Branch"
$TempDir = Join-Path $env:TEMP ("lomatunes-native-update-" + [Guid]::NewGuid().ToString('N'))

# Manifest limits: a compromised/corrupt manifest must not be able
# to fill the disk or write outside the allowlist below. Sized
# with headroom over the measured payload (~55 files, ~80 MiB,
# largest file hermes-icu.dll ~37 MiB).
$script:Limits = @{
  MaxFiles            = 512
  MaxRemoved          = 512
  MaxComponents       = 2
  MaxFileBytes        = 128MB
  MaxManifestBytes    = 512MB
  MaxDownloadBytes    = 256MB
  MaxComponentZipBytes = 128MB
  MaxComponentEntries = 10000
  MaxComponentBytes   = 512MB
}
# Files a manifest may never replace or remove, whatever it says.
# oauth-client.json is the installed credential (excluded from the
# public payload on purpose); the rest are identity/bookkeeping
# the swap itself depends on.
$script:ProtectedNames = @('oauth-client.json')
$script:ProtectedPaths = @(
  'LomaTunesTesting.exe', 'native-fingerprint.json',
  'distribution-manifest.json', 'LomaTunes-NativeUpdate.ps1'
)
$script:LockStream = $null
$script:AppClosed = $false
$script:SwapStarted = $false
$script:Pending = $null
$script:PendingOutcome = 'none'
$FailedPath = Join-Path $DataRoot 'update-failed.json'
$ResultPath = Join-Path $DataRoot 'native-update-result.json'
$script:UpdateStage = 'starting'
$script:ResultTerminal = $false
$script:UpdateVersion = ''

function Write-Log([string]$Message) {
  $line = ('{0} {1}' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), $Message)
  Write-Host $line
  try {
    New-Item -ItemType Directory -Force (Split-Path $LogPath -Parent) | Out-Null
    if ((Test-Path -LiteralPath $LogPath) -and
        (Get-Item -LiteralPath $LogPath).Length -gt 1MB) {
      Move-Item -LiteralPath $LogPath -Destination "$LogPath.1" -Force
    }
    Add-Content -LiteralPath $LogPath -Value $line -Encoding utf8
  } catch { }
}
# Stage/result channel back to the still-running app. The app
# polls native-update-result.json while we work; a failure before
# the app closes must come back as an honest error with the
# buttons restored, never a spinner stuck forever (Davi video
# 2026-12-29: parse error, pop-up stuck). No secrets, no URLs.
function Write-UpdateResult([string]$State, [string]$Stage,
    [string]$Message) {
  $script:UpdateStage = $Stage
  if ($State -in @('failed', 'succeeded', 'up-to-date')) {
    $script:ResultTerminal = $true
  }
  try {
    Write-JsonFile $ResultPath @{
      resultId = $ResultId
      state = $State
      stage = $Stage
      toVersion = $script:UpdateVersion
      message = $Message
      updatedUtc = (Get-Date).ToUniversalTime().ToString(
        'yyyy-MM-ddTHH:mm:ssZ')
    }
  } catch { }
}

# Own updater window (Davi 2026-12-31): the PowerShell console
# stays hidden, but the user must SEE that the update is running.
# A small dark WinForms window with the app identity shows the
# real stage and progress, an honest error if it fails, and
# closes by itself once the app has reopened. Shown only for a
# user-launched update (ResultId present); CI/recovery runs stay
# windowless. Any failure to create the window never blocks the
# update itself.
$script:UiState = $null
$script:UiRunspace = $null
$script:UiPowerShell = $null
# The window lives on its own STA runspace with a real message
# loop; the update work stays on this thread and only writes
# the synchronized state. A window on the work thread froze
# during downloads and Windows offered to close it (Davi
# 2026-12-31). Progress, drag and repaint keep answering.
function Show-UpdateWindow {
  if ($script:UiState -or -not $ResultId -or $CheckOnly -or
      $RecoverOnly -or $NoRestart) { return }
  try {
    $script:UiState = [hashtable]::Synchronized(@{
      Stage = 'Preparando a atualização…'; Percent = 2
      Detail = ''; Error = ''; Close = $false; Done = $false })
    $uiScript = {
      param($State)
      try {
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -AssemblyName System.Drawing
        [System.Windows.Forms.Application]::EnableVisualStyles()
        $form = New-Object System.Windows.Forms.Form
        $form.Text = 'LomaTunes Testing'
        $form.Size = New-Object System.Drawing.Size(420, 190)
        $form.StartPosition = 'CenterScreen'
        $form.FormBorderStyle = 'FixedDialog'
        $form.MaximizeBox = $false
        $form.MinimizeBox = $false
        $form.ControlBox = $false
        $form.TopMost = $true
        $form.BackColor =
          [System.Drawing.ColorTranslator]::FromHtml('#121212')
        $title = New-Object System.Windows.Forms.Label
        $title.Text = 'Atualizando o LomaTunes'
        $title.Font = New-Object System.Drawing.Font('Segoe UI', 14,
          [System.Drawing.FontStyle]::Bold)
        $title.ForeColor = [System.Drawing.Color]::White
        $title.Location = New-Object System.Drawing.Point(20, 16)
        $title.Size = New-Object System.Drawing.Size(380, 30)
        $form.Controls.Add($title)
        $stage = New-Object System.Windows.Forms.Label
        $stage.Font = New-Object System.Drawing.Font('Segoe UI', 10)
        $stage.ForeColor =
          [System.Drawing.ColorTranslator]::FromHtml('#E8E8E8')
        $stage.Location = New-Object System.Drawing.Point(20, 54)
        $stage.Size = New-Object System.Drawing.Size(380, 24)
        $form.Controls.Add($stage)
        $bar = New-Object System.Windows.Forms.ProgressBar
        $bar.Location = New-Object System.Drawing.Point(20, 84)
        $bar.Size = New-Object System.Drawing.Size(364, 14)
        $bar.Minimum = 0
        $bar.Maximum = 100
        $bar.Value = 2
        $form.Controls.Add($bar)
        $detail = New-Object System.Windows.Forms.Label
        $detail.Font = New-Object System.Drawing.Font('Segoe UI', 9)
        $detail.ForeColor =
          [System.Drawing.ColorTranslator]::FromHtml('#A8A8A8')
        $detail.Location = New-Object System.Drawing.Point(20, 106)
        $detail.Size = New-Object System.Drawing.Size(380, 40)
        $form.Controls.Add($detail)
        $close = New-Object System.Windows.Forms.Button
        $close.Text = 'Fechar'
        $close.Location = New-Object System.Drawing.Point(304, 118)
        $close.Size = New-Object System.Drawing.Size(80, 28)
        $close.Visible = $false
        $close.Add_Click({ $form.Close() })
        $form.Controls.Add($close)
        # Title bar in the same dark color as the window body
        # (Davi 2026-12-31). Best effort on older Windows.
        try {
          if (-not ('LomaDwm' -as [type])) {
            Add-Type -Namespace '' -Name 'LomaDwm' `
              -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("dwmapi.dll")]
public static extern int DwmSetWindowAttribute(
  System.IntPtr hwnd, int attr, ref int value, int size);
'@
          }
          $dark = 1
          [void][LomaDwm]::DwmSetWindowAttribute(
            $form.Handle, 20, [ref]$dark, 4)
          [void][LomaDwm]::DwmSetWindowAttribute(
            $form.Handle, 19, [ref]$dark, 4)
          $caption = 0x121212
          [void][LomaDwm]::DwmSetWindowAttribute(
            $form.Handle, 35, [ref]$caption, 4)
        } catch { }
        $timer = New-Object System.Windows.Forms.Timer
        $timer.Interval = 100
        $timer.Add_Tick({
          try {
            if ($State.Close) { $form.Close(); return }
            if ($State.Error) {
              $stage.Text = 'A atualização não foi aplicada'
              $bar.Visible = $false
              $detail.Text = [string]$State.Error
              $detail.Size =
                New-Object System.Drawing.Size(380, 56)
              $close.Visible = $true
              $form.ControlBox = $true
              return
            }
            $stage.Text = [string]$State.Stage
            $bar.Value = [Math]::Max(0,
              [Math]::Min(100, [int]$State.Percent))
            $detail.Text = [string]$State.Detail
          } catch { }
        })
        $timer.Start()
        [void]$form.ShowDialog()
        $timer.Stop()
      } catch { }
      $State.Done = $true
    }
    $script:UiRunspace =
      [runspacefactory]::CreateRunspace()
    $script:UiRunspace.ApartmentState = 'STA'
    $script:UiRunspace.ThreadOptions = 'ReuseThread'
    $script:UiRunspace.Open()
    $script:UiPowerShell = [powershell]::Create()
    $script:UiPowerShell.Runspace = $script:UiRunspace
    [void]$script:UiPowerShell.AddScript($uiScript).
      AddArgument($script:UiState)
    [void]$script:UiPowerShell.BeginInvoke()
  } catch {
    Write-Log "Update window unavailable: $($_.Exception.Message)"
    $script:UiState = $null
  }
}
function Set-UpdateWindow([string]$Stage, [int]$Percent,
    [string]$Detail = '') {
  if (-not $script:UiState) { return }
  $script:UiState.Stage = $Stage
  if ($Percent -ge 0) { $script:UiState.Percent = $Percent }
  $script:UiState.Detail = $Detail
}
function Close-UpdateWindow {
  if (-not $script:UiState) { return }
  $script:UiState.Close = $true
  $deadline = [DateTime]::UtcNow.AddSeconds(5)
  while (-not $script:UiState.Done -and
      [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 50
  }
  try { $script:UiPowerShell.Dispose() } catch { }
  try { $script:UiRunspace.Close() } catch { }
  try { $script:UiRunspace.Dispose() } catch { }
  $script:UiState = $null
  $script:UiPowerShell = $null
  $script:UiRunspace = $null
}
function Show-UpdateWindowError([string]$Message) {
  if (-not $script:UiState) { return }
  $script:UiState.Error = $Message
  # Wait for the person to read and close; bounded so a
  # forgotten window never holds the updater forever.
  $deadline = [DateTime]::UtcNow.AddMinutes(10)
  while (-not $script:UiState.Done -and
      [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 100
  }
  Close-UpdateWindow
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
function Test-Sha256Format([string]$Value) {
  return ($Value -match '^[0-9a-f]{64}$')
}
# Normalize a manifest path to forward slashes, or return $null
# when it is not a plain relative path inside the app folder.
function ConvertTo-SafeRelativePath([string]$Rel) {
  if (-not $Rel) { return $null }
  $rel = $Rel -replace '\\', '/'
  if ($rel.StartsWith('/') -or $rel.Contains(':') -or
      $rel -match '[\x00-\x1f]') { return $null }
  foreach ($segment in ($rel -split '/')) {
    if ($segment -eq '' -or $segment -eq '.' -or $segment -eq '..') {
      return $null
    }
    if ($segment -notmatch '^[A-Za-z0-9._@+\- ]+$' -or
        $segment.StartsWith(' ') -or $segment.EndsWith(' ') -or
        $segment.EndsWith('.')) { return $null }
    $stem = ($segment -split '\.')[0]
    if ($stem -match '^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$') {
      return $null
    }
  }
  return $rel
}
function Test-ProtectedPath([string]$Rel) {
  $name = ($Rel -split '/')[-1].ToLowerInvariant()
  if ($script:ProtectedNames -contains $name) { return $true }
  return ($script:ProtectedPaths -contains $Rel)
}
# Allowlist of what the native payload may write. The hash in the
# manifest protects against tampering in transit, not against a
# malicious manifest on the branch, so paths/extensions are
# restricted to the known distribution shape. python\ is only
# ever swapped as a pinned component zip, never file by file.
function Test-AllowedPath([string]$Rel) {
  if (Test-ProtectedPath $Rel) {
    # Protected identity files may be REPLACED by files[] (that is
    # the update), just never removed; oauth-client.json may not
    # even be replaced from the public payload.
    $name = ($Rel -split '/')[-1].ToLowerInvariant()
    if ($script:ProtectedNames -contains $name) { return $false }
  }
  $segments = $Rel -split '/'
  $name = $segments[-1]
  $ext = ''
  $dot = $name.LastIndexOf('.')
  if ($dot -gt 0) { $ext = $name.Substring($dot + 1).ToLowerInvariant() }
  if ($segments.Count -eq 1) {
    if ($Rel -eq $ExeName) { return $true }
    if ($ext -in @('dll', 'ico', 'txt', 'pri', 'winmd', 'xbf', 'config')) {
      return $true
    }
    if ($ext -eq 'json') { return $true }
    if ($Rel -eq 'LomaTunes-NativeUpdate.ps1') { return $true }
    return $false
  }
  switch ($segments[0]) {
    'Bundle' {
      return ($ext -in @('bundle', 'map', 'json', 'txt', 'png', 'jpg',
        'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ttf', 'otf', 'woff',
        'woff2', 'ico', 'config'))
    }
    'python-app' { return ($ext -in @('py', 'json', 'txt')) }
    'ffmpeg' {
      return ($ext -in @('exe', 'dll', 'txt', 'sha256', 'json'))
    }
    default { return $false }
  }
}
function Join-AppPath([string]$Root, [string]$Rel) {
  $full = [System.IO.Path]::GetFullPath(
    (Join-Path $Root ($Rel -replace '/', '\')))
  $rootFull = [System.IO.Path]::GetFullPath($Root)
  if (-not $full.StartsWith($rootFull + '\',
        [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Path escapes its root: $Rel"
  }
  return $full
}
function Read-JsonFile([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return $null }
  try {
    return (Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json)
  } catch { return $null }
}
function Write-JsonFile([string]$Path, $Object) {
  New-Item -ItemType Directory -Force (Split-Path $Path -Parent) | Out-Null
  $tmp = "$Path.tmp"
  $Object | ConvertTo-Json -Depth 8 |
    Set-Content -LiteralPath $tmp -Encoding utf8
  Move-Item -LiteralPath $tmp -Destination $Path -Force
}
function Get-AppProcesses {
  return @(Get-Process LomaTunesTesting -ErrorAction SilentlyContinue |
    Where-Object {
      try { $_.Path -eq $ExePath } catch { $false }
    })
}
function Close-App {
  foreach ($proc in (Get-AppProcesses)) {
    [void]$proc.CloseMainWindow()
    if (-not $proc.WaitForExit(5000)) {
      Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
      [void]$proc.WaitForExit(5000)
    }
  }
  $ffmpegExe = Join-Path $AppDir 'ffmpeg\ffmpeg.exe'
  Get-Process ffmpeg -ErrorAction SilentlyContinue |
    Where-Object { try { $_.Path -eq $ffmpegExe } catch { $false } } |
    ForEach-Object {
      Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
    }
  Start-Sleep -Milliseconds 500
  if ((Get-AppProcesses).Count -gt 0) {
    throw 'Could not close the running app; update aborted untouched.'
  }
  $script:AppClosed = $true
}
function Start-App {
  # Davi 2026-12-30: the updater closed the app and it never
  # reopened. Start-Process returning proves nothing -- verify
  # the new process is alive with a main window, retry once,
  # and log honestly either way.
  for ($attempt = 1; $attempt -le 2; $attempt++) {
    try {
      $proc = Start-Process -FilePath $ExePath `
        -WorkingDirectory $AppDir -PassThru
    } catch {
      Write-Log "Start-App attempt $attempt failed: $($_.Exception.Message)"
      continue
    }
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
      $proc.Refresh()
      if ($proc.HasExited) { break }
      if ($proc.MainWindowHandle -ne [IntPtr]::Zero) {
        $script:AppClosed = $false
        Write-Log "App reopened (pid $($proc.Id), attempt $attempt)."
        return $proc
      }
      Start-Sleep -Milliseconds 500
    }
    $proc.Refresh()
    if (-not $proc.HasExited) {
      # Alive but window not up yet: boot-ack watchdog decides.
      $script:AppClosed = $false
      Write-Log "App process alive without window yet (pid $($proc.Id))."
      return $proc
    }
    Write-Log "App exited immediately after start (attempt $attempt, code $($proc.ExitCode))."
  }
  throw 'Could not reopen the app after the update.'
}
# Boot confirmation signals, in order of preference:
#  1. update-ack.json written by a future native ackBoot
#     ({"toVersion":"0.4.83Testing","acked":true});
#  2. the existing hot-update ack: JS calls ackBoot on App mount,
#     native writes hotupdate\state.json {"pending":false,...}.
#     This script arms pending=true before restarting (after
#     moving the stale hot copy into the backup, so the hot boot
#     guard cannot interfere), so pending flipping to false can
#     only be the new app mounting successfully.
function Test-BootAcked($Pending) {
  $ack = Read-JsonFile $AckPath
  if ($ack -and $ack.acked -eq $true -and
      $ack.toVersion -eq [string]$Pending.toVersion) { return $true }
  # The state.json signal only counts when this update armed it
  # before restarting; otherwise pending=false may be a stale ack
  # from before the update and proves nothing.
  if ($Pending.bootArmed) {
    $state = Read-JsonFile $HotStatePath
    if ($state -and $state.pending -eq $false) { return $true }
  }
  return $false
}
function Wait-BootAck($Proc, $Pending) {
  $deadline = (Get-Date).AddSeconds($BootTimeoutSeconds)
  $waitStart = Get-Date
  while ((Get-Date) -lt $deadline) {
    $elapsed = [int]((Get-Date) - $waitStart).TotalSeconds
    Set-UpdateWindow 'Reabrindo o LomaTunes...' 95 `
      "Confirmando a abertura da nova versao (${elapsed}s de ${BootTimeoutSeconds}s)."
    if (Test-BootAcked $Pending) { return $true }
    if ($Proc -and $Proc.HasExited) {
      # Grace for an ack racing the exit, then it is a failed boot
      # (crash, or the user closed it before it ever mounted --
      # either way the update was never confirmed).
      Start-Sleep -Seconds 2
      return (Test-BootAcked $Pending)
    }
    Start-Sleep -Milliseconds 500
  }
  return (Test-BootAcked $Pending)
}
function Arm-BootGuard($Pending) {
  Remove-Item -LiteralPath $AckPath -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force $HotRoot | Out-Null
  Set-Content -LiteralPath $HotStatePath `
    -Value '{"pending":true,"attempts":0}' -Encoding utf8 -NoNewline
  $Pending.bootArmed = $true
  Write-JsonFile $PendingPath $Pending
}
function Write-FailedMarker($Pending) {
  try {
    Write-JsonFile $FailedPath @{
      toVersion = [string]$Pending.toVersion
      nativeFingerprint = [string]$Pending.nativeFingerprint
      failedUtc = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    }
  } catch { }
}
function Assert-BackupDir([string]$BackupDir) {
  $full = [System.IO.Path]::GetFullPath($BackupDir)
  if (-not $full.StartsWith(
        [System.IO.Path]::GetFullPath($BackupRoot) + '\',
        [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Pending backup is outside the update-backup folder: $BackupDir"
  }
  return $full
}
function Remove-TreeQuiet([string]$Path) {
  if ($Path -and (Test-Path -LiteralPath $Path)) {
    Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue
  }
}
# Restore everything the pending marker recorded. Idempotent:
# files that were replaced go back from the backup (hash-checked),
# files that were new are deleted, removed files come back, the
# python tree and the stale hot copy move back, and the previous
# hot state.json content is restored.
function Restore-FromPending($Pending) {
  $backupFull = Assert-BackupDir ([string]$Pending.backupDir)
  if ([System.IO.Path]::GetFullPath([string]$Pending.appDir) -ne $AppDir) {
    throw 'Pending update belongs to a different install folder.'
  }
  if (-not (Test-Path -LiteralPath $backupFull)) {
    throw "Update backup is missing, cannot roll back: $backupFull"
  }
  Close-App
  if ($Pending.component -and $Pending.component.swapped) {
    $pythonDir = Join-Path $AppDir 'python'
    Remove-TreeQuiet $pythonDir
    $oldTree = Join-Path $backupFull 'python-tree'
    if (Test-Path -LiteralPath $oldTree) {
      Move-Item -LiteralPath $oldTree -Destination $pythonDir
    }
  }
  foreach ($entry in @($Pending.inventory)) {
    $rel = ConvertTo-SafeRelativePath ([string]$entry.path)
    if (-not $rel -or ($script:ProtectedNames -contains
          ($rel -split '/')[-1].ToLowerInvariant())) {
      continue
    }
    $target = Join-AppPath $AppDir $rel
    $saved = Join-AppPath (Join-Path $backupFull 'files') $rel
    if ($entry.existed) {
      if (-not (Test-Path -LiteralPath $saved)) {
        throw "Backup file missing during rollback: $rel"
      }
      New-Item -ItemType Directory -Force (Split-Path $target -Parent) |
        Out-Null
      Copy-Item -LiteralPath $saved -Destination $target -Force
      if ($entry.sha256 -and (Get-Sha256 $target) -ne $entry.sha256) {
        throw "Rollback hash mismatch: $rel"
      }
    } elseif (Test-Path -LiteralPath $target) {
      Remove-Item -LiteralPath $target -Force
    }
  }
  foreach ($name in @('current', 'previous')) {
    $savedHot = Join-Path $backupFull "hotupdate\$name"
    $hotDir = Join-Path $HotRoot $name
    if (Test-Path -LiteralPath $savedHot) {
      Remove-TreeQuiet $hotDir
      New-Item -ItemType Directory -Force $HotRoot | Out-Null
      Move-Item -LiteralPath $savedHot -Destination $hotDir
    }
  }
  if ($Pending.hotStateExisted) {
    New-Item -ItemType Directory -Force $HotRoot | Out-Null
    Set-Content -LiteralPath $HotStatePath `
      -Value ([string]$Pending.hotState) -Encoding utf8 -NoNewline
  } elseif (Test-Path -LiteralPath $HotStatePath) {
    Remove-Item -LiteralPath $HotStatePath -Force
  }
  Remove-Item -LiteralPath $PendingPath -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $AckPath -Force -ErrorAction SilentlyContinue
  Remove-TreeQuiet $backupFull
  $script:Pending = $null
  $script:SwapStarted = $false
}
function Complete-ConfirmedUpdate($Pending, [string]$How) {
  Remove-TreeQuiet (Assert-BackupDir ([string]$Pending.backupDir))
  Remove-Item -LiteralPath $PendingPath -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $AckPath -Force -ErrorAction SilentlyContinue
  $script:Pending = $null
  $script:SwapStarted = $false
  Write-Log "Native update $($Pending.toVersion) boot confirmed ($How); backup removed."
}
# Resolve a leftover pending update before doing anything else.
# Sets $script:PendingOutcome to none/confirmed/rolled-back/left.
# Returns $false only when the pending update was deliberately
# left in place (CheckOnly, or NoRestart with nothing running).
function Resolve-PendingUpdate {
  $pending = Read-JsonFile $PendingPath
  if (-not $pending) { return $true }
  $script:Pending = $pending
  Write-Log ("Found pending native update to $($pending.toVersion) " +
    "(attempts $($pending.attempts)); resolving before anything else.")
  # A manual bootstrapper install over a leftover pending marker
  # lands a version at or beyond the pending one without this
  # script ever confirming it. That marker is stale, not a
  # failed boot: confirm/clear it instead of rolling the newer
  # manual install back to the old backup.
  $installedIdentity = Read-JsonFile (Join-Path $AppDir 'native-fingerprint.json')
  $installedVersion = if ($installedIdentity) {
    [string]$installedIdentity.versionDisplay
  } else { '' }
  $pendingParts = ([string]$pending.toVersion) -replace 'Testing$', '' -split '\.'
  $installedParts = $installedVersion -replace 'Testing$', '' -split '\.'
  if ($pendingParts.Count -eq 3 -and $installedParts.Count -eq 3) {
    $installedNewerOrEqual = $false
    for ($i = 0; $i -lt 3; $i++) {
      if ([int]$installedParts[$i] -gt [int]$pendingParts[$i]) {
        $installedNewerOrEqual = $true; break
      }
      if ([int]$installedParts[$i] -lt [int]$pendingParts[$i]) { break }
      if ($i -eq 2) { $installedNewerOrEqual = $true }
    }
    if ($installedNewerOrEqual -and
        [string]$pending.toVersion -ne $installedVersion) {
      Complete-ConfirmedUpdate $pending 'superseded by manual install'
      $script:PendingOutcome = 'confirmed'
      return $true
    }
  }
  if ($CheckOnly) {
    Write-Log 'CheckOnly: pending update left untouched.'
    $script:PendingOutcome = 'left'
    return $false
  }
  if (Test-BootAcked $pending) {
    Complete-ConfirmedUpdate $pending 'ack found on recovery'
    $script:PendingOutcome = 'confirmed'
    return $true
  }
  $running = Get-AppProcesses
  if ($running.Count -gt 0) {
    if ($pending.bootArmed) {
      # Restarted by the updater but never acked: give the same
      # confirmation window in case it is still booting.
      if (Wait-BootAck $running[0] $pending) {
        Complete-ConfirmedUpdate $pending 'ack during recovery wait'
        $script:PendingOutcome = 'confirmed'
        return $true
      }
    } else {
      # Launched by hand after the swap (e.g. after a reboot) and
      # already past the ack point: a running app whose swapped
      # files all match the new hashes is a confirmed boot.
      $matches = $true
      foreach ($entry in @($pending.changed)) {
        $rel = ConvertTo-SafeRelativePath ([string]$entry.path)
        $target = if ($rel) { Join-AppPath $AppDir $rel } else { $null }
        if (-not $target -or -not (Test-Path -LiteralPath $target) -or
            (Get-Sha256 $target) -ne [string]$entry.sha256) {
          $matches = $false
          break
        }
      }
      if ($matches) {
        Complete-ConfirmedUpdate $pending 'running with new files verified'
        $script:PendingOutcome = 'confirmed'
        return $true
      }
    }
  } elseif (-not $pending.bootArmed) {
    # Swap finished but the app was never reopened (updater died,
    # or -NoRestart): one confirmation boot before giving up.
    if ($NoRestart) {
      Write-Log 'NoRestart: pending update left for a later recovery.'
      $script:PendingOutcome = 'left'
      return $false
    }
    $pending.attempts = [int]$pending.attempts + 1
    Write-JsonFile $PendingPath $pending
    Arm-BootGuard $pending
    $proc = Start-App
    if (Wait-BootAck $proc $pending) {
      Complete-ConfirmedUpdate $pending 'ack on recovery boot'
      $script:PendingOutcome = 'confirmed'
      return $true
    }
  }
  Write-Log ("Native update $($pending.toVersion) was never " +
    'boot-confirmed; rolling back to the previous version.')
  Write-FailedMarker $pending
  Restore-FromPending $pending
  if (-not $NoRestart) { [void](Start-App) }
  Write-Log 'Rollback complete; previous version reopened.'
  $script:PendingOutcome = 'rolled-back'
  return $true
}
function Get-InstalledManifestPaths {
  $paths = @{}
  $installed = Read-JsonFile (Join-Path $AppDir 'distribution-manifest.json')
  if ($installed -and $installed.files) {
    foreach ($file in @($installed.files)) {
      $rel = ConvertTo-SafeRelativePath ([string]$file.path)
      if ($rel) { $paths[$rel.ToLowerInvariant()] = $true }
    }
  }
  return $paths
}
# CPython component is current only when the marker the installer
# writes (python\.payload-sha256 = zip SHA-256) matches the pinned
# zip and the tree is intact, mirroring install-prerequisites.ps1.
function Test-PythonComponentCurrent($Component) {
  # Windows PowerShell 5.1 does not continue a command invocation
  # onto the next line inside parentheses the way pwsh 7 does:
  # the multi-line Test-Path below shipped in 0.4.85Testing was a
  # parse error on Davi's PC (missing closing ')', lines
  # 517-523) and killed the whole update before it started.
  # Keep every command invocation on one line here; the CI parse
  # gate (powershell.exe Parser::ParseFile over every .ps1)
  # guards the rest of the script.
  $pythonDir = Join-Path $AppDir 'python'
  $marker = Join-Path $pythonDir '.payload-sha256'
  if (-not (Test-Path -LiteralPath $marker)) { return $false }
  $markerHash = (Get-Content -LiteralPath $marker -Raw).Trim().ToLowerInvariant()
  $pinnedHash = ([string]$Component.sha256).ToLowerInvariant()
  if ($markerHash -ne $pinnedHash) { return $false }
  # Stdlib ships as python312.zip in the pinned payload (Lib
  # holds only site-packages): requiring Lib\encodings made
  # every install read as not-current and re-download the
  # 21 MB component every time (Davi 2026-12-29).
  $encodings = Join-Path $pythonDir 'Lib\encodings\__init__.py'
  $stdlibZip = Join-Path $pythonDir 'python312.zip'
  if (-not (Test-Path -LiteralPath $encodings) -and
      -not (Test-Path -LiteralPath $stdlibZip)) { return $false }
  $dll = @(Get-ChildItem -LiteralPath $pythonDir -Filter 'python3*.dll' -File -ErrorAction SilentlyContinue)
  return ($dll.Count -gt 0)
}

function Invoke-NativeUpdate {
  # One updater at a time; the lock is an open file handle, so a
  # crashed updater never leaves a stale lock behind.
  New-Item -ItemType Directory -Force $DataRoot | Out-Null
  try {
    $script:LockStream = [System.IO.File]::Open(
      (Join-Path $DataRoot 'native-update.lock'),
      [System.IO.FileMode]::OpenOrCreate,
      [System.IO.FileAccess]::ReadWrite,
      [System.IO.FileShare]::None)
  } catch {
    throw 'Another native update is already running.'
  }
  if (-not (Resolve-PendingUpdate)) {
    if (-not $CheckOnly) {
      Write-UpdateResult 'failed' 'pending' 'Há uma atualização anterior pendente de confirmação; feche e abra o aplicativo e tente de novo. O aplicativo continua utilizável nesta versão.'
    }
    return $(if ($CheckOnly) { 0 } else { 1 })
  }
  if ($script:PendingOutcome -eq 'rolled-back') {
    # Do not immediately reapply the version that just failed to
    # boot; the failed marker below also blocks later runs until
    # a different payload is published.
    Write-Log 'Pending update rolled back; not reapplying it in this run.'
    Write-UpdateResult 'failed' 'boot-rollback' 'A versão anterior não confirmou a abertura e foi revertida; ela não será reaplicada agora. O aplicativo continua utilizável nesta versão.'
    return 1
  }
  if ($RecoverOnly) {
    Write-Log "Recovery outcome: $($script:PendingOutcome)."
    return 0
  }

  Show-UpdateWindow
  Set-UpdateWindow 'Verificando a atualização…' 5
  Write-UpdateResult 'running' 'manifest' 'Verificando a atualização no GitHub…'
  New-Item -ItemType Directory -Force $TempDir | Out-Null
  $manifestPath = Join-Path $TempDir 'native-manifest.json'
  Invoke-WebRequest -Uri "$BaseUrl/native-manifest.json" `
    -OutFile $manifestPath -UseBasicParsing -TimeoutSec 60
  $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
  if ($manifest.format -notin @(1, 2) -or $manifest.variant -ne 'testing') {
    throw 'Native manifest is not a Testing payload.'
  }
  $toVersion = [string]$manifest.versionDisplay
  $script:UpdateVersion = $toVersion
  if ($toVersion -notmatch '^[0-9]+\.[0-9]+\.[0-9]+Testing$') {
    throw "Native manifest version is malformed: $toVersion"
  }
  $failed = Read-JsonFile $FailedPath
  if ($failed -and [string]$failed.toVersion -eq $toVersion -and
      [string]$failed.nativeFingerprint -eq
        [string]$manifest.nativeFingerprint) {
    Write-Log ("Native update $toVersion previously failed boot " +
      'confirmation and was rolled back; not reapplying the same ' +
      'payload. A newer published payload will be offered instead.')
    Write-UpdateResult 'failed' 'previous-boot-failed' ("A atualização $toVersion já falhou ao iniciar e foi revertida; ela não será reaplicada. Uma versão mais nova será oferecida quando for publicada.")
    return 1
  }
  $files = @($manifest.files)
  if ($files.Count -eq 0 -or $files.Count -gt $script:Limits.MaxFiles) {
    throw "Native manifest file count out of range: $($files.Count)"
  }
  $seen = @{}
  $totalBytes = [long]0
  $changed = @()
  $downloadBytes = [long]0
  foreach ($file in $files) {
    $rel = ConvertTo-SafeRelativePath ([string]$file.path)
    if (-not $rel -or -not (Test-AllowedPath $rel)) {
      throw "Path not allowed in native manifest: $($file.path)"
    }
    if ($seen.ContainsKey($rel.ToLowerInvariant())) {
      throw "Duplicate path in native manifest: $rel"
    }
    $seen[$rel.ToLowerInvariant()] = $true
    $size = [long]$file.size
    if ($size -lt 0 -or $size -gt $script:Limits.MaxFileBytes -or
        -not (Test-Sha256Format ([string]$file.sha256))) {
      throw "Bad size/hash in native manifest: $rel"
    }
    $file | Add-Member -NotePropertyName relPath -NotePropertyValue $rel -Force
    $totalBytes += $size
    $installed = Join-AppPath $AppDir $rel
    if (-not (Test-Path -LiteralPath $installed) -or
        (Get-Item -LiteralPath $installed).Length -ne $size -or
        (Get-Sha256 $installed) -ne ([string]$file.sha256).ToLowerInvariant()) {
      $changed += $file
      $downloadBytes += $size
    }
  }
  if ($totalBytes -gt $script:Limits.MaxManifestBytes -or
      $downloadBytes -gt $script:Limits.MaxDownloadBytes) {
    throw 'Native manifest exceeds the size limits.'
  }
  if (-not $seen.ContainsKey($ExeName.ToLowerInvariant())) {
    throw 'Native manifest does not carry the Testing executable.'
  }

  # removed[]: strings or {path, sha256}. Defensive by design --
  # anything protected, unknown or unsafe is skipped and logged,
  # never deleted, and never blocks the rest of the update.
  $installedPaths = Get-InstalledManifestPaths
  $removed = @()
  $removedEntries = @()
  if ($manifest.PSObject.Properties['removed'] -and $manifest.removed) {
    $removedEntries = @($manifest.removed)
  }
  if ($removedEntries.Count -gt $script:Limits.MaxRemoved) {
    throw "Native manifest removed count out of range: $($removedEntries.Count)"
  }
  foreach ($entry in $removedEntries) {
    $rawPath = if ($entry -is [string]) { $entry } else { [string]$entry.path }
    $rel = ConvertTo-SafeRelativePath $rawPath
    if (-not $rel -or -not (Test-AllowedPath $rel) -or
        (Test-ProtectedPath $rel)) {
      Write-Log "removed[] skipped (protected or not allowed): $rawPath"
      continue
    }
    if ($seen.ContainsKey($rel.ToLowerInvariant())) {
      Write-Log "removed[] skipped (also in files[]): $rel"
      continue
    }
    $target = Join-AppPath $AppDir $rel
    if (-not (Test-Path -LiteralPath $target)) { continue }
    $known = $installedPaths.ContainsKey($rel.ToLowerInvariant())
    if (-not $known -and $entry -isnot [string] -and $entry.sha256 -and
        (Test-Sha256Format ([string]$entry.sha256)) -and
        (Get-Sha256 $target) -eq ([string]$entry.sha256).ToLowerInvariant()) {
      $known = $true
    }
    if (-not $known) {
      Write-Log "removed[] skipped (not proven app-owned, kept): $rel"
      continue
    }
    $removed += $rel
  }

  # components[]: only the CPython tree, as a pinned zip. Absent
  # in older manifests = no component change (tolerant reader).
  $component = $null
  $componentEntries = @()
  if ($manifest.PSObject.Properties['components'] -and $manifest.components) {
    $componentEntries = @($manifest.components)
  }
  if ($componentEntries.Count -gt $script:Limits.MaxComponents) {
    throw "Native manifest component count out of range: $($componentEntries.Count)"
  }
  foreach ($entry in $componentEntries) {
    if ([string]$entry.name -ne 'python' -or
        ($entry.target -and [string]$entry.target -ne 'python')) {
      throw "Component not allowed in native manifest: $($entry.name)"
    }
    $url = [string]$entry.url
    if ($url -notmatch '^https://github\.com/[^/]+/[^/]+/releases/download/' -or
        -not (Test-Sha256Format ([string]$entry.sha256)) -or
        [long]$entry.size -le 0 -or
        [long]$entry.size -gt $script:Limits.MaxComponentZipBytes -or
        [string]$entry.version -notmatch '^[A-Za-z0-9._+-]+$') {
      throw 'Python component entry is malformed (url/sha256/size/version).'
    }
    if (-not (Test-PythonComponentCurrent $entry)) {
      $component = $entry
    } else {
      Write-Log "Python component $($entry.version) already installed."
    }
  }

  $unchangedCount = $files.Count - $changed.Count
  Write-Log ("Native update ${toVersion}: $($changed.Count) file(s) " +
    "to download, $unchangedCount already current on disk " +
    "(installed-vs-latest hash comparison), " +
    "$($removed.Count) to remove, python component: " +
    $(if ($component) { [string]$component.version } else { 'unchanged' }) + '.')
  if ($CheckOnly) { return 0 }
  if ($changed.Count -eq 0 -and $removed.Count -eq 0 -and -not $component) {
    Write-Log 'Native update: already up to date.'
    Set-UpdateWindow 'Você já está na versão mais recente.' 100
    Write-UpdateResult 'up-to-date' 'done' 'Você já está na versão mais recente.'
    Close-UpdateWindow
    return 0
  }

  Write-UpdateResult 'running' 'download' ("Baixando $($changed.Count) arquivo(s) atualizado(s); " + "$unchangedCount já estão na versão atual e não serão baixados de novo…")
  # Download + verify everything BEFORE closing the app.
  $stage = Join-Path $TempDir 'stage'
  $downloadedBytes = [long]0
  $downloadIndex = 0
  foreach ($file in $changed) {
    $downloadIndex++
    $pct = if ($downloadBytes -gt 0) {
      10 + [int](60 * $downloadedBytes / $downloadBytes) } else { 70 }
    Set-UpdateWindow 'Baixando a atualização…' $pct `
      ("Arquivo $downloadIndex de $($changed.Count) - " +
       "$unchangedCount já estão na versão atual e não serão baixados de novo.")

    $dest = Join-AppPath $stage $file.relPath
    New-Item -ItemType Directory -Force (Split-Path $dest -Parent) | Out-Null
    $escaped = (($file.relPath -split '/') |
      ForEach-Object { [Uri]::EscapeDataString($_) }) -join '/'
    Invoke-WebRequest -Uri "$BaseUrl/files/$escaped" `
      -OutFile $dest -UseBasicParsing -TimeoutSec 120
    if ((Get-Item -LiteralPath $dest).Length -ne [long]$file.size -or
        (Get-Sha256 $dest) -ne ([string]$file.sha256).ToLowerInvariant()) {
      throw "Integrity check failed: $($file.relPath)"
    }
    $downloadedBytes += [long]$file.size
  }
  $componentStage = $null
  $componentRootDlls = @()
  if ($component) {
    $zipPath = Join-Path $TempDir 'python-component.zip'
    Invoke-WebRequest -Uri ([string]$component.url) `
      -OutFile $zipPath -UseBasicParsing -TimeoutSec 300
    if ((Get-Item -LiteralPath $zipPath).Length -ne [long]$component.size -or
        (Get-Sha256 $zipPath) -ne ([string]$component.sha256).ToLowerInvariant()) {
      throw 'Python component integrity check failed.'
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
    try {
      $entries = @($archive.Entries)
      if ($entries.Count -gt $script:Limits.MaxComponentEntries) {
        throw 'Python component has too many entries.'
      }
      $uncompressed = [long]0
      foreach ($zipEntry in $entries) {
        $uncompressed += $zipEntry.Length
        $entryRel = ConvertTo-SafeRelativePath `
          ($zipEntry.FullName.TrimEnd('/', '\'))
        if ($zipEntry.FullName -match '[/\\]$') { continue }
        # The real pinned payload (python-runtime-3.12.10-1)
        # also carries PAYLOAD.json, README.txt,
        # requirements.lock.txt, licenses\*.txt and .js files
        # inside site-packages (urllib3, yt_dlp). The first
        # validation rejected that exact zip, so any install
        # whose python marker was not current could never
        # update (exit 1, download stage). Docs/licenses are
        # ignored on swap (only python\ + root DLLs land);
        # script extensions stay banned outside the tree, and
        # .bat/.cmd/.ps1/.vbs everywhere.
        if (-not $entryRel -or
            $entryRel -match '\.(bat|cmd|ps1|vbs)$' -or
            (Test-ProtectedPath $entryRel)) {
          throw "Unsafe entry in Python component: $($zipEntry.FullName)"
        }
        $isTree = $entryRel.StartsWith('python/')
        $isRootDll = ($entryRel -notmatch '/' -and $entryRel -match '\.dll$')
        $isDoc = ($entryRel -in @('PAYLOAD.json', 'README.txt',
            'requirements.lock.txt')) -or
          ($entryRel -match '^licenses/[A-Za-z0-9._+\-]+\.(txt|md|rst)$')
        if (-not $isTree -and -not $isRootDll -and -not $isDoc) {
          throw "Unexpected entry in Python component: $($zipEntry.FullName)"
        }
      }
      if ($uncompressed -gt $script:Limits.MaxComponentBytes) {
        throw 'Python component exceeds the extracted size limit.'
      }
    } finally { $archive.Dispose() }
    $componentStage = Join-Path $TempDir 'python-stage'
    [System.IO.Compression.ZipFile]::ExtractToDirectory(
      $zipPath, $componentStage)
    $stagedPython = Join-Path $componentStage 'python'
    $stagedEncodings = Join-Path $stagedPython 'Lib\encodings\__init__.py'
    $stagedStdlibZip = Join-Path $stagedPython 'python312.zip'
    $stagedDlls = @(Get-ChildItem -LiteralPath $stagedPython -Filter 'python3*.dll' -File -ErrorAction SilentlyContinue)
    if ((-not (Test-Path -LiteralPath $stagedEncodings) -and
         -not (Test-Path -LiteralPath $stagedStdlibZip)) -or
        $stagedDlls.Count -eq 0) {
      throw 'Downloaded Python component is incomplete.'
    }
    # Standard library only, same strip the installer applies.
    foreach ($legacy in @('yt_dlp', 'ytmusicapi', 'pykakasi', 'pypinyin',
        'hangul_romanize', 'jaconv', 'unidecode')) {
      Remove-TreeQuiet (Join-Path $componentStage `
        "python\Lib\site-packages\$legacy")
    }
    Set-Content -LiteralPath `
      (Join-Path $componentStage 'python\.payload-sha256') `
      -Value ([string]$component.sha256).ToLowerInvariant() -NoNewline
    # Root runtime DLLs from the zip fill in only where files[]
    # does not already carry the authoritative copy.
    $componentRootDlls = @(Get-ChildItem $componentStage -Filter '*.dll' -File |
      ForEach-Object { $_.Name } |
      Where-Object { -not $seen.ContainsKey($_.ToLowerInvariant()) })
  }

  Set-UpdateWindow 'Aplicando a atualização…' 75 'O aplicativo vai fechar e reabrir sozinho.'
  Write-UpdateResult 'running' 'apply' 'Aplicando a atualização; o aplicativo vai fechar e reabrir sozinho.'
  Close-App

  # Persistent backup + pending marker BEFORE the first mutation.
  $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddHHmmss')
  $backupDir = Join-Path $BackupRoot ("$toVersion-$stamp-" +
    [Guid]::NewGuid().ToString('N').Substring(0, 8))
  $backupFiles = Join-Path $backupDir 'files'
  New-Item -ItemType Directory -Force $backupFiles | Out-Null
  $inventory = @()
  $backupPaths = @($changed | ForEach-Object { $_.relPath }) +
    @($removed) + @($componentRootDlls)
  foreach ($rel in ($backupPaths | Select-Object -Unique)) {
    $target = Join-AppPath $AppDir $rel
    $existed = Test-Path -LiteralPath $target
    $hash = $null
    if ($existed) {
      $saved = Join-AppPath $backupFiles $rel
      New-Item -ItemType Directory -Force (Split-Path $saved -Parent) |
        Out-Null
      Copy-Item -LiteralPath $target -Destination $saved -Force
      $hash = Get-Sha256 $saved
    }
    $inventory += @{ path = $rel; existed = [bool]$existed; sha256 = $hash }
  }
  $hotStateExisted = Test-Path -LiteralPath $HotStatePath
  $hotState = if ($hotStateExisted) {
    Get-Content -LiteralPath $HotStatePath -Raw
  } else { $null }
  $pending = @{
    format         = 1
    appDir         = $AppDir
    toVersion      = $toVersion
    backupDir      = $backupDir
    attempts       = 1
    bootArmed      = $false
    nativeFingerprint = [string]$manifest.nativeFingerprint
    changed        = @($changed | ForEach-Object {
      @{ path = $_.relPath
         sha256 = ([string]$_.sha256).ToLowerInvariant() } })
    startedUtc     = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    inventory      = $inventory
    removed        = @($removed)
    component      = if ($component) {
      @{ name = 'python'; version = [string]$component.version
         sha256 = ([string]$component.sha256).ToLowerInvariant()
         swapped = $false }
    } else { $null }
    hotStateExisted = [bool]$hotStateExisted
    hotState       = $hotState
  }
  Write-JsonFile $PendingPath $pending
  $script:Pending = Read-JsonFile $PendingPath
  $script:SwapStarted = $true
  Write-Log "Backup saved to $backupDir; applying $toVersion."

  try {
    # Stale JS/Python hot copy was built for the old native: move
    # it into the backup (rollback restores it) instead of
    # deleting, and drop staging outright.
    foreach ($name in @('current', 'previous')) {
      $hotDir = Join-Path $HotRoot $name
      if (Test-Path -LiteralPath $hotDir) {
        $savedHot = Join-Path $backupDir "hotupdate\$name"
        New-Item -ItemType Directory -Force (Split-Path $savedHot -Parent) |
          Out-Null
        Move-Item -LiteralPath $hotDir -Destination $savedHot
      }
    }
    Remove-TreeQuiet (Join-Path $HotRoot 'staging')

    if ($component) {
      $pythonDir = Join-Path $AppDir 'python'
      if (Test-Path -LiteralPath $pythonDir) {
        Move-Item -LiteralPath $pythonDir `
          -Destination (Join-Path $backupDir 'python-tree')
      }
      # Mark swapped in the pending file as soon as the old tree
      # is in the backup, so recovery knows to move it back even
      # if this script dies before the new tree lands.
      $script:Pending.component.swapped = $true
      Write-JsonFile $PendingPath $script:Pending
      Move-Item -LiteralPath (Join-Path $componentStage 'python') `
        -Destination $pythonDir
      foreach ($dll in $componentRootDlls) {
        Copy-Item -LiteralPath (Join-Path $componentStage $dll) `
          -Destination (Join-Path $AppDir $dll) -Force
      }
      if (-not (Test-PythonComponentCurrent $component)) {
        throw 'Python component did not verify after the swap.'
      }
    }

    foreach ($rel in $removed) {
      $target = Join-AppPath $AppDir $rel
      if (Test-Path -LiteralPath $target) {
        Remove-Item -LiteralPath $target -Force
      }
      # Prune directories the removal emptied, never the app root.
      $dir = Split-Path $target -Parent
      while ($dir -and $dir.Length -gt $AppDir.Length -and
             (Test-Path -LiteralPath $dir) -and
             @(Get-ChildItem -LiteralPath $dir -Force).Count -eq 0) {
        Remove-Item -LiteralPath $dir -Force
        $dir = Split-Path $dir -Parent
      }
    }

    # Identity files last: an interruption before them leaves the
    # old exe/fingerprint in place for the recovery rollback.
    $ordered = @($changed | Sort-Object {
      if ($_.relPath -in @($ExeName, 'native-fingerprint.json',
            'distribution-manifest.json')) { 1 } else { 0 }
    })
    $applyIndex = 0
    foreach ($file in $ordered) {
      $applyIndex++
      $pct = if ($ordered.Count -gt 0) {
        75 + [int](15 * $applyIndex / $ordered.Count) } else { 90 }
      Set-UpdateWindow 'Aplicando a atualização…' $pct `
        "Arquivo $applyIndex de $($ordered.Count)."
      $target = Join-AppPath $AppDir $file.relPath
      New-Item -ItemType Directory -Force (Split-Path $target -Parent) |
        Out-Null
      Copy-Item -LiteralPath (Join-AppPath $stage $file.relPath) `
        -Destination $target -Force
      if ((Get-Sha256 $target) -ne ([string]$file.sha256).ToLowerInvariant()) {
        throw "Post-apply hash mismatch: $($file.relPath)"
      }
    }
  } catch {
    Write-Log "Apply failed ($($_.Exception.Message)); rolling back."
    Restore-FromPending $script:Pending
    if (-not $NoRestart) { [void](Start-App) }
    throw
  }

  Write-Log "Native update applied: $toVersion (boot confirmation pending)."
  if ($NoRestart) {
    Write-Log ('NoRestart: pending marker + backup kept; the next ' +
      'updater run or -RecoverOnly confirms or rolls back.')
    Write-UpdateResult 'succeeded' 'applied-pending' 'Atualização aplicada; confirmação de abertura pendente.'
    return 0
  }
  # Arm the boot guard, then reopen without asking.
  Arm-BootGuard $script:Pending
  Set-UpdateWindow 'Reabrindo o LomaTunes…' 95
  $proc = Start-App
  if (Wait-BootAck $proc $script:Pending) {
    Complete-ConfirmedUpdate $script:Pending 'ackBoot'
    Set-UpdateWindow 'Atualização concluída.' 100
    Write-UpdateResult 'succeeded' 'done' 'Atualização concluída.'
    Close-UpdateWindow
    return 0
  }
  Write-Log ("Native update $toVersion did not confirm boot within " +
    "$BootTimeoutSeconds s; rolling back to the previous version.")
  Write-FailedMarker $script:Pending
  Restore-FromPending $script:Pending
  [void](Start-App)
  Write-Log 'Rollback complete; previous version reopened.'
  Write-UpdateResult 'failed' 'boot-rollback' 'A nova versão não confirmou a abertura e a anterior foi restaurada.'
  return 1
}

if ($LibraryOnly) { return }
$exitCode = 1
try {
  $exitCode = Invoke-NativeUpdate
  if ($exitCode -ne 0 -and -not $script:ResultTerminal) {
    Write-UpdateResult 'failed' $script:UpdateStage ('A atualização não foi aplicada (etapa ' + $script:UpdateStage + '); o aplicativo continua utilizável nesta versão.')
  }
  if ($exitCode -ne 0) {
    Show-UpdateWindowError 'O aplicativo continua utilizável nesta versão. Você pode tentar de novo em Perfil > Verificar atualizações.'
  }
} catch {
  Write-Log "Native update failed: $($_.Exception.Message)"
  Write-UpdateResult 'failed' $script:UpdateStage ('A atualização falhou (' + $script:UpdateStage + '): ' + $_.Exception.Message + ' O aplicativo continua utilizável nesta versão.')
  # Never leave the user with a closed or half-swapped app: if the
  # swap had started, the pending backup restores the previous
  # version; if only the app was closed, just reopen it.
  try {
    if ($script:SwapStarted -and $script:Pending) {
      Restore-FromPending $script:Pending
      if (-not $NoRestart) { [void](Start-App) }
      Write-Log 'Previous version restored and reopened after failure.'
    } elseif ($script:AppClosed -and -not $NoRestart) {
      [void](Start-App)
      Write-Log 'App reopened after failure (nothing was swapped).'
    }
  } catch {
    Write-Log "Recovery after failure also failed: $($_.Exception.Message)"
  }
  Show-UpdateWindowError ('A atualização falhou (' + $script:UpdateStage + '). O aplicativo continua utilizável nesta versão.')
  $exitCode = 1
} finally {
  Close-UpdateWindow
  if ($script:LockStream) { $script:LockStream.Dispose() }
  Remove-TreeQuiet $TempDir
}
exit $exitCode
