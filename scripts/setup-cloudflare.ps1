param(
  [string]$Hostname = "",
  [string]$TunnelName = "gemini-windows-mcp"
)
$ErrorActionPreference = "Stop"
$BaseDir = Split-Path -Parent $PSScriptRoot
$Cloudflared = Join-Path $BaseDir "bin\cloudflared.exe"
$CfDir = Join-Path $env:USERPROFILE ".cloudflared"
$CertPath = Join-Path $CfDir "cert.pem"
$CfConfig = Join-Path $BaseDir "cloudflared-config.yml"
$CfgPath = Join-Path $BaseDir "config.json"

if (-not (Test-Path $CertPath)) {
  Write-Output "[1/5] Opening Cloudflare login in your browser to authorize your domain..."
  & $Cloudflared tunnel login
  if (-not (Test-Path $CertPath)) {
    throw "Cloudflare login did not produce $CertPath."
  }
} else {
  Write-Output "[1/5] Found existing Cloudflare origin certificate at $CertPath."
}

Write-Output "[2/5] Checking or creating Named Tunnel '$TunnelName'..."
$listJson = & $Cloudflared tunnel list --output json | ConvertFrom-Json
$tunnel = $listJson | Where-Object { $_.name -eq $TunnelName -and -not $_.deleted_at } | Select-Object -First 1
if (-not $tunnel) {
  & $Cloudflared tunnel create $TunnelName
  $listJson = & $Cloudflared tunnel list --output json | ConvertFrom-Json
  $tunnel = $listJson | Where-Object { $_.name -eq $TunnelName -and -not $_.deleted_at } | Select-Object -First 1
}
if (-not $tunnel) { throw "Failed to create or locate tunnel '$TunnelName'." }
$tunnelId = $tunnel.id
$credFile = Join-Path $CfDir "$tunnelId.json"
if (-not (Test-Path $credFile)) {
  throw "Tunnel credentials file missing: $credFile"
}
Write-Output "Tunnel ID: $tunnelId"

if (-not $Hostname) {
  $Hostname = Read-Host "Enter your full fixed hostname on Cloudflare (e.g. gemini-mcp.yourdomain.com)"
}
$Hostname = $Hostname.Trim().ToLower() -replace '^https?://','' -replace '/.*$',''
if (-not $Hostname) { throw "Hostname is required." }

Write-Output "[3/5] Routing DNS $Hostname -> tunnel $TunnelName..."
& $Cloudflared tunnel route dns --overwrite-dns $TunnelName $Hostname

Write-Output "[4/5] Writing $CfConfig and updating config.json..."
$yaml = @"
tunnel: $tunnelId
credentials-file: $credFile
protocol: http2

ingress:
  - hostname: $Hostname
    service: http://127.0.0.1:41829
  - service: http_status:404
"@
[IO.File]::WriteAllText($CfConfig, $yaml, [Text.UTF8Encoding]::new($false))

if (Test-Path $CfgPath) {
  $cfg = Get-Content $CfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $cfg.publicBaseUrl = "https://$Hostname"
  $jsonOut = $cfg | ConvertTo-Json -Depth 10
  [IO.File]::WriteAllText($CfgPath, $jsonOut + "`n", [Text.UTF8Encoding]::new($false))
}

Write-Output "[5/5] Restarting MCP server & Cloudflare Named Tunnel..."
& (Join-Path $PSScriptRoot "stop.ps1")
Start-Sleep -Seconds 1
& (Join-Path $PSScriptRoot "start.ps1")
Write-Output ""
Write-Output "DONE! Fixed MCP URL: https://$Hostname/mcp"
