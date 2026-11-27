# 用管理员权限跑 GPU 探针，验证「提权后是否不再崩溃」
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($id)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Start-Process powershell -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath)
  exit
}

$root = Split-Path -Parent $PSScriptRoot
$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'

function Run($name, $script, $logFile) {
  Write-Host ''
  Write-Host "--- $name（管理员）---" -ForegroundColor Cyan
  Remove-Item $logFile -ErrorAction SilentlyContinue
  Start-Process -FilePath $electron -ArgumentList @('--disable-crash-reporter', '--no-sandbox', $script) -WorkingDirectory $root -Wait
  Start-Sleep -Seconds 1
  if (Test-Path $logFile) {
    $t = Get-Content $logFile -Raw
    $crashes = ([regex]::Matches($t, 'CHILD_GONE')).Count
    Write-Host ("  GPU 崩溃次数: " + $crashes)
    if ($t -match 'webgl=WEBGL_(OK|FAIL)') { Write-Host ("  " + $matches[0]) }
    if ($crashes -eq 0) { Write-Host '  ✅ 提权后无崩溃' -ForegroundColor Green }
    else { Write-Host '  ❌ 提权后仍崩溃' -ForegroundColor Yellow }
  } else {
    Write-Host '  ⚠ 无日志输出' -ForegroundColor Yellow
  }
}

Run '普通窗口' (Join-Path $root '.temp\gpu-probe.js') (Join-Path $root '.temp\gpu-probe.log')
Run '透明窗口' (Join-Path $root '.temp\gpu-probe2.js') (Join-Path $root '.temp\gpu-probe2.log')

Write-Host ''
Write-Host '如果两个都无崩溃 → 问题是「非提权进程被系统里的某个东西注入」。' -ForegroundColor Green
Write-Host '如果仍崩溃 → 与提权无关，下一步回退 NVIDIA 驱动。' -ForegroundColor Yellow
Write-Host ''
Read-Host '按回车关闭'
