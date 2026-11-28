param(
  [string]$IdlePng,
  [string]$BusyPng,
  [string]$StateFile,
  [string]$EventFile,
  [string]$MarkerFile
)

# 托盘旁车：Electron 自带 Tray 在当前 Win11 上不显示，这里用 WinForms NotifyIcon 替代。
# 图标用 PNG + Bitmap.GetHicon()（.NET Framework 对 PNG 压缩的 ICO 支持不好）。
# 由主进程通过 WMI 启动（父进程为 WmiPrvSE），因此不能用 stdout 管道：
#   - 点击事件追加到 ${EventFile}（主进程轮询读取）
#   - tooltip / 图标状态由主进程写入 ${StateFile}（本脚本轮询）

# 单实例：启动器 WMI 拉起和主进程 spawnSidecar 可能同时启动，只保留一个托盘旁车
$mutex = New-Object System.Threading.Mutex($false, 'CursorMindTraySidecar')
if (-not $mutex.WaitOne(0)) { exit 0 }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$script:quit = $false
$script:iconCache = @{}

$diagLog = Join-Path (Split-Path -Parent $PSScriptRoot) '.temp\tray-sidecar.log'
function DLog([string]$m) {
  try { Add-Content -Path $diagLog -Value ((Get-Date -Format 'HH:mm:ss') + ' ' + $m) -Encoding UTF8 } catch { }
}
function Emit([string]$action) {
  try {
    Add-Content -Path $EventFile -Value $action -Encoding UTF8
    DLog ('emit ' + $action)
  } catch { }
}
DLog ('start pid=' + $PID + ' idle=' + $IdlePng + ' exists=' + (Test-Path $IdlePng) + ' sta=' + [System.Threading.Thread]::CurrentThread.GetApartmentState())
if ($MarkerFile) {
  try { Set-Content -Path $MarkerFile -Value $PID -Encoding ASCII } catch { }
}

function Load-Icon([string]$pngPath) {
  if (-not (Test-Path $pngPath)) { return $null }
  try {
    $bmp = New-Object System.Drawing.Bitmap($pngPath)
    $script:iconCache[$pngPath] = $bmp
    return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
  } catch {
    return $null
  }
}

$ni = New-Object System.Windows.Forms.NotifyIcon
$idle = Load-Icon $IdlePng
if ($idle) { $ni.Icon = $idle } else { $ni.Icon = [System.Drawing.SystemIcons]::Application }
$ni.Text = 'CursorMind'
$ni.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

function Add-MenuItem([string]$text, [string]$action) {
  $it = New-Object System.Windows.Forms.ToolStripMenuItem($text)
  $it.Tag = $action
  $it.add_Click({
    $act = [string]$this.Tag
    Emit $act
    if ($act -eq 'quit') { $script:quit = $true }
  })
  $menu.Items.Add($it) | Out-Null
}

Add-MenuItem '召唤灵标' 'summon'
Add-MenuItem '新对话' 'newchat'
Add-MenuItem '看板' 'board'
Add-MenuItem '后台任务' 'bgtasks'
Add-MenuItem '自检演示' 'demo'
Add-MenuItem '设置…' 'settings'
$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null
Add-MenuItem '退出' 'quit'

$ni.ContextMenuStrip = $menu
$ni.add_MouseClick({
  param($s, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    Emit 'summon'
  }
})

$script:lastTip = ''
$script:lastIcon = 'idle'

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 400
$timer.add_Tick({
  if ($script:quit) { return }
  if (-not (Test-Path $StateFile)) { return }
  # 心跳看门狗：主进程每 5s 刷新状态文件；45s 没更新说明主进程没了 → 自行退出，
  # 避免留下「点了没反应」的孤儿图标。
  try {
    $age = ((Get-Date) - (Get-Item $StateFile).LastWriteTime).TotalSeconds
    if ($age -gt 45) { DLog ('heartbeat stale ' + [int]$age + 's -> exit'); $script:quit = $true; return }
  } catch { }
  try {
    $j = Get-Content $StateFile -Raw | ConvertFrom-Json
  } catch { return }
  if ($null -eq $j) { return }
  if ($j.quit -eq $true) {
    DLog 'state quit'
    $script:quit = $true
    return
  }
  if ($j.tooltip -and $j.tooltip -ne $script:lastTip) {
    $t = [string]$j.tooltip
    if ($t.Length -gt 63) { $t = $t.Substring(0, 63) }
    $ni.Text = $t
    $script:lastTip = $j.tooltip
  }
  if ($j.icon -and $j.icon -ne $script:lastIcon) {
    $path = if ($j.icon -eq 'busy') { $BusyPng } else { $IdlePng }
    $ic = Load-Icon $path
    if ($ic) { $ni.Icon = $ic }
    $script:lastIcon = $j.icon
  }
})
$timer.Start()

while (-not $script:quit) {
  [System.Windows.Forms.Application]::DoEvents()
  Start-Sleep -Milliseconds 80
}

$timer.Stop()
try { $ni.Visible = $false; $ni.Dispose() } catch { }
if ($MarkerFile) { try { Remove-Item $MarkerFile -Force -ErrorAction SilentlyContinue } catch { } }
DLog 'exit'
