# UI Automation check: the installed app must mount its real interface,
# not merely keep a process alive. Searches the desktop element tree for
# an accessible element whose Name matches the expected marker.
param([Parameter(Mandatory = $true)][string]$ExpectedName,
      [int]$TimeoutSeconds = 60)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
while ((Get-Date) -lt $deadline) {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $cond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::NameProperty, $ExpectedName)
  $found = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
  if ($found) {
    Write-Host "UI Automation found element: $ExpectedName"
    exit 0
  }
  Start-Sleep -Seconds 2
}
Write-Host "UI Automation did NOT find element: $ExpectedName"
# Dump visible window names for diagnosis.
$root = [System.Windows.Automation.AutomationElement]::RootElement
$windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children,
  [System.Windows.Automation.Condition]::TrueCondition)
foreach ($win in $windows) {
  Write-Host "window: $($win.Current.Name)"
  if ($win.Current.Name -eq 'LomaTunes') {
    $els = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants,
      [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($el in $els) {
      if ($el.Current.Name) { Write-Host "  element: [$($el.Current.ControlType.ProgrammaticName)] $($el.Current.Name)" }
    }
  }
}
exit 1
