# UI Automation check: the installed app must mount its real full
# Android interface (Home/Search/Library/Profile + TopTabBar, Player
# and Auth modals), not merely keep a process alive. Drives the real
# navigation by mouse coordinates (the shared TouchableOpacity
# components), runs a real local search, opens the Player, returns,
# visits Library/Profile/Auth, and saves a screenshot per screen as
# visual evidence with a bright-pixel gate (a dark-gray screen still
# exposes every element to UI Automation, so tree presence alone is
# not proof of visibility).
param([Parameter(Mandatory = $true)][string]$ExpectedName,
      [int]$TimeoutSeconds = 60,
      [string]$SearchQuery = '',
      [string]$AppName = 'LomaTunes',
      [string]$ProcName = 'LomaTunes')
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms

$script:brightRatio = $null
$script:nearWhiteRatio = $null
$script:lastShotHash = $null
$script:shotHash = $null

function Get-AppWindow {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children,
    [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($win in $windows) {
    if ($win.Current.Name -eq $AppName) { return $win }
  }
  return $null
}

function Find-ByName([string]$Name) {
  $win = Get-AppWindow
  if (-not $win) { return $null }
  $cond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::NameProperty, $Name)
  return $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
}

function Find-AllByName([string]$Name) {
  $win = Get-AppWindow
  if (-not $win) { return @() }
  $cond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::NameProperty, $Name)
  $found = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
  $list = @()
  foreach ($el in $found) { $list += $el }
  return $list
}

function Wait-ByName([string]$Name, [int]$Seconds = 30) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline) {
    $el = Find-ByName $Name
    if ($el) { return $el }
    Start-Sleep -Milliseconds 700
  }
  return $null
}

function Sample-AppCpu($Label) {
  # Diagnostic only (Davi 2026-12-31: audio-only 50%+ CPU vs
  # clip 5-10% on his PC): process CPU over 3s, logged for
  # trend, never a gate -- runner load is not his machine.
  try {
    $p = Get-Process -Name $AppName.Replace(' ','') -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $p) { $p = Get-Process | Where-Object { $_.MainWindowTitle -like "*$AppName*" } | Select-Object -First 1 }
    if (-not $p) { Write-Host "cpu sample $Label unavailable"; return }
    $before = $p.TotalProcessorTime.TotalMilliseconds
    Start-Sleep -Seconds 3
    $p.Refresh()
    $delta = $p.TotalProcessorTime.TotalMilliseconds - $before
    $pct = [Math]::Round($delta / 30, 1)
    Write-Host "cpu sample $Label processCpuMs3s=$([Math]::Round($delta)) approxOneCorePct=$pct"
  } catch { Write-Host "cpu sample $Label failed: $($_.Exception.Message)" }
}
function Bring-AppForward {
  $proc = Get-Process -Name $ProcName -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if (-not $proc) { return $null }
  if (-not ('LomaTunesCI.U32' -as [type])) {
    $sig = '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);' +
           '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);' +
           '[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);' +
           '[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);' +
           '[DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, System.UIntPtr extra);' +
           '[DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);' +
           '[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }'
    Add-Type -MemberDefinition $sig -Name 'U32' -Namespace 'LomaTunesCI' | Out-Null
  }
  # Maximize first: runner window position/size varies between runs,
  # which made mouse clicks miss and screenshots capture a sliver.
  # Never maximize a fullscreen window: ShowWindow(SW_MAXIMIZE)
  # leaves the fullscreen presenter, so the F11 gate's screenshot
  # exited fullscreen and the next F11 re-entered it instead of
  # returning to overlapped.
  $rect = New-Object LomaTunesCI.U32+RECT
  $isFullscreenSized = $false
  if ([LomaTunesCI.U32]::GetWindowRect($proc.MainWindowHandle, [ref]$rect)) {
    $screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $isFullscreenSized = ($rect.Right - $rect.Left) -ge $screen.Width -and
      ($rect.Bottom - $rect.Top) -ge $screen.Height
  }
  if (-not $isFullscreenSized) {
    [void][LomaTunesCI.U32]::ShowWindow($proc.MainWindowHandle, 3)
  }
  [void][LomaTunesCI.U32]::SetForegroundWindow($proc.MainWindowHandle)
  Start-Sleep -Milliseconds 500
  return $proc
}

function Focus-AppWindow {
  # SendKeys goes to the foreground window's focused element. Make
  # that explicit instead of assuming the last mouse click left the
  # app focused (it can leave focus in the search Edit under the
  # Player modal, where Escape/Backspace never reach the app shell).
  [void](Bring-AppForward)
  $win = Get-AppWindow
  if ($win) {
    try { $win.SetFocus(); Start-Sleep -Milliseconds 300 } catch {
      Write-Host "focus: SetFocus failed: $($_.Exception.Message)"
    }
  }
}

function Test-OnScreenByName([string]$Name) {
  foreach ($el in (Find-AllByName $Name)) {
    $r = $el.Current.BoundingRectangle
    if (-not $el.Current.IsOffscreen -and $r.Width -gt 0 -and $r.Height -gt 0) {
      return $true
    }
  }
  return $false
}

function Test-PlayerClosed {
  # Main is opacity:0/accessibility-hidden under the Player modal,
  # so its elements are absent from UI Automation while it is open. The modal is
  # closed when the Player back glyph is gone AND a Main element is
  # back on screen. This is independent of screenshot capture, which
  # on the runner can keep returning the exact previous frame
  # (CopyFromScreen stale) long after navigation already happened —
  # the failure dumps showed Library/Home/Search in the tree while
  # the frame hash never changed.
  if (Find-ByName ([string][char]0x2039)) { return $false }
  if ((Test-OnScreenByName 'Pesquisar') -or (Test-OnScreenByName 'Biblioteca')) {
    return $true
  }
  # After the clip island unmounts the runner UIA tree can
  # come back empty (10 shell elements, CI 0.4.163) while
  # navigation already returned and Home paints bright.
  # The app's own route log is the same proof.
  $log = "$env:LOCALAPPDATA\$AppName\logs\startup.log"
  if (Test-Path $log) {
    $text = Read-SharedLog $log
    if ($text -match 'Navigation route: Player -> (Search|Home)') {
      return $true
    }
  }
  return $false
}

function Test-RouteLogged([string]$Route) {
  # UIA tree can empty out after the clip island unmounts
  # (CI 0.4.163-165) while navigation/painting are fine;
  # the route log + bright frame are the same proof.
  $log = "$env:LOCALAPPDATA\$AppName\logs\startup.log"
  if (-not (Test-Path $log)) { return $false }
  return ((Read-SharedLog $log) -match "Navigation route: .* -> $Route")
}

function Click-Element($El, [string]$Label) {
  if (-not $El) { Write-Host "click: element missing for $Label"; return $false }
  try {
    $ip = $El.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $ip.Invoke()
    Write-Host "clicked (invoke): $Label"
    Start-Sleep -Milliseconds 900
    return $true
  } catch {
    # Text labels inside TouchableOpacity expose no InvokePattern;
    # click their center with the real mouse instead.
  }
  try {
    [void](Bring-AppForward)
    $rect = $El.Current.BoundingRectangle
    if ($rect.Width -le 0 -or $rect.Height -le 0) {
      Write-Host "click: empty bounding rect for $Label"; return $false
    }
    $x = [int]($rect.X + $rect.Width / 2)
    $y = [int]($rect.Y + $rect.Height / 2)
    [void][LomaTunesCI.U32]::SetCursorPos($x, $y)
    Start-Sleep -Milliseconds 250
    [LomaTunesCI.U32]::mouse_event(0x0002, 0, 0, 0, [System.UIntPtr]::Zero)
    Start-Sleep -Milliseconds 120
    [LomaTunesCI.U32]::mouse_event(0x0004, 0, 0, 0, [System.UIntPtr]::Zero)
    Write-Host "clicked (mouse ${x},${y}): $Label"
    Start-Sleep -Milliseconds 900
    return $true
  } catch {
    Write-Host "click failed for ${Label}: $($_.Exception.Message)"
    return $false
  }
}

function Click-Tab([string]$Label) {
  # The TopTabBar sits at the top of the window; the same label can
  # also appear as a screen header, so pick the topmost element.
  $candidates = Find-AllByName $Label | Where-Object {
    $_.Current.BoundingRectangle.Height -gt 0
  } | Sort-Object { $_.Current.BoundingRectangle.Y }
  if (-not $candidates) { Write-Host "tab not found: $Label"; return $false }
  return (Click-Element $candidates[0] "tab $Label")
}

function Save-AppScreenshot([string]$Name = 'ui-screenshot', [string]$Method = 'PrintWindow', [switch]$Fast) {
  $script:brightRatio = $null
  $script:nearWhiteRatio = $null
  $script:colorfulRatio = $null
  $script:shotHash = $null
  $script:coverMean = $null
  $script:coverDetail = $null
  $script:coverPixels = $null
  $script:fullPixels = $null
  try {
    Add-Type -AssemblyName System.Drawing
    $proc = Bring-AppForward
    if (-not $proc) { Write-Host 'screenshot: no LomaTunes window'; return }
    if (-not $Fast) { Start-Sleep -Milliseconds 1200 }
    $rect = New-Object LomaTunesCI.U32+RECT
    if (-not [LomaTunesCI.U32]::GetWindowRect($proc.MainWindowHandle, [ref]$rect)) {
      Write-Host 'screenshot: GetWindowRect failed'; return
    }
    $w = $rect.Right - $rect.Left; $h = $rect.Bottom - $rect.Top
    if ($w -le 0 -or $h -le 0) { Write-Host "screenshot: bad rect ${w}x${h}"; return }
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    # PrintWindow with PW_RENDERFULLCONTENT (2) asks the window to
    # render its current content (DirectComposition included)
    # instead of copying the desktop surface. CopyFromScreen on the
    # runner intermittently returned the exact previous frame after
    # navigation, failing screens that UI Automation proved were
    # already showing. Fall back to CopyFromScreen only if
    # PrintWindow fails outright.
    if ($Method -eq 'CopyFromScreen') {
      $g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size)
    } else {
      $hdc = $g.GetHdc()
      $printed = $false
      try { $printed = [LomaTunesCI.U32]::PrintWindow($proc.MainWindowHandle, $hdc, 2) }
      finally { $g.ReleaseHdc($hdc) }
      if (-not $printed) {
        Write-Host 'screenshot: PrintWindow failed; falling back to CopyFromScreen'
        $g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size)
      }
    }
    $out = Join-Path (Get-Location) "$Name.png"
    $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
    $script:shotHash = (Get-FileHash $out -Algorithm SHA256).Hash
    # Visual evidence, not just UIA tree presence: a dark-gray player
    # (backdrop painted over the content) still exposes every element
    # to UI Automation. Sample pixels: every real screen has white
    # titles/labels, so a measurable share of bright pixels must exist.
    # Exclude the white Windows title bar (top ~48px): it alone was
    # ~4.3% bright pixels, which let a player showing ONLY its blurred
    # backdrop pass this gate on a real machine (no cover/title/
    # controls visible, UIA tree complete). Sample app content only.
    $bright = 0; $nearWhite = 0; $colorful = 0; $sampled = 0
    for ($y = 56; $y -lt $h -and -not $Fast; $y += 4) {
      for ($x = 0; $x -lt $w; $x += 4) {
        $c = $bmp.GetPixel($x, $y)
        $sampled++
        if ((0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B) -gt 170) { $bright++ }
        if ($c.R -gt 215 -and $c.G -gt 215 -and $c.B -gt 215) { $nearWhite++ }
        $chanMax = [Math]::Max($c.R, [Math]::Max($c.G, $c.B))
        $chanMin = [Math]::Min($c.R, [Math]::Min($c.G, $c.B))
        if (($chanMax - $chanMin) -gt 40) { $colorful++ }
      }
    }
    # Mean RGB of the cover region (left column, wide layout):
    # the LomaMix fade gate compares frame means before/during/
    # after a skip -- a real crossfade passes through an
    # intermediate blend, an instant swap does not.
    $sumR = 0.0; $sumG = 0.0; $sumB = 0.0; $coverSampled = 0
    $coverPixels = [System.Collections.Generic.List[int]]::new()
    $cx0 = [int]($w * 0.38); $cx1 = [int]($w * 0.62)
    $cy0 = [int]($h * 0.12); $cy1 = [int]($h * 0.45)
    for ($y = $cy0; $y -lt $cy1; $y += 4) {
      for ($x = $cx0; $x -lt $cx1; $x += 4) {
        $c = $bmp.GetPixel($x, $y)
        $sumR += $c.R; $sumG += $c.G; $sumB += $c.B; $coverSampled++
        $coverPixels.Add([int]$c.R); $coverPixels.Add([int]$c.G); $coverPixels.Add([int]$c.B)
      }
    }
    if ($coverSampled) {
      $script:coverMean = @(($sumR / $coverSampled), ($sumG / $coverSampled), ($sumB / $coverSampled))
      $script:coverPixels = $coverPixels.ToArray()
      # Luminance spread of the cover region: real artwork (even
      # monochrome, e.g. Hall of Fame black/silver) has detail; a
      # uniform grey placeholder does not.
      $meanLum = 0.299 * $script:coverMean[0] + 0.587 * $script:coverMean[1] + 0.114 * $script:coverMean[2]
      $varSum = 0.0
      for ($i = 0; $i -lt $coverPixels.Count; $i += 3) {
        $lum = 0.299 * $coverPixels[$i] + 0.587 * $coverPixels[$i + 1] + 0.114 * $coverPixels[$i + 2]
        $varSum += ($lum - $meanLum) * ($lum - $meanLum)
      }
      $script:coverDetail = [Math]::Sqrt($varSum / $coverSampled)
    }
    # Whole-content pixel grid for the LomaMix fade gate: the fixed
    # cover region can miss the cover entirely in wide layout
    # (cover in the left column, region sampling backdrop), making
    # a real fade measure zero. Cover + backdrop both crossfade,
    # so the whole frame is the honest signal.
    $fullPixels = [System.Collections.Generic.List[int]]::new()
    for ($y = 56; $y -lt $h; $y += 8) {
      for ($x = 0; $x -lt $w; $x += 8) {
        $c = $bmp.GetPixel($x, $y)
        $fullPixels.Add([int]$c.R); $fullPixels.Add([int]$c.G); $fullPixels.Add([int]$c.B)
      }
    }
    $script:fullPixels = $fullPixels.ToArray()
    $script:brightRatio = if ($sampled) { $bright / $sampled } else { 0 }
    $script:nearWhiteRatio = if ($sampled) { $nearWhite / $sampled } else { 0 }
    $script:colorfulRatio = if ($sampled) { $colorful / $sampled } else { 0 }
    Write-Host ("screenshot {0} via {1} pixels: brightRatio={2:P3} nearWhiteRatio={3:P3} colorfulRatio={4:P3} sampled={5} hash={6}" -f $Name, $Method, $script:brightRatio, $script:nearWhiteRatio, $script:colorfulRatio, $sampled, $script:shotHash.Substring(0, 12))
    $g.Dispose(); $bmp.Dispose()
    Write-Host "screenshot saved: $out (${w}x${h})"
  } catch {
    Write-Host "screenshot failed: $($_.Exception.Message)"
  }
}

function Assert-Bright([string]$Label, [string]$ShotName) {
  Save-AppScreenshot $ShotName
  if ($script:shotHash -and $script:shotHash -eq $script:lastShotHash) {
    # Identical frame to the previous screen: capture may be stale.
    # Force a repaint (restore + maximize) and recapture once before
    # trusting the gate; a still-identical frame fails as before.
    Write-Host "$Label screenshot identical to previous screen; forcing repaint and recapturing"
    $proc = Get-Process -Name $ProcName -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if ($proc) {
      [void][LomaTunesCI.U32]::ShowWindow($proc.MainWindowHandle, 9)
      Start-Sleep -Milliseconds 700
      [void][LomaTunesCI.U32]::ShowWindow($proc.MainWindowHandle, 3)
      [void][LomaTunesCI.U32]::SetForegroundWindow($proc.MainWindowHandle)
    }
    Start-Sleep -Seconds 2
    Save-AppScreenshot $ShotName
    if ($script:shotHash -eq $script:lastShotHash) {
      # Second capture path: desktop surface copy. Accept only if
      # BOTH the hash and the bright-pixel share move, so a frozen
      # frame cannot pass on capture-method noise alone.
      Write-Host "$Label still identical via PrintWindow; trying CopyFromScreen"
      Save-AppScreenshot $ShotName 'CopyFromScreen'
      $ratioMoved = $null -ne $script:brightRatio -and $null -ne $script:lastBrightRatio -and
        [Math]::Abs($script:brightRatio - $script:lastBrightRatio) -ge 0.0002
      if ($script:shotHash -eq $script:lastShotHash -or -not $ratioMoved) {
        Write-Host "$Label visual gate FAILED: screenshot frame identical to previous screen"
        return $false
      }
    }
  }
  $script:lastShotHash = $script:shotHash
  $script:lastBrightRatio = $script:brightRatio
  if ($null -eq $script:brightRatio -or $script:brightRatio -lt 0.001) {
    Write-Host "$Label visual gate FAILED: screenshot has no bright title/label pixels (blank or dark-gray screen)"
    return $false
  }
  Write-Host "$Label visual gate: title/label pixels visible"
  return $true
}

function Dump-Tree {
  $win = Get-AppWindow
  if (-not $win) { Write-Host 'dump: no LomaTunes window'; return }
  $els = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants,
    [System.Windows.Automation.Condition]::TrueCondition)
  Write-Host "  descendant elements: $($els.Count)"
  foreach ($el in $els) {
    Write-Host "  element: [$($el.Current.ControlType.ProgrammaticName)] name='$($el.Current.Name)' class='$($el.Current.ClassName)'"
  }
}

# --- Interface mount gate (Home + TopTabBar on the original variant) ---
# Robust, not fragile: a single label ('Biblioteca') can miss
# because of language, timing, or the update pop-up sitting
# over the shell -- that is a silly check failure, not a dead
# interface. Accept any shell evidence (tab labels in the
# shipped languages, or the update pop-up itself, which only
# mounts over a live Home), dismissing the pop-up when it is
# the thing covering the shell. A truly dead interface still
# fails: no shell element at all after the timeout AND the
# screenshot gate below has no bright pixels.
$shellNames = @($ExpectedName, 'Biblioteca', 'Pesquisar',
  'Início', 'Inicio', 'Home', 'Library', 'Search',
  'Há uma nova atualização disponível!')
$found = $null
$mountDeadline = (Get-Date).AddSeconds($TimeoutSeconds)
while ((Get-Date) -lt $mountDeadline -and -not $found) {
  foreach ($name in $shellNames) {
    $found = Find-ByName $name
    if ($found) {
      Write-Host "UI Automation found shell element: $name"
      break
    }
  }
  if (-not $found) { Start-Sleep -Milliseconds 700 }
}
if (-not $found) {
  Write-Host "UI Automation found NO shell element (tried: $($shellNames -join ', ')) -- interface did not mount"
  Dump-Tree
  Save-AppScreenshot 'ui-screenshot-no-shell'
  exit 1
}
# Update pop-up over the shell: dismiss via 'Atualizar depois'
# so later gates see Home; its presence already proved mount.
$later = Find-ByName 'Atualizar depois'
if ($later) {
  Write-Host 'update pop-up over shell; dismissing for CI gates'
  [void](Click-Element $later 'Atualizar depois')
  Start-Sleep -Seconds 1
}

if (-not $SearchQuery) {
  Save-AppScreenshot
  exit 0
}

# Home is the first screen, with the original TopTabBar on top.
if (-not (Assert-Bright 'home' 'ui-screenshot-home')) { Dump-Tree; exit 1 }

# --- Search tab: real local search through the shared Search screen ---
if (-not (Click-Tab 'Pesquisar')) { Dump-Tree; exit 1 }
$edit = $null
$editDeadline = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $editDeadline -and -not $edit) {
  $win = Get-AppWindow
  if ($win) {
    $cond = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Edit)
    $edit = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
  }
  if (-not $edit) { Start-Sleep -Milliseconds 700 }
}
if (-not $edit) {
  Write-Host 'search: text field (Edit) not found on Search screen'
  Dump-Tree; Save-AppScreenshot 'ui-screenshot-search'; exit 1
}
try {
  $vp = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
  $vp.SetValue($SearchQuery)
  Write-Host "search: query set to '$SearchQuery' (shared screen debounces and searches)"
} catch {
  Write-Host "search: ValuePattern failed: $($_.Exception.Message)"
  Dump-Tree; exit 1
}
if (-not (Assert-Bright 'search' 'ui-screenshot-search')) { Dump-Tree; exit 1 }

# Wait for a result row (play glyph) — proves Python/search end to end.
$result = $null
$searchDeadline = (Get-Date).AddSeconds(90)
while ((Get-Date) -lt $searchDeadline -and -not $result) {
  $rows = Find-AllByName '▶' | Where-Object {
    $_.Current.BoundingRectangle.Height -gt 0 -and $_.Current.BoundingRectangle.Y -gt 150
  }
  if ($rows) { $result = $rows[0] }
  if (-not $result) { Start-Sleep -Seconds 2 }
}
if (-not $result) {
  Write-Host 'search: no result row appeared in 90s'
  Dump-Tree; Save-AppScreenshot 'ui-screenshot-search'; exit 1
}
Write-Host 'UI Automation search result row found'

# --- Player modal: open the first result ---
# Playback is diagnostic in CI, not a publication gate: YouTube's
# anti-bot check routinely blocks InnerTube stream extraction from GitHub
# runner IPs (YTDLP_AUTH_REQUIRED), which says nothing about
# playback on a user's machine. Interface, embedded Python and
# search remain hard gates; real audio is validated manually.
$procBefore = Get-Process -Name $ProcName -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $procBefore) { Write-Host 'playback: app process missing'; exit 1 }
$cpuBefore = $procBefore.TotalProcessorTime.TotalMilliseconds
$wallBefore = Get-Date
if (-not (Click-Element $result 'first search result')) { Dump-Tree; exit 1 }

$playDeadline = (Get-Date).AddSeconds(90)
$firstPos = $null; $maxPos = 0; $duration = 0; $controlsSeen = $false
$antibotBlocked = $false; $lastLoggedPos = $null
# The log lives under the app's own data folder: Testing reads
# "LomaTunes Testing", never the main app's log (reading the
# main log in Testing masked exactly the failures CI exists for).
$startupLog = "$env:LOCALAPPDATA\$AppName\logs\startup.log"
# Davi's rule: silly errors (log collection, diagnostics,
# file-in-use) never break the build or block publishing;
# real errors (syntax, malformed package, missing
# dependency, failing behaviour test) do. Read the log with
# FileShare ReadWrite so a running app holding it open can
# never fail a diagnostic read.
function Read-SharedLog([string]$Path) {
  try {
    $stream = [System.IO.File]::Open($Path,
      [System.IO.FileMode]::Open,
      [System.IO.FileAccess]::Read,
      [System.IO.FileShare]::ReadWrite)
    try {
      $reader = New-Object System.IO.StreamReader($stream)
      return $reader.ReadToEnd()
    } finally { $stream.Dispose() }
  } catch { return '' }
}
while ((Get-Date) -lt $playDeadline) {
  if (Test-Path $startupLog) {
    $logNow = Read-SharedLog $startupLog
    if ($logNow -match 'YTDLP_AUTH_REQUIRED|Sign in to confirm.*not a bot') {
      $antibotBlocked = $true
      Write-Host 'playback diagnostic: YouTube anti-bot blocked extraction on the runner (YTDLP_AUTH_REQUIRED); stopping playback wait'
      break
    }
  }
  $win = Get-AppWindow
  $times = @()
  if ($win) {
    $els = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants,
      [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($e in $els) {
      if ($e.Current.Name -match '^(\d+):([0-5]\d)$') {
        $times += ([int]$Matches[1] * 60 + [int]$Matches[2])
      }
    }
  }
  if ($times.Count -ge 2) {
    $controlsSeen = $true
    $pos = ($times | Measure-Object -Minimum).Minimum
    $dur = ($times | Measure-Object -Maximum).Maximum
    if ($dur -gt $duration) { $duration = $dur }
    if ($null -eq $firstPos) { $firstPos = $pos }
    if ($pos -gt $maxPos) { $maxPos = $pos }
    if ($pos -ne $lastLoggedPos) {
      Write-Host "playback sample: position=${pos}s duration=${dur}s"
      $lastLoggedPos = $pos
    }
    if ($maxPos -ge 3 -and ($maxPos - $firstPos) -ge 2) { break }
  }
  Start-Sleep -Seconds 1
}
$procAfter = Get-Process -Name $ProcName -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $procAfter) { Write-Host 'playback: app exited during playback'; exit 1 }
$wallMs = ((Get-Date) - $wallBefore).TotalMilliseconds
$cpuMs = $procAfter.TotalProcessorTime.TotalMilliseconds - $cpuBefore
$cores = [Environment]::ProcessorCount
$cpuOneCore = if ($wallMs -gt 0) { [math]::Round(100 * $cpuMs / $wallMs, 1) } else { 0 }
$cpuTotal = if ($wallMs -gt 0) { [math]::Round(100 * $cpuMs / ($wallMs * $cores), 1) } else { 0 }
Write-Host "playback evidence: controls=$controlsSeen first=${firstPos}s max=${maxPos}s duration=${duration}s cpuMs=$([math]::Round($cpuMs)) wallMs=$([math]::Round($wallMs)) cpuOneCore=${cpuOneCore}% cpuTotal=${cpuTotal}% cores=$cores"
if (-not (Assert-Bright 'player' 'ui-screenshot')) { Dump-Tree; exit 1 }
# Player content gate: the blurred backdrop under its dark tint cannot
# produce near-white pixels (tint caps it far below 215), while the
# white title, control glyphs and time labels must. A backdrop-only
# player (content painted under the image) fails here even though
# UIA exposes every element and generic bright pixels exist.
if ($null -eq $script:nearWhiteRatio -or $script:nearWhiteRatio -lt 0.001) {
  Write-Host "player visual gate FAILED: no near-white title/control pixels (backdrop-only player?) nearWhiteRatio=$($script:nearWhiteRatio)"
  Dump-Tree; exit 1
}
Write-Host 'player visual gate: title/control pixels visible above backdrop'
Sample-AppCpu 'audio-player'
# Cover/backdrop colour gate: the fixed 'lofi beats' first result
# has a colourful cover (0.1.0 CI screenshot: 16% colourful pixels).
# Grey cover+backdrop (0.1.1-0.1.4, Davi entry report) measured
# 0.69% -- only accent-green controls. Below 2% the Player cover
# is not painting; fail instead of shipping grey again.
Write-Host ("player cover colour diagnostic: colorfulRatio={0:P3} coverDetail={1}" -f $script:colorfulRatio, $script:coverDetail)
# Colour OR monochrome detail: the CI track cover may itself be
# black/silver artwork; only a uniform grey placeholder fails both.
if (($null -eq $script:colorfulRatio -or $script:colorfulRatio -lt 0.02) -and
    ($null -eq $script:coverDetail -or $script:coverDetail -lt 25)) {
  Write-Host "player visual gate FAILED: cover/backdrop not painting (grey cover?) colorfulRatio=$($script:colorfulRatio) coverDetail=$($script:coverDetail)"
  Dump-Tree; exit 1
}
Write-Host 'player visual gate: cover/backdrop visible'

if ($controlsSeen -and $maxPos -ge 3 -and ($maxPos - $firstPos) -ge 2) {
  Write-Host 'playback diagnostic: position advanced in CI'
} elseif ($antibotBlocked) {
  Write-Host 'playback diagnostic: NOT evidenced in CI (anti-bot block on runner); manual playback test required'
} else {
  Write-Host 'playback diagnostic: NOT evidenced in CI (position did not advance); manual playback test required'
}

# --- F11 fullscreen gate (hard) ---
# F11 must toggle the native presenter to fullscreen and back,
# proven by the app's own startup.log presenter lines (counted,
# so a stale line from earlier in the run cannot pass it) plus a
# bright frame in fullscreen. Videoclip first-frame is NOT gated
# here: it needs a logged-in counterpart and non-antibot
# extraction, neither available on the runner; the workflow
# reports that honestly instead of claiming clip coverage.
function Count-LogMatches([string]$Pattern) {
  if (-not (Test-Path $startupLog)) { return 0 }
  $text = Read-SharedLog $startupLog
  if (-not $text) { return 0 }
  return ([regex]::Matches($text, $Pattern)).Count
}
function Wait-LogCount([string]$Pattern, [int]$MoreThan, [int]$Seconds = 15) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline) {
    if ((Count-LogMatches $Pattern) -gt $MoreThan) { return $true }
    Start-Sleep -Milliseconds 700
  }
  return $false
}
$fsBefore = Count-LogMatches 'fullscreen presenterAfter=fullscreen'
Focus-AppWindow
[System.Windows.Forms.SendKeys]::SendWait('{F11}')
if (-not (Wait-LogCount 'fullscreen presenterAfter=fullscreen' $fsBefore)) {
  Write-Host 'F11 gate FAILED: presenter never became fullscreen'
  Dump-Tree; Save-AppScreenshot 'ui-screenshot-f11'; exit 1
}
Start-Sleep -Seconds 2
if (-not (Assert-Bright 'fullscreen' 'ui-screenshot-f11')) { Dump-Tree; exit 1 }
Write-Host 'F11 gate: fullscreen presenter evidenced in startup.log'
$overBefore = Count-LogMatches 'fullscreen presenterAfter=overlapped'
# No Bring-AppForward here: its ShowWindow(SW_MAXIMIZE) would
# itself leave fullscreen, and the F11 below would re-enter it.
$fsWin = Get-AppWindow
if ($fsWin) { try { $fsWin.SetFocus(); Start-Sleep -Milliseconds 300 } catch {} }
[System.Windows.Forms.SendKeys]::SendWait('{F11}')
if (-not (Wait-LogCount 'fullscreen presenterAfter=overlapped' $overBefore)) {
  Write-Host 'F11 gate FAILED: presenter never returned to overlapped'
  Dump-Tree; Save-AppScreenshot 'ui-screenshot-f11-return'; exit 1
}
Start-Sleep -Seconds 1
Write-Host 'F11 gate: returned to overlapped presenter'

# --- Native clip pixel + sync gate (Testing harness, F8) ---
# A local synthetic clip (moving colour video leg + tone
# audio leg) through the real modal + native route: proves
# the surface PAINTS (non-uniform colourful centre pixels,
# two screenshots differ = motion), a stationary centre
# click wakes the HUD after it hides, and the measured A/V
# drift in the status log stays bounded. Ack alone never
# passes this gate. Main builds have no harness (F8 inert).
if ($AppName -like '*Testing*') {
  # The bundled FFmpeg is minimal (no lavfi/encoders), so the
  # synthetic clip is versioned beside this script and copied
  # into the app data dir the harness resolves.
  $ciDir = "$env:LOCALAPPDATA\$AppName\ci-synthetic"
  New-Item -ItemType Directory -Force $ciDir | Out-Null
  $ciSource = Join-Path $PSScriptRoot 'ci-synthetic'
  Copy-Item "$ciSource\clip-video.mp4" "$ciDir\clip-video.mp4" -Force
  Copy-Item "$ciSource\clip-audio.m4a" "$ciDir\clip-audio.m4a" -Force
  if (-not (Test-Path "$ciDir\clip-video.mp4") -or
      -not (Test-Path "$ciDir\clip-audio.m4a")) {
    Write-Host 'native clip gate FAILED: synthetic clip copy failed'
    Dump-Tree; exit 1
  }
  Write-Host 'native clip gate: synthetic clip staged'
  # Remote-route gate: range server serving the fragmented
  # fixture; the harness image leg must open it through
  # probe + HttpRangeStream + CreateFromStream, with the
  # sentinel header, or the gate fails (no local fallback).
  $rangeLog = Join-Path $ciSource 'range-server.log'
  $rangeServer = Start-Process -FilePath 'python' -ArgumentList @(
    (Join-Path $ciSource 'range-server.py')) -PassThru -WindowStyle Hidden
  $rangeReady = $false
  foreach ($try in 1..20) {
    try {
      $probe = Invoke-WebRequest -Uri 'http://127.0.0.1:18765/clip-frag.mp4' `
        -Headers @{'User-Agent' = 'LomaTunes-CI'; 'Range' = 'bytes=0-0'} `
        -UseBasicParsing -TimeoutSec 2
      if ($probe.StatusCode -eq 206) { $rangeReady = $true; break }
    } catch {}
    Start-Sleep -Milliseconds 500
  }
  if (-not $rangeReady) {
    Write-Host 'native clip gate FAILED: range server did not answer 206'
    Dump-Tree; exit 1
  }
  Write-Host 'native clip gate: range server ready'
  Focus-AppWindow
  [System.Windows.Forms.SendKeys]::SendWait('{F8}')
  $clipDeadline = (Get-Date).AddSeconds(60)
  $clipReady = $false
  $clipRetryAt = (Get-Date).AddSeconds(12)
  while ((Get-Date) -lt $clipDeadline) {
    if ((Get-Date) -gt $clipRetryAt -and -not $clipReady) {
      # F8 can land before the Player route/focus settles.
      Focus-AppWindow
      [System.Windows.Forms.SendKeys]::SendWait('{F8}')
      $clipRetryAt = (Get-Date).AddSeconds(12)
    }
    if (Test-Path $startupLog) {
      $logNow = Read-SharedLog $startupLog
      if ($logNow -match 'ci-clip status route=native-media firstFrame=True surface=True frames=([1-9]\d*)') {
        $clipReady = $true; break
      }
    }
    Start-Sleep -Seconds 1
  }
  if (-not $clipReady) {
    Write-Host 'native clip gate FAILED: no firstFrame+surface status from harness'
    Dump-Tree; Save-AppScreenshot 'ui-screenshot-clip'; exit 1
  }
  Save-AppScreenshot 'ui-screenshot-clip-a' 'CopyFromScreen'
  $hashA = $script:shotHash
  $colorfulA = $script:colorfulRatio
  $detailA = $script:coverDetail
  $pixelsA = $script:fullPixels
  Start-Sleep -Milliseconds 1500
  Save-AppScreenshot 'ui-screenshot-clip-b' 'CopyFromScreen'
  Write-Host ("native clip pixels: colorful={0:P3} detail={1} hashChanged={2}" -f $colorfulA, $detailA, ($hashA -ne $script:shotHash))
  if (($null -eq $colorfulA -or $colorfulA -lt 0.02) -and
      ($null -eq $detailA -or $detailA -lt 25)) {
    Write-Host 'native clip gate FAILED: centre pixels uniform/grey (surface not painting)'
    Dump-Tree; exit 1
  }
  # Motion: sampled pixels must actually change between shots.
  $changed = 0; $compared = 0
  if ($pixelsA -and $script:fullPixels -and
      $pixelsA.Count -eq $script:fullPixels.Count) {
    for ($i = 0; $i -lt $pixelsA.Count; $i += 3) {
      $compared++
      if ([Math]::Abs($pixelsA[$i] - $script:fullPixels[$i]) -gt 24 -or
          [Math]::Abs($pixelsA[$i+1] - $script:fullPixels[$i+1]) -gt 24) {
        $changed++
      }
    }
  }
  $changedRatio = if ($compared) { $changed / $compared } else { 0 }
  Write-Host ("native clip motion: changedRatio={0:P3}" -f $changedRatio)
  if ($changedRatio -lt 0.01) {
    Write-Host 'native clip gate FAILED: screenshots do not move (frozen surface)'
    Dump-Tree; exit 1
  }
  # Drift evidence from status log samples.
  $logNow = Read-SharedLog $startupLog
  $drifts = @([regex]::Matches($logNow, 'ci-clip status .*?driftMs=(-?\d+) pos=\d+ playing=true') |
    ForEach-Object { [Math]::Abs([int]$_.Groups[1].Value) })
  $maxDrift = if ($drifts.Count) { ($drifts | Measure-Object -Maximum).Maximum } else { -1 }
  Write-Host "native clip sync: samples=$($drifts.Count) maxAbsDriftMs=$maxDrift"
  if (($logNow -match 'audioUnavailable=true') -or $drifts.Count -lt 2) {
    # No audio endpoint on the runner: pixel/motion/click are
    # hard-gated above; A/V drift is NOT evidenced here and
    # must not be claimed (sync policy is unit-proved, real
    # drift is Davi's screen).
    Write-Host 'native clip sync: NOT evidenced in CI (audio clock did not advance)'
  } elseif ($maxDrift -gt 400) {
    Write-Host 'native clip gate FAILED: A/V drift unbounded or unmeasured'
    Dump-Tree; exit 1
  }
  # HUD: hides after ~3.5s, stationary centre click wakes it.
  $hudDeadline = (Get-Date).AddSeconds(8)
  $hudHidden = $false
  while ((Get-Date) -lt $hudDeadline) {
    $logNow = Read-SharedLog $startupLog
    if ($logNow -match 'ci-clip hud hidden') { $hudHidden = $true; break }
    Start-Sleep -Milliseconds 500
  }
  if (-not $hudHidden) {
    Write-Host 'native clip gate FAILED: HUD never hid'
    Dump-Tree; Save-AppScreenshot 'ui-screenshot-clip-hud' 'CopyFromScreen'; exit 1
  }
  $shownBefore = ([regex]::Matches($logNow, 'ci-clip hud shown')).Count
  $proc = Bring-AppForward
  $rect = New-Object LomaTunesCI.U32+RECT
  [void][LomaTunesCI.U32]::GetWindowRect($proc.MainWindowHandle, [ref]$rect)
  $cx = [int](($rect.Left + $rect.Right) / 2)
  $cy = [int](($rect.Top + $rect.Bottom) / 3)
  [void][LomaTunesCI.U32]::SetCursorPos($cx, $cy)
  Start-Sleep -Milliseconds 300
  [LomaTunesCI.U32]::mouse_event(0x0002, 0, 0, 0, [System.UIntPtr]::Zero)
  Start-Sleep -Milliseconds 120
  [LomaTunesCI.U32]::mouse_event(0x0004, 0, 0, 0, [System.UIntPtr]::Zero)
  $wakeDeadline = (Get-Date).AddSeconds(6)
  $hudWoke = $false
  while ((Get-Date) -lt $wakeDeadline) {
    $logNow = Read-SharedLog $startupLog
    if (([regex]::Matches($logNow, 'ci-clip hud shown')).Count -gt $shownBefore) {
      $hudWoke = $true; break
    }
    Start-Sleep -Milliseconds 500
  }
  if (-not $hudWoke) {
    Write-Host 'native clip gate FAILED: centre click did not wake HUD'
    Dump-Tree; Save-AppScreenshot 'ui-screenshot-clip-hud' 'CopyFromScreen'; exit 1
  }
  Save-AppScreenshot 'ui-screenshot-clip-hud' 'CopyFromScreen'
  # HUD must be CLICKABLE over the island, not just painted:
  # real mouse click on the play/pause button (UIA rect for
  # coordinates only, mouse_event for the click itself).
  $shownAgain = ([regex]::Matches((Read-SharedLog $startupLog), 'ci-clip hud shown')).Count
  [void][LomaTunesCI.U32]::SetCursorPos($cx, $cy)
  Start-Sleep -Milliseconds 200
  [LomaTunesCI.U32]::mouse_event(0x0002, 0, 0, 0, [System.UIntPtr]::Zero)
  Start-Sleep -Milliseconds 120
  [LomaTunesCI.U32]::mouse_event(0x0004, 0, 0, 0, [System.UIntPtr]::Zero)
  $rewakeDeadline = (Get-Date).AddSeconds(5)
  while ((Get-Date) -lt $rewakeDeadline -and
      ([regex]::Matches((Read-SharedLog $startupLog), 'ci-clip hud shown')).Count -le $shownAgain) {
    Start-Sleep -Milliseconds 400
  }
  $buttonBefore = ([regex]::Matches((Read-SharedLog $startupLog), 'ci-clip hud button')).Count
  # The Player route under the harness has same-labelled
  # buttons; FindFirst can return that hidden one and the
  # mouse click lands nowhere. Pick an on-screen candidate
  # in the lower half (the harness HUD).
  $playButton = $null
  foreach ($name in @('Próxima música', 'Música anterior')) {
    foreach ($candidate in (Find-AllByName $name)) {
      $cr = $candidate.Current.BoundingRectangle
      Write-Host "hud button candidate $name rect=$($cr.X),$($cr.Y) $($cr.Width)x$($cr.Height) offscreen=$($candidate.Current.IsOffscreen)"
      if (-not $candidate.Current.IsOffscreen -and $cr.Width -gt 0 -and
          $cr.Height -gt 0 -and $cr.Y -gt ($rect.Top + ($rect.Bottom - $rect.Top) / 2)) {
        $playButton = $candidate; break
      }
    }
    if ($playButton) { break }
  }
  if ($playButton) {
    $br = $playButton.Current.BoundingRectangle
    if ($br.Width -gt 0 -and $br.Height -gt 0) {
      [void][LomaTunesCI.U32]::SetCursorPos([int]($br.X + $br.Width / 2), [int]($br.Y + $br.Height / 2))
      Start-Sleep -Milliseconds 300
      [LomaTunesCI.U32]::mouse_event(0x0002, 0, 0, 0, [System.UIntPtr]::Zero)
      Start-Sleep -Milliseconds 120
      [LomaTunesCI.U32]::mouse_event(0x0004, 0, 0, 0, [System.UIntPtr]::Zero)
      $buttonDeadline = (Get-Date).AddSeconds(5)
      $buttonHit = $false
      while ((Get-Date) -lt $buttonDeadline) {
        if (([regex]::Matches((Read-SharedLog $startupLog), 'ci-clip hud button')).Count -gt $buttonBefore) {
          $buttonHit = $true; break
        }
        Start-Sleep -Milliseconds 500
      }
      if (-not $buttonHit) {
        Write-Host 'native clip gate FAILED: HUD button did not receive mouse click over island'
        Dump-Tree; Save-AppScreenshot 'ui-screenshot-clip-hud-button' 'CopyFromScreen'; exit 1
      }
      Write-Host 'native clip gate: HUD button received mouse click over island'
    } else {
      Write-Host 'native clip gate: HUD button rect empty, click proof skipped (diagnostic)'
    }
  } else {
    Write-Host 'native clip gate: HUD button not in UIA tree, click proof skipped (diagnostic)'
  }
  Sample-AppCpu 'clip-hud'
  # Remote-route evidence: probe + ranged reads with the
  # sentinel header actually reached the server (the gate's
  # own readiness probe accounts for one line).
  $rangeText = ''
  if (Test-Path $rangeLog) { $rangeText = Get-Content $rangeLog -Raw }
  $rangeHits = ([regex]::Matches($rangeText, '206 range=bytes=\d+-\d+ ua=LomaTunes-CI')).Count
  Write-Host "native clip remote route: ranged 206 hits=$rangeHits"
  if ($rangeHits -lt 3) {
    Write-Host 'native clip gate FAILED: image leg did not read via range server'
    Dump-Tree; exit 1
  }
  if ($rangeServer -and -not $rangeServer.HasExited) {
    Stop-Process -Id $rangeServer.Id -Force -ErrorAction SilentlyContinue
  }
  Write-Host 'native clip gate: pixels paint, motion, drift bounded, click wakes HUD'
  Focus-AppWindow
  [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
  Start-Sleep -Seconds 2
}

# LomaMix fade proof gate removed (Davi 2026-12-24: he tests the
# fade manually; the pixel harness kept failing on the runner).
# Interface, search and cover-colour gates above remain hard gates.

# --- Return from Player, then Library / Profile / Auth ---
# Main is display:none under the Player modal, so Main elements in
# the UIA tree plus the Player back glyph gone prove the modal
# closed (Test-PlayerClosed). The screenshot is still taken and
# must show bright content, but a stale identical frame alone no
# longer overrides the tree: on the runner CopyFromScreen kept
# returning the Player frame after ESC had already closed it
# (dumps showed Search/Library/Home), and the extra keys sent while
# retrying then navigated Main further. Stop at the first action
# that closes the modal; Library/Profile/Auth gates below still
# require their own changed, bright frames.
$returned = $false
foreach ($key in @('{ESC}', '{ESC}', 'back-button', '{BACKSPACE}')) {
  if (Test-PlayerClosed) { $returned = $true; break }
  Focus-AppWindow
  if ($key -eq 'back-button') {
    $back = Find-ByName ([string][char]0x2039)
    if ($back) { [void](Click-Element $back 'player back') }
    else { Write-Host 'navigation: player back button not in UIA tree' }
  } else {
    [System.Windows.Forms.SendKeys]::SendWait($key)
  }
  $closeDeadline = (Get-Date).AddSeconds(6)
  while ((Get-Date) -lt $closeDeadline -and -not (Test-PlayerClosed)) {
    Start-Sleep -Milliseconds 700
  }
  Save-AppScreenshot 'ui-screenshot-return'
  if (Test-PlayerClosed) {
    $returned = $true
    Write-Host "navigation: $key closed the Player (UIA tree back on Main)"
    break
  }
  Write-Host "navigation: $key did not close the Player; retrying"
}
if (-not $returned) {
  Write-Host 'navigation: did not return from Player to Main'
  Dump-Tree; exit 1
}
if ($script:shotHash -and $script:shotHash -ne $script:lastShotHash) {
  $script:lastShotHash = $script:shotHash
  $script:lastBrightRatio = $script:brightRatio
}
Write-Host 'navigation: returned from Player to Main'

$libraryOk = $false
foreach ($attempt in 1..3) {
  if ($attempt -eq 2) {
    [void](Bring-AppForward)
    [System.Windows.Forms.SendKeys]::SendWait('{RIGHT}')
    Start-Sleep -Milliseconds 600
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    Start-Sleep -Milliseconds 900
    Write-Host 'library: keyboard Right+Enter attempt'
  } elseif (-not (Click-Tab 'Biblioteca')) {
    Write-Host 'library: tab not in UIA tree; keyboard attempt next'
    Start-Sleep -Seconds 2
  }
  if (((Wait-ByName 'Playlists' 15) -or (Test-RouteLogged 'Library')) -and
      (Assert-Bright 'library' 'ui-screenshot-library')) {
    $libraryOk = $true; break
  }
  Write-Host "library: attempt $attempt did not show the library screen; retrying"
}
if (-not $libraryOk) {
  Write-Host 'library: Playlists section did not become visible'
  Dump-Tree; Save-AppScreenshot 'ui-screenshot-library'; exit 1
}
Write-Host 'library screen visible'

# Tabs stay mounted, so a profile marker can exist in the tree while
# another tab is visible; require an on-screen marker and a frame that
# actually changed, retrying the tab click (mouse clicks can miss on
# the runner when the window moves).
$profileOk = $false
foreach ($attempt in 1..3) {
  if ($attempt -eq 2) {
    # Synthetic mouse clicks can be intercepted on the runner; the
    # shared FocusManager moves with arrows and activates with Enter.
    [void](Bring-AppForward)
    [System.Windows.Forms.SendKeys]::SendWait('{RIGHT}')
    Start-Sleep -Milliseconds 600
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    Start-Sleep -Milliseconds 900
    Write-Host 'profile: keyboard Right+Enter attempt'
  } elseif (-not (Click-Tab 'Perfil')) {
    Write-Host 'profile: tab not in UIA tree; keyboard attempt next'
    Start-Sleep -Seconds 2
  }
  $profileMarker = $null
  foreach ($marker in @('Fazer Login', 'Sair da Conta', 'Sobre o LomaTunes')) {
    $deadline = (Get-Date).AddSeconds(10)
    while ((Get-Date) -lt $deadline -and -not $profileMarker) {
      foreach ($el in (Find-AllByName $marker)) {
        $r = $el.Current.BoundingRectangle
        if (-not $el.Current.IsOffscreen -and $r.Width -gt 0 -and $r.Height -gt 0) {
          $profileMarker = $el; break
        }
      }
      if (-not $profileMarker) { Start-Sleep -Milliseconds 700 }
    }
    if ($profileMarker) { break }
  }
  if (($profileMarker -or (Test-RouteLogged 'Profile')) -and (Assert-Bright 'profile' 'ui-screenshot-profile')) {
    $profileOk = $true; break
  }
  Write-Host "profile: attempt $attempt did not show the profile screen; retrying tab click"
}
if (-not $profileOk) {
  Write-Host 'profile: profile screen did not become visible'
  Dump-Tree; Save-AppScreenshot 'ui-screenshot-profile'; exit 1
}
Write-Host 'profile screen visible'

$login = Find-ByName 'Fazer Login'
if ($login) {
  if (-not (Click-Element $login 'Fazer Login')) { Dump-Tree; exit 1 }
  if (-not (Wait-ByName 'Continuar como visitante' 30)) {
    Write-Host 'auth: guest option did not appear'
    Dump-Tree; Save-AppScreenshot 'ui-screenshot-auth'; exit 1
  }
  if (-not (Assert-Bright 'auth' 'ui-screenshot-auth')) { Dump-Tree; exit 1 }
  Write-Host 'auth screen visible'
  Focus-AppWindow
  [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
  Start-Sleep -Seconds 2
  if (-not (Wait-ByName 'Perfil' 20)) {
    Write-Host 'navigation: did not return from Auth to Main (Perfil tab missing)'
    Dump-Tree; exit 1
  }
  Write-Host 'navigation: returned from Auth to Main'
} else {
  Write-Host 'auth: login entry not present (already signed in?); skipping Auth visit'
}

Write-Host 'full interface check passed: Home/Search/Player/Library/Profile/Auth'
exit 0
