import { spawn } from "node:child_process";

let approvalQueue = Promise.resolve();

const PS_DIALOG_SCRIPT = `
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class McpWinShow {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
[System.Windows.Forms.Application]::EnableVisualStyles()

$json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:MCP_APPROVAL_PAYLOAD))
$data = $json | ConvertFrom-Json

$form = New-Object System.Windows.Forms.Form
$form.Text = "Gemini Windows MCP - 操作确认"
$form.Size = New-Object System.Drawing.Size(720, 460)
$form.MinimumSize = New-Object System.Drawing.Size(640, 380)
$form.StartPosition = "CenterScreen"
$form.TopMost = $true
$form.ShowInTaskbar = $true
$form.BackColor = [System.Drawing.Color]::FromArgb(248, 250, 252)
$form.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 9.5)

$banner = New-Object System.Windows.Forms.Panel
$banner.Dock = "Top"
$banner.Height = 56
if ($data.isDangerous) {
  $banner.BackColor = [System.Drawing.Color]::FromArgb(185, 28, 28)
} else {
  $banner.BackColor = [System.Drawing.Color]::FromArgb(180, 83, 9)
}

$titleLbl = New-Object System.Windows.Forms.Label
$titleLbl.Text = [string]$data.actionTitle
$titleLbl.ForeColor = [System.Drawing.Color]::White
$titleLbl.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 12, [System.Drawing.FontStyle]::Bold)
$titleLbl.AutoSize = $true
$titleLbl.Location = New-Object System.Drawing.Point(16, 15)
$banner.Controls.Add($titleLbl)

$summaryLbl = New-Object System.Windows.Forms.Label
$summaryLbl.Text = [string]$data.summary
$summaryLbl.Location = New-Object System.Drawing.Point(16, 70)
$summaryLbl.Size = New-Object System.Drawing.Size(672, 44)
$summaryLbl.Anchor = "Top,Left,Right"

$box = New-Object System.Windows.Forms.TextBox
$box.Multiline = $true
$box.ReadOnly = $true
$box.ScrollBars = "Both"
$box.WordWrap = $false
$box.Font = New-Object System.Drawing.Font("Consolas", 10)
$box.BackColor = [System.Drawing.Color]::FromArgb(15, 23, 42)
$box.ForeColor = [System.Drawing.Color]::FromArgb(226, 232, 240)
$box.Location = New-Object System.Drawing.Point(16, 120)
$box.Size = New-Object System.Drawing.Size(672, 225)
$box.Anchor = "Top,Bottom,Left,Right"
$box.Text = [string]$data.details

$script:remaining = [int]$data.timeoutSeconds
if ($script:remaining -lt 10) { $script:remaining = 60 }

$timerLbl = New-Object System.Windows.Forms.Label
$timerLbl.Text = "剩余 $($script:remaining) 秒（超时自动拒绝）"
$timerLbl.ForeColor = [System.Drawing.Color]::FromArgb(100, 116, 139)
$timerLbl.Location = New-Object System.Drawing.Point(16, 366)
$timerLbl.Size = New-Object System.Drawing.Size(260, 24)
$timerLbl.Anchor = "Bottom,Left"

$script:decision = "denied"

$denyBtn = New-Object System.Windows.Forms.Button
$denyBtn.Text = "拒绝 (Esc)"
$denyBtn.Size = New-Object System.Drawing.Size(110, 36)
$denyBtn.Location = New-Object System.Drawing.Point(312, 360)
$denyBtn.Anchor = "Bottom,Right"
$denyBtn.BackColor = [System.Drawing.Color]::White
$denyBtn.Add_Click({
  $script:decision = "denied"
  $form.Close()
})

$allowBtn = New-Object System.Windows.Forms.Button
$allowBtn.Text = "允许本次操作"
$allowBtn.Size = New-Object System.Drawing.Size(124, 36)
$allowBtn.Location = New-Object System.Drawing.Point(430, 360)
$allowBtn.Anchor = "Bottom,Right"
$allowBtn.BackColor = [System.Drawing.Color]::FromArgb(22, 163, 74)
$allowBtn.ForeColor = [System.Drawing.Color]::White
$allowBtn.FlatStyle = "Flat"
$allowBtn.Add_Click({
  $script:decision = "approved"
  $form.Close()
})

$alwaysBtn = New-Object System.Windows.Forms.Button
$alwaysBtn.Text = "一直允许此类"
$alwaysBtn.Size = New-Object System.Drawing.Size(126, 36)
$alwaysBtn.Location = New-Object System.Drawing.Point(562, 360)
$alwaysBtn.Anchor = "Bottom,Right"
$alwaysBtn.BackColor = [System.Drawing.Color]::FromArgb(37, 99, 235)
$alwaysBtn.ForeColor = [System.Drawing.Color]::White
$alwaysBtn.FlatStyle = "Flat"
$alwaysBtn.Add_Click({
  $script:decision = "always_allow"
  $form.Close()
})

$form.AcceptButton = $denyBtn
$form.CancelButton = $denyBtn

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1000
$timer.Add_Tick({
  $script:remaining--
  if ($script:remaining -le 0) {
    $timer.Stop()
    $script:decision = "timeout"
    $form.Close()
  } else {
    $timerLbl.Text = "剩余 $($script:remaining) 秒（超时自动拒绝）"
  }
})

$form.Add_Shown({
  [McpWinShow]::ShowWindow($form.Handle, 5) | Out-Null
  $form.Activate()
  [McpWinShow]::SetForegroundWindow($form.Handle) | Out-Null
  $timer.Start()
})

$form.Controls.AddRange(@($banner, $summaryLbl, $box, $timerLbl, $denyBtn, $allowBtn, $alwaysBtn))
[void]$form.ShowDialog()
$timer.Stop()
[Console]::WriteLine("DECISION:" + $script:decision)
`;

function runDialogOnce({ actionTitle, summary, details, isDangerous = false, timeoutSeconds = 90 }) {
  return new Promise((resolve) => {
    const payload = Buffer.from(JSON.stringify({
      actionTitle,
      summary: String(summary || "").replace(/\r?\n/g, "\r\n"),
      details: String(details || "").slice(0, 12000).replace(/\r?\n/g, "\r\n"),
      isDangerous: Boolean(isDangerous),
      timeoutSeconds
    }), "utf8").toString("base64");

    const encodedScript = Buffer.from(PS_DIALOG_SCRIPT, "utf16le").toString("base64");
    const child = spawn("powershell.exe", [
      "-NoProfile",
      "-STA",
      "-WindowStyle", "Hidden",
      "-EncodedCommand", encodedScript
    ], {
      env: { ...process.env, MCP_APPROVAL_PAYLOAD: payload },
      windowsHide: true
    });

    let stdout = "";
    let stderr = "";
    const killTimer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      resolve({ approved: false, reason: "timeout" });
    }, (timeoutSeconds + 15) * 1000);

    child.stdout.on("data", chunk => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", chunk => { stderr += chunk.toString("utf8"); });
    child.on("error", err => {
      clearTimeout(killTimer);
      resolve({ approved: false, reason: `popup_error: ${err.message}` });
    });
    child.on("close", () => {
      clearTimeout(killTimer);
      const match = stdout.match(/DECISION:(approved|always_allow|denied|timeout)/);
      if (match && match[1] === "always_allow") {
        resolve({ approved: true, alwaysAllow: true, reason: "always_allow" });
      } else if (match && match[1] === "approved") {
        resolve({ approved: true, alwaysAllow: false, reason: "approved" });
      } else if (match && match[1] === "timeout") {
        resolve({ approved: false, alwaysAllow: false, reason: "timeout" });
      } else if (match && match[1] === "denied") {
        resolve({ approved: false, alwaysAllow: false, reason: "denied" });
      } else {
        const cleanErr = stderr.replace(/#< CLIXML[\s\S]*?<\/Objs>/g, "").trim();
        resolve({ approved: false, alwaysAllow: false, reason: cleanErr ? `popup_error: ${cleanErr.slice(0, 200)}` : "denied" });
      }
    });
  });
}

export function requestLocalApproval(opts) {
  const next = approvalQueue.then(() => runDialogOnce(opts), () => runDialogOnce(opts));
  approvalQueue = next.catch(() => {});
  return next;
}
