# Prepares the embedded CPython runtime for the Windows package.
# Run on Windows (or CI windows-latest) BEFORE building the .sln.
# The embeddable distribution has no pip: dependencies are installed into
# Lib/site-packages here, at build time, exactly as the spec requires.
param(
  [string]$PythonVersion = "3.12.10",
  [string]$OutDir = "$PSScriptRoot\..\runtime\python"
)
$ErrorActionPreference = "Stop"
$zip = "python-$PythonVersion-embed-amd64.zip"
$url = "https://www.python.org/ftp/python/$PythonVersion/$zip"
New-Item -ItemType Directory -Force $OutDir | Out-Null
Invoke-WebRequest $url -OutFile "$env:TEMP\$zip"
Expand-Archive "$env:TEMP\$zip" -DestinationPath $OutDir -Force
# Enable site-packages in the embeddable ._pth (uncomment import site).
$pth = Get-ChildItem $OutDir -Filter "python*._pth" | Select-Object -First 1
(Get-Content $pth.FullName) -replace '^#import site', 'import site' |
  Set-Content $pth.FullName
Add-Content $pth.FullName "Lib\site-packages"
# Dependencies: same pins as Android (python/requirements.txt), win_amd64.
$req = "$PSScriptRoot\..\..\LomaTunes-app-for-Android\python\requirements.txt"
python -m pip install --target "$OutDir\Lib\site-packages" -r $req
# Shared Python package: copied at build time, never duplicated in git.
Copy-Item "$PSScriptRoot\..\..\LomaTunes-app-for-Android\python" `
  "$PSScriptRoot\..\runtime\python-app" -Recurse -Force
Write-Host "Embedded CPython $PythonVersion ready in $OutDir"
