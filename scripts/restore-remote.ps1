# Restore UU Remote (GameViewer) and MuMu emulator services / virtual display adapters.
# Right-click this file -> "Run with PowerShell" (it will ask for admin).

$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($id)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Start-Process powershell -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath)
  exit
}

$ErrorActionPreference = 'Continue'

Write-Host '=== 1. Services ===' -ForegroundColor Cyan
foreach ($n in 'GameViewerService', 'MuMuRemoteService') {
  try {
    Set-Service -Name $n -StartupType Automatic -ErrorAction Stop
    Start-Service -Name $n -ErrorAction Stop
    Write-Host ("  " + $n + " -> Automatic / Running")
  } catch {
    Write-Host ("  " + $n + " FAILED: " + $_.Exception.Message) -ForegroundColor Yellow
  }
}

Write-Host '=== 2. UU input driver services ===' -ForegroundColor Cyan
foreach ($n in 'UUYCInput HID Service', 'UUYCInput Mouse Filter Service') {
  $svc = Get-Service -Name $n -ErrorAction SilentlyContinue
  if (-not $svc) { Write-Host ("  " + $n + " not found"); continue }
  try {
    Set-Service -Name $n -StartupType Manual -ErrorAction Stop
    Start-Service -Name $n -ErrorAction SilentlyContinue
    Write-Host ("  " + $n + " -> Manual")
  } catch {
    Write-Host ("  " + $n + " FAILED: " + $_.Exception.Message) -ForegroundColor Yellow
  }
}

Write-Host '=== 3. Virtual display adapters ===' -ForegroundColor Cyan
foreach ($fname in 'MuMu Virtual Display Adapter', 'GameViewer Virtual Display Adapter') {
  try {
    $d = Get-PnpDevice -Class Display -ErrorAction Stop | Where-Object { $_.FriendlyName -eq $fname }
    if (-not $d) { Write-Host ("  " + $fname + " not found"); continue }
    if ($d.Status -eq 'OK') { Write-Host ("  " + $fname + " already enabled"); continue }
    Enable-PnpDevice -InstanceId $d.InstanceId -Confirm:$false -ErrorAction Stop
    Write-Host ("  " + $fname + " -> enabled")
  } catch {
    Write-Host ("  " + $fname + " FAILED: " + $_.Exception.Message) -ForegroundColor Yellow
  }
}

Write-Host ''
Write-Host '=== 4. Current state ===' -ForegroundColor Cyan
Get-Service GameViewerService, MuMuRemoteService -ErrorAction SilentlyContinue |
  ForEach-Object { Write-Host ("  " + $_.Name + " " + $_.Status + " " + $_.StartType) }
Get-CimInstance Win32_Service -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -match 'UUYC' } |
  ForEach-Object { Write-Host ("  " + $_.Name + " " + $_.State + " " + $_.StartMode) }
Get-PnpDevice -Class Display -ErrorAction SilentlyContinue |
  ForEach-Object { Write-Host ("  " + $_.Status + " | " + $_.FriendlyName) }

Write-Host ''
Write-Host 'Reboot once, then UU Remote and MuMu should work normally.' -ForegroundColor Green
Write-Host 'Note: with the virtual adapters back, CursorMind screen capture may crash again.' -ForegroundColor Yellow
Write-Host 'If that happens: run Disable-Nahimic.lnk, or 修复虚拟显卡.lnk again.' -ForegroundColor Yellow
Write-Host ''
Read-Host 'Press Enter to close'