param(
  [ValidateSet("always_allow", "write_auto", "strict")]
  [string]$Mode = "always_allow"
)
$ErrorActionPreference = "Stop"
$BaseDir = Split-Path -Parent $PSScriptRoot
$CfgPath = Join-Path $BaseDir "config.json"

$approval = switch ($Mode) {
  "always_allow" { @{ requireLocalApprovalForWrite = $false; requireLocalApprovalForDelete = $false; requireLocalApprovalForCommand = $false; timeoutSeconds = 90 } }
  "write_auto"   { @{ requireLocalApprovalForWrite = $false; requireLocalApprovalForDelete = $true;  requireLocalApprovalForCommand = $true;  timeoutSeconds = 90 } }
  "strict"       { @{ requireLocalApprovalForWrite = $true;  requireLocalApprovalForDelete = $true;  requireLocalApprovalForCommand = $true;  timeoutSeconds = 90 } }
}

$updatedLive = $false
try {
  $body = @{ approval = $approval } | ConvertTo-Json -Depth 4
  $r = Invoke-RestMethod -TimeoutSec 3 -Method Post -Uri "http://127.0.0.1:41829/local-admin/api/settings" -ContentType "application/json" -Body $body
  if ($r.ok) { $updatedLive = $true }
} catch {}

if (-not $updatedLive -and (Test-Path $CfgPath)) {
  $cfg = Get-Content $CfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $cfg.approval.requireLocalApprovalForWrite = $approval.requireLocalApprovalForWrite
  $cfg.approval.requireLocalApprovalForDelete = $approval.requireLocalApprovalForDelete
  $cfg.approval.requireLocalApprovalForCommand = $approval.requireLocalApprovalForCommand
  [IO.File]::WriteAllText($CfgPath, ($cfg | ConvertTo-Json -Depth 10) + "`n", [Text.UTF8Encoding]::new($false))
}

Write-Output "=== Local Approval Policy Updated ($Mode) ==="
Write-Output ("Write / Edit : " + ($(if ($approval.requireLocalApprovalForWrite) { "Popup Required" } else { "Always Allow (No Popup)" })))
Write-Output ("Delete       : " + ($(if ($approval.requireLocalApprovalForDelete) { "Popup Required" } else { "Always Allow (No Popup)" })))
Write-Output ("PowerShell   : " + ($(if ($approval.requireLocalApprovalForCommand) { "Popup Required" } else { "Always Allow (No Popup)" })))
Write-Output ("Applied      : " + ($(if ($updatedLive) { "Live (immediate)" } else { "Saved to config.json" })))
