# 停用 MuMu / GameViewer 虚拟显卡与相关服务（可逆）
# 双击脚本所在目录的「修复虚拟显卡.lnk」运行；会自动请求管理员权限。

$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($id)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Start-Process powershell -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath)
  exit
}

$ErrorActionPreference = 'Continue'
$log = Join-Path $env:TEMP 'cm-sysfix.log'
function W($m) { Add-Content -Path $log -Value $m -Encoding UTF8; Write-Host $m }

Set-Content -Path $log -Value "" -Encoding UTF8
W "== start $(Get-Date -Format s) =="

foreach ($n in 'GameViewerService', 'MuMuRemoteService') {
  try {
    $s = Get-Service -Name $n -ErrorAction Stop
    if ($s.Status -ne 'Stopped') { Stop-Service -Name $n -Force -ErrorAction Stop }
    Set-Service -Name $n -StartupType Manual -ErrorAction Stop
    W "SERVICE $n -> stopped, manual"
  } catch { W "SERVICE $n ERROR: $($_.Exception.Message)" }
}

foreach ($fname in 'MuMu Virtual Display Adapter', 'GameViewer Virtual Display Adapter') {
  try {
    $d = Get-PnpDevice -Class Display -ErrorAction Stop | Where-Object { $_.FriendlyName -eq $fname }
    if (-not $d) { W "DEVICE $fname not found"; continue }
    Disable-PnpDevice -InstanceId $d.InstanceId -Confirm:$false -ErrorAction Stop
    W "DEVICE $fname disabled ($($d.InstanceId))"
  } catch { W "DEVICE $fname ERROR: $($_.Exception.Message)" }
}

W "== after =="
Get-Service GameViewerService, MuMuRemoteService -ErrorAction SilentlyContinue | ForEach-Object { W ("  " + $_.Name + " " + $_.Status + " " + $_.StartType) }
Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | ForEach-Object { W ("  " + $_.Status + " | " + $_.FriendlyName) }
W "== done =="

Write-Host ''
Write-Host 'Reboot is recommended before testing again.'
Read-Host 'Press Enter to close'
