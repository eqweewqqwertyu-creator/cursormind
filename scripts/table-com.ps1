# CursorMind: thin COM helper for live Excel/WPS table edits.
# ASCII-only on purpose (PS 5.1 reads UTF-8 .ps1 as ANSI).
# Reads a UTF-8 JSON request file (path in -RequestFile), writes one JSON object to stdout.
# Actions: selection | insert_rows | delete_rows | insert_cols | delete_cols
param(
  [Parameter(Mandatory = $true)][string]$RequestFile
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Get-AppInstance {
  param($Hwnd)
  $list = @()
  foreach ($id in @('Excel.Application', 'Ket.Application')) {
    try {
      $app = [Runtime.InteropServices.Marshal]::GetActiveObject($id)
      if ($app) { $list += [pscustomobject]@{ app = $app; id = $id } }
    } catch { }
  }
  if ($list.Count -eq 0) { return $null }
  if ($Hwnd) {
    $want = [long]$Hwnd
    foreach ($c in $list) {
      try {
        if ([long]$c.app.ActiveWindow.Hwnd -eq $want) { return $c }
      } catch { }
    }
  }
  return $list[0]
}

try {
  $req = [IO.File]::ReadAllText($RequestFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
  $found = Get-AppInstance -Hwnd $req.hwnd
  if (-not $found) {
    @{ ok = $false; stage = 'attach'; error = 'no running Excel or WPS instance' } | ConvertTo-Json -Compress
    exit 1
  }
  $app = $found.app
  $wb = $app.ActiveWorkbook
  $ws = $app.ActiveSheet
  if (-not $wb -or -not $ws) {
    @{ ok = $false; stage = 'attach'; error = 'no active workbook' } | ConvertTo-Json -Compress
    exit 1
  }
  $action = [string]$req.action

  if ($action -eq 'selection') {
    $sel = $app.Selection
    $selAddr = $sel.Address($false, $false)
    $rows = [int]$sel.Rows.Count
    $cols = [int]$sel.Columns.Count
    $via = 'selection'
    if ($req.rect) {
      $scale = 1.0
      if ($req.scale) { $scale = [double]$req.scale }
      $x1 = [int][math]::Round(([double]$req.rect.x) * $scale)
      $y1 = [int][math]::Round(([double]$req.rect.y) * $scale)
      $x2 = [int][math]::Round(([double]$req.rect.x + [double]$req.rect.width) * $scale)
      $y2 = [int][math]::Round(([double]$req.rect.y + [double]$req.rect.height) * $scale)
      try {
        $c1 = $app.ActiveWindow.RangeFromPoint($x1, $y1)
        $c2 = $app.ActiveWindow.RangeFromPoint($x2, $y2)
        $r = $app.Range($c1, $c2)
        $rAddr = $r.Address($false, $false)
        $rRows = [int]$r.Rows.Count
        $rCols = [int]$r.Columns.Count
        # Prefer the user's explicit multi-cell selection; otherwise use the lasso rect.
        if (($rows * $cols) -le 1 -and ($rRows * $rCols) -ge 1) {
          $selAddr = $rAddr
          $rows = $rRows
          $cols = $rCols
          $via = 'rect'
        }
      } catch { }
    }
    @{
      ok = $true; stage = 'ok'; app = $found.id
      workbook = $wb.Name; sheet = $ws.Name
      address = $selAddr; rows = $rows; cols = $cols; via = $via
      selection = $sel.Address($false, $false)
      used_range = $ws.UsedRange.Address($false, $false)
    } | ConvertTo-Json -Compress
    exit 0
  }

  if ($action -eq 'insert_rows' -or $action -eq 'delete_rows') {
    $row = [int]$req.row
    $count = [int]$req.count
    if ($row -lt 1) { throw 'row must be >= 1' }
    if ($count -lt 1) { $count = 1 }
    $sheetObj = $app.Worksheets.Item([string]$req.sheet)
    $target = $sheetObj.Rows("$row`:$($row + $count - 1)")
    $app.ScreenUpdating = $false
    try {
      if ($action -eq 'insert_rows') { $null = $target.Insert() } else { $null = $target.Delete() }
    } finally {
      $app.ScreenUpdating = $true
    }
    @{ ok = $true; stage = 'ok'; action = $action; workbook = $wb.Name; sheet = [string]$req.sheet; row = $row; count = $count } | ConvertTo-Json -Compress
    exit 0
  }

  if ($action -eq 'insert_cols' -or $action -eq 'delete_cols') {
    $count = [int]$req.count
    if ($count -lt 1) { $count = 1 }
    $sheetObj = $app.Worksheets.Item([string]$req.sheet)
    $colRange = $sheetObj.Range([string]$req.col + '1').EntireColumn
    if ($count -gt 1) {
      $last = $sheetObj.Cells(1, $colRange.Column + $count - 1)
      $colRange = $sheetObj.Range($sheetObj.Cells(1, $colRange.Column), $last).EntireColumn
    }
    $app.ScreenUpdating = $false
    try {
      if ($action -eq 'insert_cols') { $null = $colRange.Insert() } else { $null = $colRange.Delete() }
    } finally {
      $app.ScreenUpdating = $true
    }
    @{ ok = $true; stage = 'ok'; action = $action; workbook = $wb.Name; sheet = [string]$req.sheet; col = [string]$req.col; count = $count } | ConvertTo-Json -Compress
    exit 0
  }

  @{ ok = $false; stage = 'usage'; error = 'unknown action: ' + $action } | ConvertTo-Json -Compress
  exit 2
} catch {
  @{ ok = $false; stage = 'com'; error = $_.Exception.Message } | ConvertTo-Json -Compress
  exit 1
}