# Download the official Microsoft prerequisite installers that
# LomaTunes-Setup-<version>.exe embeds, so end users never download anything extra:
#   - Windows App SDK Runtime 1.8 x64 (framework-dependent deployment;
#     the app initializes it through the Bootstrapper API)
# The Visual C++ runtime DLLs ship app-locally beside LomaTunes.exe
# (see prepare-distribution.ps1), so no system-wide VC++ install.
#   - Microsoft Edge WebView2 Runtime Evergreen Bootstrapper (system
#     Chromium for the optional YouTube Music web-session login
#     window; the runtime itself is Microsoft's, never packaged
#     Chromium of our own)
#
# Every download must carry a valid Microsoft Authenticode signature;
# SHA-256 and file version are recorded for the build summary. The
# binaries land in installer\prereqs\ (gitignored, never committed).
[CmdletBinding()]
param(
  [string]$DestinationDir = (Join-Path $PSScriptRoot '..\installer\prereqs')
)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force $DestinationDir | Out-Null

$prereqs = @(
  @{
    Name = 'windowsappruntimeinstall-x64.exe'
    Url  = 'https://aka.ms/windowsappsdk/1.8/latest/windowsappruntimeinstall-x64.exe'
  },
  @{
    Name = 'MicrosoftEdgeWebview2Setup.exe'
    Url  = 'https://go.microsoft.com/fwlink/p/?LinkId=2124703'
  }
)

foreach ($p in $prereqs) {
  $dest = Join-Path $DestinationDir $p.Name
  if (Test-Path $dest) {
    # Restored from the Actions cache; the Authenticode check below
    # still runs, so a stale or tampered file never ships.
    Write-Host "Reusing cached $($p.Name)"
  } else {
    Write-Host "Downloading $($p.Url)"
    Invoke-WebRequest -Uri $p.Url -OutFile $dest
  }
  $sig = Get-AuthenticodeSignature $dest
  Write-Host "$($p.Name): signature $($sig.Status) $($sig.SignerCertificate.Subject)"
  if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'Microsoft Corporation') {
    throw "Prerequisite $($p.Name) is not validly signed by Microsoft: $($sig.Status) $($sig.SignerCertificate.Subject)"
  }
  $version = (Get-Item $dest).VersionInfo.FileVersion
  $hash = (Get-FileHash $dest -Algorithm SHA256).Hash
  Write-Host "$($p.Name): version $version SHA256 $hash"
  if ($env:GITHUB_STEP_SUMMARY) {
    "Prerequisite $($p.Name): version $version, SHA256 $hash" >> $env:GITHUB_STEP_SUMMARY
  }
}
