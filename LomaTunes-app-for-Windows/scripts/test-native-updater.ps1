# Native updater gates (Davi video 2026-12-29: 0.4.85Testing ->
# 0.4.94Testing by button died on a PowerShell parse error in the
# installed script, in a visible console, leaving the pop-up
# stuck). Run with Windows PowerShell 5.1 (powershell.exe), the
# interpreter the installed app actually launches -- pwsh 7
# parses shapes 5.1 rejects, so it proves nothing here.
#
# Modes:
#   ParseAndUnit  Parser::ParseFile over every shipped .ps1
#                 (parse only, nothing executes) + behavioral
#                 Test-PythonComponentCurrent cases.
#   Transition    Seed an installed 0.4.85Testing-shaped app
#                 folder from the built dist, run the shipped
#                 updater script against the just-published
#                 payload (the button/pop-up path, not the
#                 bootstrapper), assert the swap landed and the
#                 result channel says succeeded; then a seeded
#                 failure (missing branch) must exit nonzero,
#                 write a failed result and leave files intact.
[CmdletBinding()]
param(
  [ValidateSet('ParseAndUnit', 'Transition')]
  [string]$Mode = 'ParseAndUnit',
  [string]$DistDir = '',
  [string]$DeliveryVersion = ''
)
$ErrorActionPreference = 'Stop'
$winRoot = Split-Path $PSScriptRoot -Parent

function Assert-True([bool]$Condition, [string]$Message) {
  if (-not $Condition) { throw "ASSERT: $Message" }
}

if ($Mode -eq 'ParseAndUnit') {
  $scripts = @()
  foreach ($dir in @('installer', 'scripts', 'tools')) {
    $scripts += @(Get-ChildItem (Join-Path $winRoot $dir) -Filter '*.ps1' -File)
  }
  Assert-True ($scripts.Count -gt 0) 'no .ps1 files found to parse'
  foreach ($script in $scripts) {
    $tokens = $null
    $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile(
      $script.FullName, [ref]$tokens, [ref]$errors)
    if ($errors -and $errors.Count -gt 0) {
      $detail = ($errors | ForEach-Object {
        "$($_.Extent.StartLineNumber): $($_.Message)"
      }) -join '; '
      throw "PowerShell parse error in $($script.Name): $detail"
    }
    Write-Host "Parse OK (5.1): $($script.Name)"
  }

  # Behavioral: Test-PythonComponentCurrent against a seeded tree.
  $tmp = Join-Path $env:TEMP ("lomatunes-updater-unit-" +
    [Guid]::NewGuid().ToString('N'))
  $appDir = Join-Path $tmp 'app'
  $dataDir = Join-Path $tmp 'data'
  New-Item -ItemType Directory -Force $appDir, $dataDir | Out-Null
  Set-Content -LiteralPath (Join-Path $appDir 'LomaTunesTesting.exe') `
    -Value 'seed' -NoNewline
  $updater = Join-Path $winRoot 'installer\LomaTunes-NativeUpdate.ps1'
  . $updater -AppDir $appDir -DataRoot $dataDir -LibraryOnly
  $component = [pscustomobject]@{ sha256 = ('a' * 64) }
  Assert-True (-not (Test-PythonComponentCurrent $component)) `
    'missing python tree is not current'
  $pythonDir = Join-Path $appDir 'python'
  $encodingsDir = Join-Path $pythonDir 'Lib\encodings'
  New-Item -ItemType Directory -Force $encodingsDir | Out-Null
  Set-Content -LiteralPath (Join-Path $pythonDir '.payload-sha256') `
    -Value ('a' * 64) -NoNewline
  Set-Content -LiteralPath (Join-Path $encodingsDir '__init__.py') `
    -Value '' -NoNewline
  Assert-True (-not (Test-PythonComponentCurrent $component)) `
    'tree without python3*.dll is not current'
  Set-Content -LiteralPath (Join-Path $pythonDir 'python312.dll') `
    -Value 'seed' -NoNewline
  Assert-True (Test-PythonComponentCurrent $component) `
    'marker + encodings + dll is current'
  $other = [pscustomobject]@{ sha256 = ('b' * 64) }
  Assert-True (-not (Test-PythonComponentCurrent $other)) `
    'different pinned hash is not current'
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  # Reopen must be verified, not assumed (Davi 2026-12-30:
  # updater closed the app and it never reopened).
  $updaterSource = Get-Content -LiteralPath $updater -Raw
  Assert-True ($updaterSource -match 'MainWindowHandle') `
    'Start-App verifies a main window before claiming reopen'
  Assert-True ($updaterSource -match 'Could not reopen the app') `
    'Start-App fails honestly when the app does not reopen'
  Write-Host 'Test-PythonComponentCurrent behavioral cases OK'
  exit 0
}

# Transition mode.
if (-not $DistDir -or -not (Test-Path -LiteralPath $DistDir)) {
  throw "Transition: dist missing: $DistDir"
}
if ($DeliveryVersion -notmatch '^[0-9]+\.[0-9]+\.[0-9]+Testing$') {
  throw "Transition: bad delivery version: $DeliveryVersion"
}
$manifestUrl = 'https://raw.githubusercontent.com/' +
  'Davixdsh/LomaTunes-app/nativeupdate-testing/native-manifest.json'
$manifest = Invoke-RestMethod -Uri $manifestUrl -UseBasicParsing
Assert-True ($manifest.versionDisplay -eq $DeliveryVersion) `
  "published manifest $($manifest.versionDisplay) != $DeliveryVersion"

function New-SeededOldInstall([string]$Root, [switch]$PythonCurrent) {
  $appDir = Join-Path $Root 'app'
  $dataDir = Join-Path $Root 'data'
  New-Item -ItemType Directory -Force $appDir, $dataDir | Out-Null
  Copy-Item (Join-Path $DistDir '*') $appDir -Recurse -Force
  # Shape it as the previous install Davi had: identity naming
  # 0.4.85Testing and a bundle that differs from the payload, so
  # the updater must really download + swap by difference.
  $identityPath = Join-Path $appDir 'native-fingerprint.json'
  $identity = Get-Content -LiteralPath $identityPath -Raw | ConvertFrom-Json
  $identity.versionDisplay = '0.4.95Testing'
  $identity | ConvertTo-Json -Depth 4 |
    Set-Content -LiteralPath $identityPath -Encoding utf8
  Add-Content -LiteralPath (Join-Path $appDir 'Bundle\index.windows.bundle') `
    -Value "`n// seeded 0.4.95Testing bundle" -Encoding utf8
  # CPython marker deliberately NOT current in the happy seed:
  # the updater must download and validate the real pinned
  # component zip (PAYLOAD.json/licenses/.js inside), the path
  # that always exited 1 before. The failure seed flips the
  # marker back to current below via -PythonCurrent.
  $pythonDir = Join-Path $appDir 'python'
  $encodingsDir = Join-Path $pythonDir 'Lib\encodings'
  New-Item -ItemType Directory -Force $encodingsDir | Out-Null
  $component = @($manifest.components)[0]
  $markerValue = if ($PythonCurrent) {
    ([string]$component.sha256).ToLowerInvariant()
  } else { '0' * 64 }
  Set-Content -LiteralPath (Join-Path $pythonDir '.payload-sha256') `
    -Value $markerValue -NoNewline
  Set-Content -LiteralPath (Join-Path $encodingsDir '__init__.py') `
    -Value '' -NoNewline
  Set-Content -LiteralPath (Join-Path $pythonDir 'python312.dll') `
    -Value 'seed' -NoNewline
  return @{ AppDir = $appDir; DataDir = $dataDir }
}

$tmp = Join-Path $env:TEMP ("lomatunes-updater-transition-" +
  [Guid]::NewGuid().ToString('N'))
try {
  # Happy path: 0.4.85Testing install -> published delivery via
  # the shipped script, hidden, exactly as the button launches it.
  $seed = New-SeededOldInstall (Join-Path $tmp 'ok')
  $script = Join-Path $seed.AppDir 'LomaTunes-NativeUpdate.ps1'
  $proc = Start-Process powershell.exe -Wait -PassThru `
    -WindowStyle Hidden -ArgumentList @(
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-ExecutionPolicy', 'Bypass', '-File', $script,
      '-AppDir', $seed.AppDir, '-DataRoot', $seed.DataDir,
      '-ResultId', 'ci-transition', '-NoRestart')
  Assert-True ($proc.ExitCode -eq 0) `
    "transition updater exit $($proc.ExitCode); log: $(Get-Content (Join-Path $seed.DataDir 'logs\native-update.log') -Raw -ErrorAction SilentlyContinue)"
  $identity = Get-Content -LiteralPath `
    (Join-Path $seed.AppDir 'native-fingerprint.json') -Raw |
    ConvertFrom-Json
  Assert-True ($identity.versionDisplay -eq $DeliveryVersion) `
    "identity after transition $($identity.versionDisplay) != $DeliveryVersion"
  $result = Get-Content -LiteralPath `
    (Join-Path $seed.DataDir 'native-update-result.json') -Raw |
    ConvertFrom-Json
  Assert-True ($result.resultId -eq 'ci-transition' -and
    $result.state -eq 'succeeded') `
    "transition result channel: $($result.state)/$($result.stage)"
  Assert-True (Test-Path -LiteralPath `
    (Join-Path $seed.DataDir 'update-pending.json')) `
    'pending marker kept for boot confirmation'
  Write-Host "Transition 0.4.95Testing -> $DeliveryVersion by updater script OK"

  # Failure path: missing payload branch must fail honestly --
  # nonzero exit, failed result for this run, files untouched.
  $seed = New-SeededOldInstall (Join-Path $tmp 'fail') -PythonCurrent
  $bundlePath = Join-Path $seed.AppDir 'Bundle\index.windows.bundle'
  $bundleHash = (Get-FileHash $bundlePath -Algorithm SHA256).Hash
  $script = Join-Path $seed.AppDir 'LomaTunes-NativeUpdate.ps1'
  $proc = Start-Process powershell.exe -Wait -PassThru `
    -WindowStyle Hidden -ArgumentList @(
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-ExecutionPolicy', 'Bypass', '-File', $script,
      '-AppDir', $seed.AppDir, '-DataRoot', $seed.DataDir,
      '-Branch', 'nativeupdate-does-not-exist',
      '-ResultId', 'ci-failure', '-NoRestart')
  Assert-True ($proc.ExitCode -ne 0) 'failure simulation must exit nonzero'
  $result = Get-Content -LiteralPath `
    (Join-Path $seed.DataDir 'native-update-result.json') -Raw |
    ConvertFrom-Json
  Assert-True ($result.resultId -eq 'ci-failure' -and
    $result.state -eq 'failed' -and $result.message -and
    $result.stage -and $result.stage -ne 'starting') `
    "failure result channel: $($result.state)/$($result.stage)"
  Assert-True ((Get-FileHash $bundlePath -Algorithm SHA256).Hash -eq
    $bundleHash) 'failed update left installed files untouched'
  Write-Host 'Transition failure simulation OK (honest failed result)'
} finally {
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
exit 0
