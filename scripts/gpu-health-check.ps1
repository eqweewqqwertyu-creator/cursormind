# GPU 健康检查：彻底停用虚拟显卡 → 用最小 Electron 探针验证 GPU 是否还能用
# 双击同目录「GPU检查.lnk」运行；会自动请求管理员权限。

$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($id)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Start-Process powershell -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath)
  exit
}

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
$probe = Join-Path $root '.temp\gpu-probe.js'
$probeLog = Join-Path $root '.temp\gpu-probe.log'

Write-Host '=== 1. 停用虚拟显卡 ===' -ForegroundColor Cyan
foreach ($n in 'GameViewerService', 'MuMuRemoteService') {
  try {
    $s = Get-Service -Name $n -ErrorAction Stop
    if ($s.Status -ne 'Stopped') { Stop-Service -Name $n -Force -ErrorAction Stop }
    Set-Service -Name $n -StartupType Disabled -ErrorAction Stop
    Write-Host "  服务 $n → 已停止并禁用"
  } catch { Write-Host "  服务 $n 处理失败: $($_.Exception.Message)" -ForegroundColor Yellow }
}
Get-Process -Name 'GameViewer*', 'MuMu*', 'Mumu*', 'Nemu*' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2

foreach ($fname in 'MuMu Virtual Display Adapter', 'GameViewer Virtual Display Adapter') {
  try {
    $d = Get-PnpDevice -Class Display -ErrorAction Stop | Where-Object { $_.FriendlyName -eq $fname }
    if (-not $d) { Write-Host "  设备 $fname 不存在"; continue }
    if ($d.Status -ne 'Error') {
      Disable-PnpDevice -InstanceId $d.InstanceId -Confirm:$false -ErrorAction Stop
      Write-Host "  设备 $fname → 已禁用"
    } else {
      Write-Host "  设备 $fname → 已是禁用状态"
    }
  } catch { Write-Host "  设备 $fname 处理失败: $($_.Exception.Message)" -ForegroundColor Yellow }
}

Write-Host ''
Write-Host '=== 2. 当前显示适配器 ===' -ForegroundColor Cyan
Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | ForEach-Object { Write-Host ("  " + $_.Status + " | " + $_.FriendlyName) }

Write-Host ''
Write-Host '=== 3. GPU 探针（硬件加速开） ===' -ForegroundColor Cyan
if (-not (Test-Path $probe)) {
  Write-Host "  探针不存在: $probe" -ForegroundColor Red
  Read-Host '按回车关闭'
  exit 1
}
Remove-Item $probeLog -ErrorAction SilentlyContinue
$env:CURSORMIND_HWACCEL = '1'
Start-Process -FilePath $electron -ArgumentList @('--disable-crash-reporter', '--no-sandbox', $probe) -WorkingDirectory $root -Wait

Start-Sleep -Seconds 1
if (Test-Path $probeLog) {
  $text = Get-Content $probeLog -Raw
  Write-Host ''
  Write-Host '--- 探针输出 ---'
  Write-Host $text
  Write-Host '--- 结论 ---'
  if ($text -match 'webgl=WEBGL_OK' -and $text -notmatch 'CHILD_GONE') {
    Write-Host '  GPU 正常：WebGL 可用，GPU 进程未崩溃。' -ForegroundColor Green
    Write-Host '  可以删除 .temp\capture-disabled 并去掉 --disable-gpu 启动参数。' -ForegroundColor Green
  } elseif ($text -match 'CHILD_GONE') {
    Write-Host '  GPU 进程仍然崩溃（0xC0000005）→ 不是灵标的问题。' -ForegroundColor Yellow
    Write-Host '  下一步：干净重装 NVIDIA 驱动；仍不行则考虑回滚 10/25 的系统更新。' -ForegroundColor Yellow
  } else {
    Write-Host '  探针未产生明确结论，请把上面的输出发给助手。' -ForegroundColor Yellow
  }
} else {
  Write-Host '  探针没有生成日志，可能被系统拦截。' -ForegroundColor Yellow
}

Write-Host ''
Read-Host '按回车关闭'
