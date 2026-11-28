# CursorMind: `~` key polling sidecar (ASCII only on purpose: PS 5.1 reads UTF-8 .ps1 as ANSI).
# Spawned by scripts/start.ps1 via WMI (parent = WmiPrvSE), NOT by Electron: processes spawned by
# Electron on this machine cannot read global key state / cannot create tray icons (verified 2026-11-27).
# Writes down/up edges to an event file; exits when the app heartbeat file disappears (app quit).
param(
  [Parameter(Mandatory = $true)][string]$EventFile,
  [Parameter(Mandatory = $true)][string]$MarkerFile,
  [Parameter(Mandatory = $true)][string]$HeartbeatFile
)
$ErrorActionPreference = 'Continue'

# 单实例：启动器/主进程可能各拉起一个，只保留一个轮询旁车
$mutex = New-Object System.Threading.Mutex($false, 'CursorMindTildeSidecar')
if (-not $mutex.WaitOne(0)) { exit 0 }

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class TildeKeyState {
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
}
"@

try { Set-Content -Path $MarkerFile -Value $PID -Encoding ASCII } catch { }
try { Set-Content -Path $EventFile -Value '' -Encoding UTF8 } catch { }

$wasDown = $false
while ($true) {
  $raw = 0
  try { $raw = [TildeKeyState]::GetAsyncKeyState(0xC0) } catch { }
  $down = (($raw -band 0x8000) -ne 0)
  if ($down -and -not $wasDown) {
    $wasDown = $true
    try { Add-Content -Path $EventFile -Value 'down' -Encoding UTF8 } catch { }
  } elseif ((-not $down) -and $wasDown) {
    $wasDown = $false
    try { Add-Content -Path $EventFile -Value 'up' -Encoding UTF8 } catch { }
  }
  # Exit when the app stops refreshing its heartbeat (app quit / crashed), so no orphan poller.
  try {
    if (-not (Test-Path $HeartbeatFile)) { exit }
    $age = ((Get-Date) - (Get-Item $HeartbeatFile).LastWriteTime).TotalSeconds
    if ($age -gt 20) { exit }
  } catch { exit }
  Start-Sleep -Milliseconds 20
}
