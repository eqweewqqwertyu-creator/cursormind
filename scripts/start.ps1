# CursorMind launcher: build -> start tray sidecar via WMI -> start Electron via WMI
# Everything long-running is created through WMI so closing this window never kills it.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$temp = Join-Path $root '.temp'
if (-not (Test-Path $temp)) { New-Item -ItemType Directory -Path $temp | Out-Null }
$launchLog = Join-Path $temp 'launch.log'
function L([string]$m) {
  try { Add-Content -Path $launchLog -Value ((Get-Date -Format 'HH:mm:ss') + ' ' + $m) -Encoding UTF8 } catch { }
}
Set-Content -Path $launchLog -Value ('=== ' + (Get-Date -Format s) + ' launcher pid=' + $PID) -Encoding UTF8

Write-Host '[CursorMind] Building helper...'
node "$root\scripts\build-helper.js"

Write-Host '[CursorMind] Building TypeScript...'
node "$root\node_modules\typescript\bin\tsc"
L ('tsc exit=' + $LASTEXITCODE)
if ($LASTEXITCODE -ne 0) {
  Write-Host '[CursorMind] Build failed.'
  Read-Host 'Press Enter to close'
  exit 1
}

$exe = Join-Path $root 'node_modules\electron\dist\electron.exe'
# 复原：Chromium 沙箱、崩溃上报、GPU 硬件加速全部恢复默认。
# 用 cmd start 启动，单个 '.' 也能正确传给 Electron（WMI 会丢参数，见下方）。
$elArgs = @('.')

# Auto restart: kill old Electron instance and old tray sidecar
$running = Get-CimInstance Win32_Process -Filter "Name='electron.exe'" |
  Where-Object { $_.CommandLine -like '*node_modules\electron\dist\electron.exe*' }
if ($running) {
  L ('killing old electron: ' + (($running | ForEach-Object { $_.ProcessId }) -join ','))
  $running | ForEach-Object { taskkill /PID $_.ProcessId /T /F | Out-Null }
  Start-Sleep -Seconds 2
}
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
  Where-Object { $_.CommandLine -like '*tray-sidecar.ps1*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
# kill old tilde sidecar (by its marker file pid, avoids matching this launcher itself)
$oldTildeMarker = Join-Path $temp 'tilde-sidecar.alive'
if (Test-Path $oldTildeMarker) {
  $oldTildePid = (Get-Content $oldTildeMarker -Raw).Trim()
  if ($oldTildePid) { Stop-Process -Id ([int]$oldTildePid) -Force -ErrorAction SilentlyContinue }
  Remove-Item $oldTildeMarker -Force -ErrorAction SilentlyContinue
}

# ---- Tilde key sidecar (WMI-created; polls GetAsyncKeyState and writes down/up events) ----
# NOTE: must be WMI-created from this launcher, not spawned by Electron: on this machine
# child processes spawned by Electron cannot read global key state (verified 2026-11-27).
$tildeEvent = Join-Path $temp 'tilde-events.log'
$tildeMarker = Join-Path $temp 'tilde-sidecar.alive'
$tildeHeartbeat = Join-Path $temp 'tilde-heartbeat'
Remove-Item $tildeEvent, $tildeHeartbeat -Force -ErrorAction SilentlyContinue
Set-Content -Path $tildeHeartbeat -Value '0' -Encoding ASCII
$tildeScript = Join-Path $root 'scripts\tilde-sidecar.ps1'
$tildeCmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + $tildeScript + '"' +
  ' -EventFile "' + $tildeEvent + '" -MarkerFile "' + $tildeMarker + '"' +
  ' -HeartbeatFile "' + $tildeHeartbeat + '"'
try {
  $rt = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $tildeCmd; CurrentDirectory = $root
  }
  L ('tilde sidecar wmi rc=' + $rt.ReturnValue + ' pid=' + $rt.ProcessId)
} catch {
  L ('tilde sidecar wmi FAILED: ' + $_.Exception.Message)
}

# ---- Tray sidecar (WMI-created so it survives this console) ----
$idlePng = Join-Path $root 'src\renderer\assets\tray-idle.png'
$busyPng = Join-Path $root 'src\renderer\assets\tray-busy.png'
$stateFile = Join-Path $temp 'tray-state.json'
$eventFile = Join-Path $temp 'tray-events.log'
$markerFile = Join-Path $temp 'tray-sidecar.alive'
Remove-Item $markerFile, $eventFile -Force -ErrorAction SilentlyContinue
'{"tooltip":"CursorMind","icon":"idle","quit":false}' | Set-Content -Path $stateFile -Encoding UTF8

$sidecar = Join-Path $root 'scripts\tray-sidecar.ps1'
$sidecarCmd = 'powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "' + $sidecar + '"' +
  ' -IdlePng "' + $idlePng + '" -BusyPng "' + $busyPng + '"' +
  ' -StateFile "' + $stateFile + '" -EventFile "' + $eventFile + '" -MarkerFile "' + $markerFile + '"'
try {
  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $sidecarCmd; CurrentDirectory = $root
  }
  L ('sidecar wmi rc=' + $r.ReturnValue + ' pid=' + $r.ProcessId)
} catch {
  L ('sidecar wmi FAILED: ' + $_.Exception.Message)
}
Write-Host '[CursorMind] Tray sidecar requested (it appears under the ^ overflow).'

# ---- Electron (also WMI-created: NOT a child of this console) ----
Write-Host '[CursorMind] Starting Electron...'
$electronCmd = '"' + $exe + '" ' + ($elArgs -join ' ')
try {
  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $electronCmd; CurrentDirectory = $root
  }
  L ('electron wmi rc=' + $r.ReturnValue + ' pid=' + $r.ProcessId)
  if ($r.ReturnValue -ne 0) {
    Write-Host ('[CursorMind] WMI launch returned ' + $r.ReturnValue + ', falling back to Start-Process...')
    Start-Process -FilePath $exe -ArgumentList $elArgs -WorkingDirectory $root
    L 'electron fallback Start-Process'
  }
} catch {
  L ('electron wmi FAILED: ' + $_.Exception.Message)
  Start-Process -FilePath $exe -ArgumentList $elArgs -WorkingDirectory $root
}
Start-Sleep -Seconds 5

$now = Get-CimInstance Win32_Process -Filter "Name='electron.exe'" |
  Where-Object { $_.CommandLine -like '*node_modules\electron\dist\electron.exe*' }
if ($now) {
  foreach ($p in $now) {
    $parent = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $p.ParentProcessId)
    L ('electron pid=' + $p.ProcessId + ' parent=' + $p.ParentProcessId + ' parentName=' + $parent.Name)
  }
  Write-Host '[CursorMind] Running. Look for the tray icon (it may be under the ^ overflow).'
} else {
  L 'electron NOT found after wait'
  Write-Host '[CursorMind] Failed to start. Tail of .temp\hotkey.log:'
  if (Test-Path "$root\.temp\hotkey.log") { Get-Content "$root\.temp\hotkey.log" -Tail 25 }
  Read-Host 'Press Enter to close'
}