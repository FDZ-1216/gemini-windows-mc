$net="$env:windir\Microsoft.NET\Framework64\v4.0.30319"
New-Item -ItemType Directory -Force "$PSScriptRoot\..\bin" | Out-Null
& "$net\csc.exe" /nologo /target:winexe /platform:x64 "/r:$net\WPF\UIAutomationClient.dll" "/r:$net\WPF\UIAutomationTypes.dll" "/r:$net\WPF\WindowsBase.dll" "/out:$PSScriptRoot\..\bin\GeminiLocal.exe" "$PSScriptRoot\LocalAssistant.cs"
exit $LASTEXITCODE
