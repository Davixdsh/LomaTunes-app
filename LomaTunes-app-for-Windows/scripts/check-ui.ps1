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
            Save-AppScreenshot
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
