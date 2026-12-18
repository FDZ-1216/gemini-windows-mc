$net="$env:windir\Microsoft.NET\Framework64\v4.0.30319"
New-Item -ItemType Directory -Force "$PSScriptRoot\..\bin" | Out-Null
& "$net\csc.exe" /nologo /target:winexe /platform:x64 /r:System.Management.dll /r:System.Web.Extensions.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll "/out:$PSScriptRoot\..\bin\GeminiMonitor.exe" "$PSScriptRoot\GeminiMonitor.cs"
exit $LASTEXITCODE
