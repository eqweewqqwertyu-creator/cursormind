# CursorMind launcher: build -> start tray sidecar via WMI -> start Electron via WMI
# Everything long-running is created through WMI so closing this window never kills it.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$temp = Join-Path $root '.temp'
if (-not (Test-Path $temp)) { New-Item -ItemType Directory -Path $temp | Out-Null }

# 单实例：双击多次时第二次直接退出，避免并行 build/启动产生多套 Electron 和终端
$mutex = New-Object System.Threading.Mutex($false, 'CursorMindLauncher')
if (-not $mutex.WaitOne(0)) { exit 0 }

$launchLog = Join-Path $temp 'launch.log'
function L([string]$m) {
  try { Add-Content -Path $launchLog -Value ((Get-Date -Format 'HH:mm:ss') + ' ' + $m) -Encoding UTF8 } catch { }
}
# 启动无控制台窗口的 PowerShell 旁车：CreateNoWindow 避免 Win11 默认终端（Windows Terminal）
# 为每个旁车开一个可见窗口；WMI Create / -WindowStyle Hidden 都压不住 WT。
function Start-HiddenPS([string]$label, [string]$arguments, [string]$workdir) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'powershell.exe'
  $psi.Arguments = $arguments
  $psi.WorkingDirectory = $workdir
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.WindowStyle = 'Hidden'
  try {
    $p = [System.Diagnostics.Process]::Start($psi)
    L ($label + ' pid=' + $p.Id + ' (CreateNoWindow)')
  } catch {
    L ($label + ' FAILED: ' + $_.Exception.Message)
  }
}
Set-Content -Path $launchLog -Value ('=== ' + (Get-Date -Format s) + ' launcher pid=' + $PID) -Encoding UTF8

Write-Host '[CursorMind] Building helper...'
node "$root\scripts\build-helper.js"

Write-Host '[CursorMind] Building TypeScript...'
node "$root\node_modules\typescript\bin\tsc"
L ('tsc exit=' + $LASTEXITCODE)
if ($LASTEXITCODE -ne 0) {
  Write-Host '[CursorMind] Build failed.'
  try {
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show('灵标编译失败，详情见 .temp\launch.log', 'CursorMind', 'OK', 'Error') | Out-Null
  } catch { }
  exit 1
}

$exe = Join-Path $root 'node_modules\electron\dist\electron.exe'
# 复原：Chromium 沙箱、崩溃上报、GPU 硬件加速全部恢复默认。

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

# ---- Tilde key sidecar: WH_KEYBOARD_LL hook (swallows ~ so the IME cannot insert ·) ----
# Must be launched by the launcher (not Electron): this machine's Electron-spawned children
# cannot receive the global low-level hook. Fallback to the old polling sidecar if the exe
# is missing (csc unavailable).
$tildeEvent = Join-Path $temp 'tilde-events.log'
$tildeMarker = Join-Path $temp 'tilde-sidecar.alive'
$tildeHeartbeat = Join-Path $temp 'tilde-heartbeat'
Remove-Item $tildeEvent, $tildeMarker, $tildeHeartbeat -Force -ErrorAction SilentlyContinue
Set-Content -Path $tildeHeartbeat -Value '0' -Encoding ASCII
$tildeHookExe = Join-Path $root 'dist\helper\CursorMindHook.exe'
if (Test-Path $tildeHookExe) {
  try {
    $hookArgs = @($root, '--persist', '--event-file', $tildeEvent, '--marker-file', $tildeMarker, '--heartbeat-file', $tildeHeartbeat)
    $hookProc = Start-Process -FilePath $tildeHookExe -ArgumentList $hookArgs -WorkingDirectory $root -WindowStyle Hidden -PassThru -ErrorAction Stop
    L ('tilde hook pid=' + $hookProc.Id)
  } catch {
    L ('tilde hook FAILED: ' + $_.Exception.Message)
  }
} else {
  L 'tilde hook exe missing -> polling fallback'
  $tildeScript = Join-Path $root 'scripts\tilde-sidecar.ps1'
  $tildeArgs = '-NoProfile -ExecutionPolicy Bypass -File "' + $tildeScript + '"' +
    ' -EventFile "' + $tildeEvent + '" -MarkerFile "' + $tildeMarker + '"' +
    ' -HeartbeatFile "' + $tildeHeartbeat + '"'
  Start-HiddenPS 'tilde sidecar' $tildeArgs $root
}

# ---- Resident Edge for the browser MCP (CDP 9222; window/tabs/logins survive) ----
$edgePort = 9222
$edgeProfile = Join-Path $env:APPDATA 'cursormind\edge-profile'
$edgeExe = $null
foreach ($p in @(
  'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
  'C:\Program Files\Microsoft\Edge\Application\msedge.exe'
)) {
  if (Test-Path $p) { $edgeExe = $p; break }
}
if (-not $edgeExe) {
  try { $edgeExe = (Get-Command msedge -ErrorAction SilentlyContinue).Source } catch { }
}
$edgeListening = $null
try { $edgeListening = Get-NetTCPConnection -LocalPort $edgePort -State Listen -ErrorAction SilentlyContinue } catch { }
if (-not $edgeListening -and $edgeExe) {
  if (-not (Test-Path $edgeProfile)) { New-Item -ItemType Directory -Path $edgeProfile -Force | Out-Null }
  try {
    Start-Process -FilePath $edgeExe -ArgumentList @(
      "--remote-debugging-port=$edgePort",
      "--user-data-dir=$edgeProfile",
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank'
    ) | Out-Null
    L 'edge resident started'
  } catch {
    L ('edge resident FAILED: ' + $_.Exception.Message)
  }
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
$sidecarArgs = '-NoProfile -STA -ExecutionPolicy Bypass -File "' + $sidecar + '"' +
  ' -IdlePng "' + $idlePng + '" -BusyPng "' + $busyPng + '"' +
  ' -StateFile "' + $stateFile + '" -EventFile "' + $eventFile + '" -MarkerFile "' + $markerFile + '"'
Start-HiddenPS 'tray sidecar' $sidecarArgs $root
Write-Host '[CursorMind] Tray sidecar requested (it appears under the ^ overflow).'

# ---- Electron ----
# 用绝对 app 路径 + Start-Process：不再经过 cmd（代码页/引号会把 '.' 吃掉，
# 结果拉起 Electron 默认空白窗口）。子进程独立于本控制台，关闭启动器不会带走应用。
Write-Host '[CursorMind] Starting Electron...'
$logBefore = (Get-Item "$root\.temp\hotkey.log" -ErrorAction SilentlyContinue).LastWriteTime
try {
  $proc = Start-Process -FilePath $exe -ArgumentList @($root) -WorkingDirectory $root -PassThru -ErrorAction Stop
  L ('electron Start-Process pid=' + $proc.Id)
} catch {
  L ('electron Start-Process FAILED: ' + $_.Exception.Message)
  try {
    $ec = '"' + $exe + '" "' + $root + '"'
    $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $ec; CurrentDirectory = $root }
    L ('electron wmi rc=' + $r.ReturnValue + ' pid=' + $r.ProcessId)
  } catch { L ('electron wmi FAILED: ' + $_.Exception.Message) }
}

$now = $null
$logAfter = $logBefore
for ($i = 0; $i -lt 12; $i++) {
  Start-Sleep -Seconds 1
  $now = Get-CimInstance Win32_Process -Filter "Name='electron.exe'" |
    Where-Object { $_.CommandLine -like '*node_modules\electron\dist\electron.exe*' }
  $logAfter = (Get-Item "$root\.temp\hotkey.log" -ErrorAction SilentlyContinue).LastWriteTime
  if ($now -and $logAfter -gt $logBefore) { break }
}

if ($now -and $logAfter -gt $logBefore) {
  foreach ($p in $now) {
    $parent = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $p.ParentProcessId)
    L ('electron pid=' + $p.ProcessId + ' parent=' + $p.ParentProcessId + ' parentName=' + $parent.Name)
  }
  Write-Host '[CursorMind] Running. Look for the tray icon (it may be under the ^ overflow).'
} else {
  L 'electron NOT found / hotkey.log not updated after wait'
  # 清掉可能被拉起来的默认 Electron 空白窗口
  $now | ForEach-Object { taskkill /PID $_.ProcessId /T /F | Out-Null }
  Write-Host '[CursorMind] Failed to start. Tail of .temp\hotkey.log:'
  if (Test-Path "$root\.temp\hotkey.log") { Get-Content "$root\.temp\hotkey.log" -Tail 25 }
  try {
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show('灵标启动失败，详情见 .temp\launch.log / hotkey.log', 'CursorMind', 'OK', 'Error') | Out-Null
  } catch { }
}
$mutex.ReleaseMutex()
exit 0