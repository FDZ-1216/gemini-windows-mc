$ErrorActionPreference = "Continue"
$BaseDir = Split-Path -Parent $PSScriptRoot
$WatchdogScript = Join-Path $BaseDir "watchdog.mjs"
$ServerScript = Join-Path $BaseDir "server.mjs"
New-Item -ItemType Directory -Force -Path (Join-Path $BaseDir "logs") | Out-Null
New-Item -ItemType File -Force -Path (Join-Path $BaseDir "logs\service.stopped") -ErrorAction Stop | Out-Null
$monitor = Join-Path $BaseDir "bin\GeminiMonitor.exe"
Get-Process GeminiMonitor -ErrorAction SilentlyContinue | Where-Object Path -eq $monitor | Stop-Process

# Stop watchdog first so it does not respawn server.mjs
$wdProcs = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*$WatchdogScript*" }
foreach ($p in $wdProcs) {
  Write-Output "[Watchdog] Stopping PID $($p.ProcessId)..."
  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}

$nodeProcs = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*$ServerScript*" }
foreach ($p in $nodeProcs) {
  Write-Output "[MCP] Stopping PID $($p.ProcessId)..."
  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}

$cfProcs = Get-CimInstance Win32_Process -Filter "Name = 'cloudflared.exe'" | Where-Object { $_.CommandLine -like "*$BaseDir*" }
foreach ($p in $cfProcs) {
  Write-Output "[Tunnel] Stopping PID $($p.ProcessId)..."
  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}

Write-Output "Stopped."
