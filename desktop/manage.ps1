param([ValidateSet("install","stop","uninstall","start")]$Action="install")
$ErrorActionPreference="Stop"
$root=Split-Path -Parent $PSScriptRoot
$exe=Join-Path $root "bin\GeminiLocal.exe"
$link=Join-Path ([Environment]::GetFolderPath("Startup")) "GeminiLocalAssistant.lnk"
$shell=New-Object -ComObject WScript.Shell
if($Action -in "uninstall","stop"){
  Get-Process GeminiLocal -ErrorAction SilentlyContinue | Where-Object Path -eq $exe | Stop-Process
  if($Action -eq "uninstall" -and (Test-Path -LiteralPath $link) -and $shell.CreateShortcut($link).TargetPath -eq $exe){
    Remove-Item -LiteralPath $link
  }
  return
}
if(!(Test-Path -LiteralPath $exe)){throw "Build desktop/build.ps1 first"}
if($Action -eq "install"){
  $sc=$shell.CreateShortcut($link)
  if($sc.TargetPath -and $sc.TargetPath -ne $exe){throw "Shortcut name in use"}
  $sc.TargetPath=$exe
  $sc.WorkingDirectory=Split-Path -Parent $exe
  $sc.Save()
}
Start-Process -FilePath $exe -WindowStyle Hidden
