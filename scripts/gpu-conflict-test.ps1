# 冲突定位：临时停掉 Nahimic / spacedesk / PresentMon，再跑透明窗口探针
# 结束后会把服务恢复原状态（不改变系统配置）

$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($id)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Start-Process powershell -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath)
  exit
}

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
$probe = Join-Path $root '.temp\gpu-probe2.js'
$probeLog = Join-Path $root '.temp\gpu-probe2.log'

function Run-Probe($label) {
  Write-Host ''
  Write-Host "--- $label ---" -ForegroundColor Cyan
  Remove-Item $probeLog -ErrorAction SilentlyContinue
  Start-Process -FilePath $electron -ArgumentList @('--disable-crash-reporter', '--no-sandbox', $probe) -WorkingDirectory $root -Wait
  Start-Sleep -Seconds 1
  if (Test-Path $probeLog) {
    $t = Get-Content $probeLog -Raw
    $crashes = ([regex]::Matches($t, 'CHILD_GONE')).Count
    $alive = $t -match 'alive after'
    Write-Host ("  GPU 崩溃次数: " + $crashes + "  |  存活: " + $alive)
    if ($crashes -eq 0) { Write-Host '  ✅ 无崩溃' -ForegroundColor Green } else { Write-Host '  ❌ 仍崩溃' -ForegroundColor Yellow }
    return $crashes
  }
  Write-Host '  ⚠ 探针没有输出（可能被拦截）' -ForegroundColor Yellow
  return 999
}

Write-Host '=== 0. 基线（服务全开） ===' -ForegroundColor Cyan
$base = Run-Probe '基线：透明窗口'

$targets = 'NahimicService', 'spacedeskService', 'PresentMonService'
$saved = @{}
foreach ($n in $targets) {
  $s = Get-Service -Name $n -ErrorAction SilentlyContinue
  if ($s) {
    $saved[$n] = $s.Status
    if ($s.Status -ne 'Stopped') {
      try { Stop-Service -Name $n -Force -ErrorAction Stop; Write-Host "  已停止 $n" }
      catch { Write-Host "  停止 $n 失败: $($_.Exception.Message)" -ForegroundColor Yellow }
    }
  }
}
Start-Sleep -Seconds 2
Get-Process -Name 'Nahimic*', 'spacedesk*', 'PresentMon*' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 1

$after = Run-Probe '停用 Nahimic / spacedesk / PresentMon 后'

Write-Host ''
Write-Host '=== 恢复服务 ===' -ForegroundColor Cyan
foreach ($n in $saved.Keys) {
  if ($saved[$n] -eq 'Running') {
    try { Start-Service -Name $n -ErrorAction Stop; Write-Host "  已恢复 $n" }
    catch { Write-Host "  恢复 $n 失败（重启电脑即可恢复）" -ForegroundColor Yellow }
  }
}

Write-Host ''
Write-Host '=== 结论 ===' -ForegroundColor Cyan
if ($base -gt 0 -and $after -eq 0) {
  Write-Host '  停掉 Nahimic / spacedesk / PresentMon 后崩溃消失 → 冲突源在这些服务里。' -ForegroundColor Green
  Write-Host '  建议逐个禁用确认是哪一个（先禁 Nahimic，再看 spacedesk，再看 PresentMon）。' -ForegroundColor Green
} elseif ($base -gt 0 -and $after -gt 0) {
  Write-Host '  停服务后仍崩溃 → 不是这些服务；下一步应回退 NVIDIA 驱动或卸载 10/25 的系统更新。' -ForegroundColor Yellow
} elseif ($base -eq 0) {
  Write-Host '  基线就没有崩溃，说明当前环境已经正常。' -ForegroundColor Green
}
Write-Host ''
Read-Host '按回车关闭'
