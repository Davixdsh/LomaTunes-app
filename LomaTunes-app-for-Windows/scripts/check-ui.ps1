# UI Automation check: the installed app must mount its real interface,
# not merely keep a process alive. Searches the desktop element tree for
# an accessible element whose Name matches the expected marker, and
# always saves a screenshot of the app window as visual evidence
# (ui-screenshot.png next to the working directory).
param([Parameter(Mandatory = $true)][string]$ExpectedName,
      [int]$TimeoutSeconds = 60,
      [string]$SearchQuery = '')
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

function Save-AppScreenshot {
  try {
    Add-Type -AssemblyName System.Drawing
    Add-Type -AssemblyName System.Windows.Forms
    $proc = Get-Process -Name 'LomaTunes' -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if (-not $proc) { Write-Host 'screenshot: no LomaTunes window'; return }
    # Bring the window forward so the capture shows the app, not the desktop.
    $sig = '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);' +
           '[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);' +
           '[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }'
    $u32 = (Add-Type -MemberDefinition $sig -Name 'U32' -Namespace 'LomaTunesCI' -PassThru)[0]
    [void]$u32::SetForegroundWindow($proc.MainWindowHandle)
    Start-Sleep -Milliseconds 800
    $rect = New-Object LomaTunesCI.U32+RECT
    if (-not $u32::GetWindowRect($proc.MainWindowHandle, [ref]$rect)) {
      Write-Host 'screenshot: GetWindowRect failed'; return
    }
    $w = $rect.Right - $rect.Left; $h = $rect.Bottom - $rect.Top
    if ($w -le 0 -or $h -le 0) { Write-Host "screenshot: bad rect ${w}x${h}"; return }
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size)
    $out = Join-Path (Get-Location) 'ui-screenshot.png'
    $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
    # Visual evidence, not just UIA tree presence: a dark-gray player
    # (backdrop painted over the content) still exposes every element to
    # UI Automation. Sample pixels: the real player has a white title and
    # white controls, so a measurable share of bright pixels must exist.
    $bright = 0; $sampled = 0
    for ($y = 0; $y -lt $h; $y += 4) {
      for ($x = 0; $x -lt $w; $x += 4) {
        $c = $bmp.GetPixel($x, $y)
        $sampled++
        if ((0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B) -gt 170) { $bright++ }
      }
    }
    $script:brightRatio = if ($sampled) { $bright / $sampled } else { 0 }
    Write-Host ("screenshot pixels: brightRatio={0:P3} sampled={1}" -f $script:brightRatio, $sampled)
    $g.Dispose(); $bmp.Dispose()
    Write-Host "screenshot saved: $out (${w}x${h})"
  } catch {
    Write-Host "screenshot failed: $($_.Exception.Message)"
  }
}

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
while ((Get-Date) -lt $deadline) {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $cond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::NameProperty, $ExpectedName)
  $found = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
  if ($found) {
    Write-Host "UI Automation found element: $ExpectedName"
    if ($SearchQuery) {
      # Drive a REAL search in the installed app: type into the field,
      # invoke Buscar, wait for a result row (Reproduzir ...). Proves
      # Python/search end to end, not just a mounted interface.
      try {
        $vp = $found.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        $vp.SetValue($SearchQuery)
      } catch { Write-Host "search: ValuePattern failed: $($_.Exception.Message)"; exit 1 }
      # Pressable may expose the label as a Text element without
      # InvokePattern; prefer the real Button, fall back to keyboard.
      $btn = $null
      $allEls = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants,
        [System.Windows.Automation.Condition]::TrueCondition)
      foreach ($el in $allEls) {
        if ($el.Current.Name -eq 'Buscar' -and
            $el.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button) {
          $btn = $el; break
        }
      }
      if (-not $btn) {
        foreach ($el in $allEls) {
          if ($el.Current.Name -eq 'Buscar') { $btn = $el; break }
        }
      }
      if (-not $btn) { Write-Host 'search: Buscar button not found'; exit 1 }
      $invoked = $false
      try {
        $ip = $btn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        $ip.Invoke(); $invoked = $true
      } catch { Write-Host "search: InvokePattern unsupported, using keyboard" }
      if (-not $invoked) {
        try {
          $btn.SetFocus()
          Start-Sleep -Milliseconds 500
          Add-Type -AssemblyName System.Windows.Forms
          [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
        } catch { Write-Host "search: keyboard invoke failed: $($_.Exception.Message)"; exit 1 }
      }
      $searchDeadline = (Get-Date).AddSeconds(90)
      while ((Get-Date) -lt $searchDeadline) {
        $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants,
          [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($el in $all) {
          if ($el.Current.Name -like 'Reproduzir *') {
            Write-Host "UI Automation search result: $($el.Current.Name)"
            # Drive a REAL playback attempt: open the first result and
            # sample the player time text and process CPU. Playback is
            # diagnostic in CI, not a publication gate: YouTube's
            # anti-bot check routinely blocks yt-dlp extraction from
            # GitHub runner IPs (YTDLP_AUTH_REQUIRED), which says
            # nothing about playback on a user's machine. Interface,
            # embedded Python and search above remain hard gates; real
            # audio is validated manually by Davi.
            $procBefore = Get-Process -Name 'LomaTunes' -ErrorAction SilentlyContinue | Select-Object -First 1
            if (-not $procBefore) { Write-Host 'playback: app process missing'; exit 1 }
            $cpuBefore = $procBefore.TotalProcessorTime.TotalMilliseconds
            $wallBefore = Get-Date
            $opened = $false
            try {
              $ip2 = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
              $ip2.Invoke(); $opened = $true
            } catch { Write-Host 'playback: InvokePattern unsupported, using focus+Enter' }
            if (-not $opened) {
              try {
                $el.SetFocus(); Start-Sleep -Milliseconds 500
                Add-Type -AssemblyName System.Windows.Forms
                [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
              } catch { Write-Host "playback: open result failed: $($_.Exception.Message)"; exit 1 }
            }
            $playDeadline = (Get-Date).AddSeconds(90)
            $firstPos = $null; $maxPos = 0; $duration = 0; $controlsSeen = $false
            $antibotBlocked = $false; $lastLoggedPos = $null
            $startupLog = "$env:LOCALAPPDATA\LomaTunes\logs\startup.log"
            while ((Get-Date) -lt $playDeadline) {
              if (Test-Path $startupLog) {
                $logNow = Get-Content $startupLog -Raw -ErrorAction SilentlyContinue
                if ($logNow -match 'YTDLP_AUTH_REQUIRED|Sign in to confirm.*not a bot') {
                  $antibotBlocked = $true
                  Write-Host 'playback diagnostic: YouTube anti-bot blocked extraction on the runner (YTDLP_AUTH_REQUIRED); stopping playback wait'
                  break
                }
              }
              $els = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants,
                [System.Windows.Automation.Condition]::TrueCondition)
              $times = @()
              foreach ($e in $els) {
                if ($e.Current.Name -match '^(\d+):([0-5]\d)$') {
                  $times += ([int]$Matches[1] * 60 + [int]$Matches[2])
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
            $procAfter = Get-Process -Name 'LomaTunes' -ErrorAction SilentlyContinue | Select-Object -First 1
            if (-not $procAfter) { Write-Host 'playback: app exited during playback'; exit 1 }
            $wallMs = ((Get-Date) - $wallBefore).TotalMilliseconds
            $cpuMs = $procAfter.TotalProcessorTime.TotalMilliseconds - $cpuBefore
            $cores = [Environment]::ProcessorCount
            $cpuOneCore = if ($wallMs -gt 0) { [math]::Round(100 * $cpuMs / $wallMs, 1) } else { 0 }
            $cpuTotal = if ($wallMs -gt 0) { [math]::Round(100 * $cpuMs / ($wallMs * $cores), 1) } else { 0 }
            Write-Host "playback evidence: controls=$controlsSeen first=${firstPos}s max=${maxPos}s duration=${duration}s cpuMs=$([math]::Round($cpuMs)) wallMs=$([math]::Round($wallMs)) cpuOneCore=${cpuOneCore}% cpuTotal=${cpuTotal}% cores=$cores"
            Save-AppScreenshot
            if ($null -eq $script:brightRatio -or $script:brightRatio -lt 0.001) {
              Write-Host "player visual gate FAILED: screenshot has no bright title/controls pixels (dark-gray player screen)"
              exit 1
            }
            Write-Host 'player visual gate: title/controls pixels visible'
            if ($controlsSeen -and $maxPos -ge 3 -and ($maxPos - $firstPos) -ge 2) {
              Write-Host 'playback diagnostic: position advanced in CI'
            } elseif ($antibotBlocked) {
              Write-Host 'playback diagnostic: NOT evidenced in CI (anti-bot block on runner); manual playback test required'
            } else {
              Write-Host 'playback diagnostic: NOT evidenced in CI (position did not advance); manual playback test required'
            }
            exit 0
          }
        }
        Start-Sleep -Seconds 3
      }
      Write-Host 'search: no result row appeared in 90s'
      Save-AppScreenshot
      exit 1
    }
    Save-AppScreenshot
    exit 0
  }
  Start-Sleep -Seconds 2
}
Write-Host "UI Automation did NOT find element: $ExpectedName"
# Dump the app window's element tree for diagnosis.
$root = [System.Windows.Automation.AutomationElement]::RootElement
$windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children,
  [System.Windows.Automation.Condition]::TrueCondition)
foreach ($win in $windows) {
  Write-Host "window: $($win.Current.Name)"
  if ($win.Current.Name -eq 'LomaTunes') {
    $els = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants,
      [System.Windows.Automation.Condition]::TrueCondition)
    Write-Host "  descendant elements: $($els.Count)"
    foreach ($el in $els) {
      Write-Host "  element: [$($el.Current.ControlType.ProgrammaticName)] name='$($el.Current.Name)' class='$($el.Current.ClassName)'"
    }
  }
}
Save-AppScreenshot
exit 1
