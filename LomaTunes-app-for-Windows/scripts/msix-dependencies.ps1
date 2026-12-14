# Selects the dependency packages to pass to Add-AppxPackage for the
# x64 LomaTunes MSIX.
#
# The packaging output's Dependencies folder contains BOTH x86 and x64
# variants of the same framework packages (for example
# Microsoft.WindowsAppRuntime.1.8 ..._x86__... and ..._x64__...).
# Passing every file makes Add-AppxPackage fail with 0x80073CF9
# ("the same package ... is specified multiple times"), because the
# package identity name repeats across architectures.
#
# Rules:
# - keep only x64 and architecture-neutral packages;
# - never keep x86/arm/arm64 variants;
# - de-duplicate by package identity (name + architecture), keeping the
#   highest version when several are present;
# - fail clearly when no usable dependency remains.
function Get-MsixDependencyInfo {
  param([Parameter(Mandatory)][string]$Path)
  $name = [System.IO.Path]::GetFileNameWithoutExtension($Path)
  $parts = $name -split '_'
  # Appx file names: Name_Version_Architecture[_ResourceId]_PublisherId
  # (resource packages use ..._neutral_split.scale-100_...).
  # Real packaging output puts the architecture in the FOLDER:
  # Dependencies\x64\Microsoft.WindowsAppRuntime.1.8.msix,
  # Dependencies\x86\..., Dependencies\ARM64\..., Dependencies\win32\...
  # File names there carry no architecture token, so the folder wins;
  # the file-name token is the fallback for flat layouts.
  $arch = $null
  $segments = $Path -split '[\\/]'
  for ($i = 0; $i -lt $segments.Count - 1; $i++) {
    if ($segments[$i] -eq 'Dependencies') {
      $folder = $segments[$i + 1].ToLowerInvariant()
      if ($folder -in @('x64', 'x86', 'arm', 'arm64', 'neutral')) { $arch = $folder }
      elseif ($folder -eq 'win32') { $arch = 'x86' }
      break
    }
  }
  if (-not $arch) {
    foreach ($part in $parts) {
      if ($part -in @('x64', 'x86', 'arm', 'arm64', 'neutral')) { $arch = $part; break }
    }
  }
  $version = $null
  if ($parts.Count -ge 2) {
    try { $version = [version]$parts[1] } catch { $version = $null }
  }
  [pscustomobject]@{
    Path    = $Path
    # Flat appx names are Name_Version_Arch_Publisher; the folder layout
    # uses plain names (Microsoft.VCLibs.x64.14.00.Desktop), whose whole
    # base name is the identity for de-duplication.
    Name    = if ($name -match '_') { $parts[0] } else { $name }
    Version = $version
    Arch    = $arch
  }
}

function Select-MsixDependencies {
  param([Parameter(Mandatory)][AllowEmptyCollection()][string[]]$Files)
  $usable = @()
  foreach ($file in $Files) {
    $info = Get-MsixDependencyInfo $file
    if ($info.Arch -eq 'x64' -or $info.Arch -eq 'neutral') { $usable += $info }
  }
  if ($usable.Count -eq 0) {
    throw 'No x64 or architecture-neutral MSIX dependency packages found; refusing to install without the required dependencies.'
  }
  $selected = @()
  foreach ($group in ($usable | Group-Object { "$($_.Name)|$($_.Arch)" })) {
    $best = $group.Group | Sort-Object Version, Path -Descending | Select-Object -First 1
    $selected += $best
  }
  @($selected | Sort-Object Name, Arch | ForEach-Object Path)
}
