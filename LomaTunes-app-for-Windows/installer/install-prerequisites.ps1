param(
  [Parameter(Mandatory = $true)][ValidateSet('online', 'offline')][string]$Mode,
  [Parameter(Mandatory = $true)][string]$Destination,
  [string]$PythonUrl = '',
  [string]$PythonSha256 = '',
  [string]$OfflineRuntimeInstaller = ''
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

if ($Mode -eq 'online') {
  $marker = Join-Path $Destination 'python\.payload-sha256'
  $current = (Test-Path $marker) -and
    ((Get-Content $marker -Raw).Trim().ToLowerInvariant() -eq $PythonSha256.ToLowerInvariant()) -and
    (Test-Path (Join-Path $Destination 'python\python312.dll'))
  if (-not $current) {
    $pythonDir = Join-Path $Destination 'python'
    if (Test-Path $pythonDir) { Remove-Item $pythonDir -Recurse -Force }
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
    Copy-Item (Join-Path $staging '*') $Destination -Recurse -Force
    Remove-Item $staging -Recurse -Force
    if (-not (Test-Path (Join-Path $Destination 'python\python312.dll'))) {
      throw 'Downloaded Python components are incomplete.'
    }
    Set-Content -Path $marker -Value $PythonSha256.ToLowerInvariant() -NoNewline
  }
}
Remove-LegacyPythonPackages
Copy-PythonDlls

try { Stop-Transcript | Out-Null } catch {}
