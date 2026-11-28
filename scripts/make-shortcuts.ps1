$root = Split-Path -Parent $PSScriptRoot
$w = New-Object -ComObject WScript.Shell
$ps = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
$wsh = 'C:\Windows\System32\wscript.exe'

function New-Lnk($name, $script, $desc, $hidden = $false) {
  $s = $w.CreateShortcut((Join-Path $root $name))
  $s.TargetPath = $ps
  $hide = if ($hidden) { ' -WindowStyle Hidden' } else { '' }
  $s.Arguments = '-NoProfile -ExecutionPolicy Bypass' + $hide + ' -File "' + (Join-Path $root $script) + '"'
  $s.WorkingDirectory = $root
  $s.IconLocation = (Join-Path $root 'node_modules\electron\dist\electron.exe') + ',0'
  $s.Description = $desc
  $s.Save()
  Write-Output ("created: " + $name)
}

# 启动器：用 wscript.exe 跑 VBS，避免 Windows Terminal 宿主窗口（-WindowStyle Hidden 藏不住 WT）
$launcher = $w.CreateShortcut((Join-Path $root '灵标.lnk'))
$launcher.TargetPath = $wsh
$launcher.Arguments = '"' + (Join-Path $root 'scripts\launch.vbs') + '"'
$launcher.WorkingDirectory = $root
$launcher.IconLocation = (Join-Path $root 'node_modules\electron\dist\electron.exe') + ',0'
$launcher.Description = 'Start CursorMind (hidden VBS launcher)'
$launcher.Save()
Write-Output 'created: 灵标.lnk'
New-Lnk '修复虚拟显卡.lnk' 'scripts\fix-virtual-display.ps1' 'Stop MuMu/GameViewer services and disable virtual display adapters'
New-Lnk 'GPU检查.lnk' 'scripts\gpu-health-check.ps1' 'Disable virtual adapters and run GPU probe'

New-Lnk 'GPU-Conflict.lnk' 'scripts\gpu-conflict-test.ps1' 'Stop Nahimic/spacedesk/PresentMon and run transparent-window probe'
