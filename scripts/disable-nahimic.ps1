# 禁用 Nahimic（Alienware Sound Center）——已确认它注入 GPU 进程导致 0xC0000005
# 双击同目录「Disable-Nahimic.lnk」运行；会自动请求管理员权限。

$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($id)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Start-Process powershell -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath)
  exit
}

$ErrorActionPreference = 'Continue'

Write-Host '=== 停止 NahimicService 并设为禁用 ===' -ForegroundColor Cyan
$svc = Get-Service -Name 'NahimicService' -ErrorAction SilentlyContinue
if (-not $svc) {
  Write-Host '  NahimicService 不存在（可能已卸载）' -ForegroundColor Yellow
} else {
  try {
    if ($svc.Status -ne 'Stopped') { Stop-Service -Name 'NahimicService' -Force -ErrorAction Stop }
    Set-Service -Name 'NahimicService' -StartupType Disabled -ErrorAction Stop
    Write-Host '  已停止并禁用 NahimicService'
  } catch {
    Write-Host ('  处理失败: ' + $_.Exception.Message) -ForegroundColor Yellow
  }
}

Write-Host '=== 结束 Nahimic 进程 ===' -ForegroundColor Cyan
Get-Process -Name 'Nahimic*' -ErrorAction SilentlyContinue | ForEach-Object {
  try { Stop-Process -Id $_.Id -Force -ErrorAction Stop; Write-Host ('  已结束 ' + $_.ProcessName) }
  catch { Write-Host ('  无法结束 ' + $_.ProcessName) -ForegroundColor Yellow }
}

Start-Sleep -Seconds 2
Write-Host ''
Write-Host '=== 当前状态 ===' -ForegroundColor Cyan
Get-Service -Name 'NahimicService' -ErrorAction SilentlyContinue | ForEach-Object { Write-Host ('  ' + $_.Name + ' ' + $_.Status + ' ' + $_.StartType) }
Get-Process -Name 'Nahimic*' -ErrorAction SilentlyContinue | ForEach-Object { Write-Host ('  仍在运行: ' + $_.ProcessName) }

Write-Host ''
Write-Host '完成后重启灵标（灵标.lnk），指路/圈选应该恢复正常。' -ForegroundColor Green
Write-Host '如果以后需要用 Alienware 音效，把 NahimicService 启动类型改回「自动」并启动即可。' -ForegroundColor Gray
Write-Host ''
Read-Host '按回车关闭'
