$ErrorActionPreference = "Stop"
$BaseDir = Split-Path -Parent $PSScriptRoot
$NodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
$NodeExe = if ($NodeCmd) { $NodeCmd.Source } else { Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe" }
if (-not (Test-Path $NodeExe)) { throw "Node.js not found. Please install Node.js >= 20 and ensure 'node' is in PATH." }

$sec1 = Read-Host "Enter new master passphrase (min 8 chars)" -AsSecureString
$sec2 = Read-Host "Confirm new master passphrase" -AsSecureString
$p1 = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec1))
$p2 = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec2))
if ($p1 -ne $p2) { throw "Passphrases do not match." }
if ($p1.Length -lt 8) { throw "Passphrase must be at least 8 characters." }

$env:MCP_RESET_NEW_PASS = $p1
$js = @"
import { loadOrCreateConfig, hashPassphrase, saveConfig } from "./src/config.mjs";
const cfg = await loadOrCreateConfig();
const { salt, hash } = hashPassphrase(process.env.MCP_RESET_NEW_PASS);
cfg.auth.passphraseSalt = salt;
cfg.auth.passphraseHash = hash;
await saveConfig(cfg);
console.log("Updated passphrase hash in config.json.");
"@
Push-Location $BaseDir
try {
  $js | & $NodeExe --input-type=module
} finally {
  Remove-Item Env:\MCP_RESET_NEW_PASS -ErrorAction SilentlyContinue
  Pop-Location
}
& (Join-Path $PSScriptRoot "stop.ps1")
Start-Sleep -Seconds 1
& (Join-Path $PSScriptRoot "start.ps1")
Write-Output "Passphrase reset complete and server restarted."
