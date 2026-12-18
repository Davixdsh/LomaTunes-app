param(
  [Parameter(Mandatory = $true)][string]$Url,
  [Parameter(Mandatory = $true)][string]$Sha256,
  [Parameter(Mandatory = $true)][string]$Destination
)
# .NET APIs only: module cmdlets such as Get-FileHash and
# Expand-Archive are not guaranteed to load in the Windows
# PowerShell 5.1 host the NSIS installer invokes.
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$zip = Join-Path $env:TEMP 'lomatunes-python-payload.zip'
$client = New-Object System.Net.WebClient
try {
  $client.DownloadFile($Url, $zip)
} finally {
  $client.Dispose()
}
$stream = [System.IO.File]::OpenRead($zip)
try {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hash = ([System.BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
} finally {
  $stream.Dispose()
}
if ($hash -ne $Sha256.ToLowerInvariant()) {
  throw "Python payload SHA-256 mismatch: $hash"
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::ExtractToDirectory($zip, $Destination)
