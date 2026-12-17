$StartupDir = [Environment]::GetFolderPath("Startup")
$LnkPath = Join-Path $StartupDir "GeminiWindowsMCP.lnk"
if (Test-Path -LiteralPath $LnkPath) {
  Remove-Item -LiteralPath $LnkPath -Force
  Write-Output "Removed autostart shortcut: $LnkPath"
} else {
  Write-Output "Autostart shortcut not found."
}
