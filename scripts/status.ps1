$BaseDir = Split-Path -Parent $PSScriptRoot
$CfgPath = Join-Path $BaseDir "config.json"
$ServerScript = Join-Path $BaseDir "server.mjs"

$nodeProcs = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*$ServerScript*" })

Write-Output "=== Windows Local Agent MCP Status ==="
Write-Output ("MCP Server : " + ($(if ($nodeProcs.Count -gt 0) { "RUNNING (PID: $($nodeProcs.ProcessId -join ', '))" } else { "STOPPED" })))

if (Test-Path $CfgPath) {
  $cfg = Get-Content $CfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
  Write-Output ("Local Admin: http://127.0.0.1:$($cfg.port)/local-admin")
  Write-Output ("Public MCP : " + ($(if ($cfg.publicBaseUrl) { "$($cfg.publicBaseUrl)$($cfg.mcpPath)" } else { "(Not configured)" })))
  Write-Output ("Approval   : Write=$($cfg.approval.requireLocalApprovalForWrite), Delete=$($cfg.approval.requireLocalApprovalForDelete), PowerShell=$($cfg.approval.requireLocalApprovalForCommand)")
  Write-Output ("Roots      : " + ($cfg.allowedRoots -join "; "))
}

try {
  $st = Invoke-RestMethod -TimeoutSec 4 -Uri "http://127.0.0.1:41829/local-admin/api/state"
  Write-Output ("CF Relay   : " + ($(if ($st.relay.connected) { "CONNECTED ($($st.relay.activeSlots)/$($st.relay.totalSlots) dual slots -> $($st.relay.relayUrl))" } else { "DISCONNECTED ($($st.relay.lastError))" })))
  Write-Output ("OAuth      : Clients=$($st.oauth.clientCount), ActiveAccessTokens=$($st.oauth.activeAccessTokens), ActiveRefreshTokens=$($st.oauth.activeRefreshTokens)")
} catch {
  Write-Output "Health     : UNREACHABLE"
}
