# Close every process holding the install folder before the
# swap (Davi 2026-12-30: app already closed, installer still
# said "close the app and retry" -- a leftover updater
# PowerShell / WebView2 child held the folder). Scoped: only
# processes whose exe lives under -InstallDir, or whose command
# line names the updater script for this install. Prints the
# names it closed; exits 1 naming what still holds the folder.
[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$InstallDir)
$ErrorActionPreference = 'SilentlyContinue'
$root = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\') + '\'
function Get-Holders {
  @(Get-CimInstance Win32_Process | Where-Object {
    $_.ProcessId -ne $PID -and (
      ($_.ExecutablePath -and
        $_.ExecutablePath.StartsWith($root,
          [StringComparison]::OrdinalIgnoreCase)) -or
      ($_.CommandLine -and
        $_.CommandLine -match 'LomaTunes-NativeUpdate' -and
        $_.CommandLine.IndexOf($InstallDir,
          [StringComparison]::OrdinalIgnoreCase) -ge 0))
  })
}
for ($attempt = 1; $attempt -le 20; $attempt++) {
  $holders = Get-Holders
  if ($holders.Count -eq 0) { exit 0 }
  foreach ($holder in $holders) {
    Write-Output "Fechando processo que segurava a pasta: $($holder.Name) (pid $($holder.ProcessId))"
    Stop-Process -Id $holder.ProcessId -Force
  }
  Start-Sleep -Milliseconds 250
}
$remaining = Get-Holders
if ($remaining.Count -gt 0) {
  $names = ($remaining | ForEach-Object {
    "$($_.Name) (pid $($_.ProcessId))" }) -join ', '
  Write-Output "Processos ainda segurando a pasta de instalação: $names"
  exit 1
}
exit 0
