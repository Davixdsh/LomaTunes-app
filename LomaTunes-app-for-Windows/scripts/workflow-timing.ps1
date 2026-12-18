# Real elapsed-time marks for the Windows workflow.
# Usage:
#   workflow-timing.ps1 mark <label>
#   workflow-timing.ps1 report
# Marks are appended as "<label>\t<epoch-ms>" to a file in RUNNER_TEMP;
# report prints each phase duration and appends a table to
# GITHUB_STEP_SUMMARY when available. Nothing here estimates durations:
# every number is the difference between two recorded marks.
param(
  [Parameter(Mandatory)][ValidateSet('mark', 'report')][string]$Action,
  [string]$Label = ''
)
$ErrorActionPreference = 'Stop'
$base = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { $env:TEMP }
$file = Join-Path $base 'lomatunes-timings.tsv'

function Format-Duration([long]$ms) {
  $span = [TimeSpan]::FromMilliseconds($ms)
  '{0:00}:{1:00}:{2:00}' -f [math]::Floor($span.TotalHours), $span.Minutes, $span.Seconds
}

if ($Action -eq 'mark') {
  if (-not $Label) { throw 'mark requires a label' }
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  Add-Content -Path $file -Value "$Label`t$now"
  Write-Host "timing mark: $Label"
  exit 0
}

if (-not (Test-Path $file)) { Write-Host 'No timing marks recorded.'; exit 0 }
$marks = [ordered]@{}
foreach ($line in Get-Content $file) {
  $parts = $line -split "`t"
  if ($parts.Count -eq 2 -and -not $marks.Contains($parts[0])) {
    $marks[$parts[0]] = [long]$parts[1]
  }
}
$phases = @(
  @('Cache restore (npm/CPython/pip/NuGet)', 'cache_restore_start', 'cache_restore_end'),
  @('Downloads and dependency preparation (npm ci + CPython)', 'cache_restore_end', 'deps_prep_end'),
  @('Codegen/autolink/tests/bundle', 'deps_prep_end', 'prebuild_end'),
  @('Native Release build (MSBuild, includes NuGet restore)', 'msbuild_start', 'msbuild_end'),
  @('Distribution folder preparation', 'msbuild_end', 'distribution_end'),
  @('Inno Setup installer build', 'distribution_end', 'installer_end'),
  @('Install test', 'installer_end', 'install_end'),
  @('Launch test', 'install_end', 'launch_end'),
  @('Uninstall test', 'launch_end', 'uninstall_end'),
  @('Reinstall + second uninstall test', 'uninstall_end', 'reinstall_end'),
  @('Release publication', 'reinstall_end', 'publish_end')
)
$lines = @('## Build timing (measured)', '', '| Phase | Duration |', '|---|---:|')
foreach ($phase in $phases) {
  if ($marks.Contains($phase[1]) -and $marks.Contains($phase[2])) {
    $duration = Format-Duration ($marks[$phase[2]] - $marks[$phase[1]])
    $lines += "| $($phase[0]) | $duration |"
    Write-Host "$($phase[0]): $duration"
  }
}
if ($marks.Contains('workflow_start')) {
  $total = Format-Duration ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $marks['workflow_start'])
  $lines += "| **Total workflow until this report** | **$total** |"
  Write-Host "Total workflow until this report: $total"
}
$lines += ''
$lines += 'Cache hits: npm=' + $env:CACHE_HIT_NPM + ', cpython=' + $env:CACHE_HIT_CPYTHON +
  ', pip=' + $env:CACHE_HIT_PIP + ', nuget=' + $env:CACHE_HIT_NUGET +
  ' (true = restored without downloading).'
if ($env:GITHUB_STEP_SUMMARY) {
  Add-Content -Path $env:GITHUB_STEP_SUMMARY -Value ($lines -join "`n")
}
