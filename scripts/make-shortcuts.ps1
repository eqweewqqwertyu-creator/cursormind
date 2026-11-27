$root = Split-Path -Parent $PSScriptRoot
$w = New-Object -ComObject WScript.Shell
$ps = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'

function New-Lnk($name, $script, $desc) {
  $s = $w.CreateShortcut((Join-Path $root $name))
  $s.TargetPath = $ps
  $s.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $root $script) + '"'
  $s.WorkingDirectory = $root
  $s.IconLocation = (Join-Path $root 'node_modules\electron\dist\electron.exe') + ',0'
  $s.Description = $desc
  $s.Save()
  Write-Output ("created: " + $name)
}

New-Lnk '灵标.lnk' 'scripts\start.ps1' 'Start CursorMind'
New-Lnk '修复虚拟显卡.lnk' 'scripts\fix-virtual-display.ps1' 'Stop MuMu/GameViewer services and disable virtual display adapters'
New-Lnk 'GPU检查.lnk' 'scripts\gpu-health-check.ps1' 'Disable virtual adapters and run GPU probe'

New-Lnk 'GPU-Conflict.lnk' 'scripts\gpu-conflict-test.ps1' 'Stop Nahimic/spacedesk/PresentMon and run transparent-window probe'
