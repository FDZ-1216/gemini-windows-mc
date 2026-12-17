$ErrorActionPreference = "Stop"
$StartScript = Join-Path $PSScriptRoot "start.ps1"
$BaseDir = Split-Path -Parent $PSScriptRoot
$StartupDir = [Environment]::GetFolderPath("Startup")
$LnkPath = Join-Path $StartupDir "GeminiWindowsMCP.lnk"

$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($LnkPath)
$sc.TargetPath = "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
$sc.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$StartScript`""
$sc.WorkingDirectory = $BaseDir
$sc.WindowStyle = 7
$sc.Description = "Start Windows Local Agent MCP Server and Cloudflare Fixed Tunnel"
$sc.Save()
Write-Output "Installed logon autostart shortcut at: $LnkPath"
