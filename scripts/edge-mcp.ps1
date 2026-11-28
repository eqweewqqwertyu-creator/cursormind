# CursorMind: resident Edge MCP launcher (stdio).
# Reuses one Edge instance on CDP port 9222 so the browser window, tabs and logins
# survive across dsh tasks. If Edge is not running, starts it with a dedicated profile.
# stdout is reserved for the MCP server; diagnostics go to stderr.
$ErrorActionPreference = 'Stop'
$port = 9222
$profileDir = Join-Path $env:APPDATA 'cursormind\edge-profile'
$node = Join-Path $env:USERPROFILE '.local\node\node.exe'
if (-not (Test-Path $node)) { $node = 'node' }
$cli = Join-Path $env:USERPROFILE '.local\mcp\playwright\node_modules\@playwright\mcp\cli.js'
if (-not (Test-Path $cli)) {
  [Console]::Error.WriteLine('playwright mcp cli not found: ' + $cli)
  exit 2
}

function Test-Cdp {
  try {
    $c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    return [bool]$c
  } catch {
    return $false
  }
}

if (-not (Test-Cdp)) {
  $edge = $null
  foreach ($p in @(
    'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
    'C:\Program Files\Microsoft\Edge\Application\msedge.exe'
  )) {
    if (Test-Path $p) { $edge = $p; break }
  }
  if (-not $edge) {
    try { $edge = (Get-Command msedge -ErrorAction SilentlyContinue).Source } catch { }
  }
  if (-not $edge) {
    [Console]::Error.WriteLine('Microsoft Edge not found; cannot start the CDP browser')
    exit 3
  }
  if (-not (Test-Path $profileDir)) {
    New-Item -ItemType Directory -Path $profileDir -Force | Out-Null
  }
  Start-Process -FilePath $edge -ArgumentList @(
    "--remote-debugging-port=$port",
    "--user-data-dir=$profileDir",
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank'
  ) | Out-Null
  for ($i = 0; $i -lt 60; $i++) {
    if (Test-Cdp) { break }
    Start-Sleep -Milliseconds 250
  }
}

& $node $cli --cdp-endpoint ("http://127.0.0.1:{0}" -f $port) --ignore-roots
exit $LASTEXITCODE