$ErrorActionPreference = "Stop"
$BaseDir = Split-Path -Parent $PSScriptRoot
$NodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
$NodeExe = if ($NodeCmd) { $NodeCmd.Source } else { Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe" }
if (-not (Test-Path $NodeExe)) { throw "Node.js not found. Please install Node.js >= 20 and ensure 'node' is in PATH." }
$WatchdogScript = Join-Path $BaseDir "watchdog.mjs"
$ServerScript = Join-Path $BaseDir "server.mjs"
$LogsDir = Join-Path $BaseDir "logs"
New-Item -ItemType Directory -Force -Path $LogsDir | Out-Null

$existing = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*$WatchdogScript*" -or $_.CommandLine -like "*$ServerScript*" }
if ($existing) {
  Write-Output "[MCP] Already running (PID $($existing.ProcessId -join ', '))."
} else {
  $p = Start-Process -FilePath $NodeExe -ArgumentList "`"$WatchdogScript`"" -WorkingDirectory $BaseDir -WindowStyle Hidden -PassThru
  Start-Sleep -Seconds 3
  Write-Output "[MCP] Started watchdog + server + dual-slot Cloudflare relay (Watchdog PID $($p.Id))."
}
