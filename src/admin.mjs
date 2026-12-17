import { readFile } from "node:fs/promises";
import { hashPassphrase, saveConfig, verifyPassphrase } from "./config.mjs";
import { requestLocalApproval } from "./approval.mjs";
import { AUDIT_LOG_PATH, appendAuditLog } from "./security.mjs";

export function isStrictlyLocalRequest(request, config) {
  // Never allow admin panel access through Cloudflare Tunnel or any reverse proxy
  const remote = request.socket?.remoteAddress || "";
  const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  if (!isLoopback) return false;

  const proxyHeaders = ["cf-connecting-ip", "cf-ray", "x-forwarded-for", "x-forwarded-host", "x-real-ip", "forwarded"];
  for (const h of proxyHeaders) {
    if (request.headers[h]) return false;
  }

  const host = String(request.headers.host || "").toLowerCase();
  const allowedHosts = new Set([`127.0.0.1:${config.port}`, `localhost:${config.port}`]);
  return allowedHosts.has(host);
}

async function readRecentAuditLogs(limit = 50) {
  try {
    const raw = await readFile(AUDIT_LOG_PATH, "utf8");
    const lines = raw.trim().split("\n").filter(Boolean);
    return lines.slice(-limit).reverse().map(l => {
      try { return JSON.parse(l); } catch { return { raw: l }; }
    });
  } catch {
    return [];
  }
}

export async function handleAdminRequest(request, urlObj, bodyText, { getConfig, setConfig, oauth, relay }) {
  const config = getConfig();
  if (!isStrictlyLocalRequest(request, config)) {
    return { status: 403, contentType: "text/plain; charset=utf-8", body: "Forbidden: Local admin panel is only accessible directly from 127.0.0.1." };
  }

  const pathname = urlObj.pathname;

  if (request.method === "GET" && pathname === "/local-admin") {
    return { status: 200, contentType: "text/html; charset=utf-8", body: renderAdminHtml(config) };
  }

  if (request.method === "GET" && pathname === "/local-admin/api/state") {
    const logs = await readRecentAuditLogs(60);
    return {
      status: 200,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({
        config: {
          serverName: config.serverName,
          publicBaseUrl: config.publicBaseUrl,
          mcpPath: config.mcpPath,
          port: config.port,
          allowedRoots: config.allowedRoots,
          approval: config.approval,
          auth: {
            requireAuth: config.auth.requireAuth,
            accessTokenTtlSec: config.auth.accessTokenTtlSec,
            refreshTokenTtlSec: config.auth.refreshTokenTtlSec
          }
        },
        oauth: oauth.getSummary(),
        relay: relay ? relay.getStatus() : { configured: false, connected: false },
        logs
      })
    };
  }

  if (request.method === "POST" && pathname === "/local-admin/api/settings") {
    let payload;
    try {
      payload = JSON.parse(bodyText || "{}");
    } catch {
      return { status: 400, contentType: "application/json", body: JSON.stringify({ error: "Invalid JSON" }) };
    }
    const next = structuredClone(config);
    if (payload.approval && typeof payload.approval === "object") {
      next.approval.requireLocalApprovalForWrite = Boolean(payload.approval.requireLocalApprovalForWrite);
      next.approval.requireLocalApprovalForDelete = Boolean(payload.approval.requireLocalApprovalForDelete);
      next.approval.requireLocalApprovalForCommand = Boolean(payload.approval.requireLocalApprovalForCommand);
      const t = Number(payload.approval.timeoutSeconds);
      if (t >= 15 && t <= 300) next.approval.timeoutSeconds = t;
    }
    if (Array.isArray(payload.allowedRoots)) {
      const cleaned = payload.allowedRoots.map(s => String(s || "").trim()).filter(Boolean);
      if (cleaned.length > 0) next.allowedRoots = cleaned;
    }
    if (typeof payload.publicBaseUrl === "string") {
      next.publicBaseUrl = payload.publicBaseUrl.trim().replace(/\/+$/, "");
    }
    await saveConfig(next);
    setConfig(next);
    await appendAuditLog({ event: "admin_settings_updated", approval: next.approval, allowedRoots: next.allowedRoots });
    return { status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) };
  }

  if (request.method === "POST" && pathname === "/local-admin/api/passphrase") {
    let payload;
    try {
      payload = JSON.parse(bodyText || "{}");
    } catch {
      return { status: 400, contentType: "application/json", body: JSON.stringify({ error: "Invalid JSON" }) };
    }
    const current = String(payload.current || "");
    const nextPass = String(payload.next || "");
    if (!verifyPassphrase(current, config.auth.passphraseSalt, config.auth.passphraseHash)) {
      return { status: 400, contentType: "application/json", body: JSON.stringify({ error: "当前口令不正确" }) };
    }
    if (nextPass.length < 8) {
      return { status: 400, contentType: "application/json", body: JSON.stringify({ error: "新口令至少需要 8 位字符" }) };
    }
    const next = structuredClone(config);
    const { salt, hash } = hashPassphrase(nextPass);
    next.auth.passphraseSalt = salt;
    next.auth.passphraseHash = hash;
    await saveConfig(next);
    setConfig(next);
    await appendAuditLog({ event: "admin_passphrase_changed" });
    return { status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) };
  }

  if (request.method === "POST" && pathname === "/local-admin/api/revoke-all") {
    await oauth.revokeAllTokens();
    return { status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) };
  }

  if (request.method === "POST" && pathname === "/local-admin/api/test-popup") {
    const decision = await requestLocalApproval({
      actionTitle: "测试本地确认弹窗",
      summary: "这是一次来自本地管理面板的弹窗测试，不会修改任何文件。",
      details: "Get-Date\n# 点击「允许本次操作」或「拒绝」测试弹窗响应",
      isDangerous: false,
      timeoutSeconds: 30
    });
    return { status: 200, contentType: "application/json", body: JSON.stringify(decision) };
  }

  return { status: 404, contentType: "text/plain", body: "Not Found" };
}

function renderAdminHtml(config) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Windows Local Agent MCP - 本机控制台</title>
  <style>
    body { font-family: "Microsoft YaHei UI", system-ui, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 24px; }
    .wrap { max-width: 960px; margin: 0 auto; display: grid; gap: 18px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 20px; }
    h1 { margin: 0 0 6px; font-size: 22px; }
    h2 { margin: 0 0 12px; font-size: 16px; color: #f8fafc; }
    .muted { color: #94a3b8; font-size: 13px; }
    label.toggle { display: flex; align-items: center; gap: 10px; margin: 10px 0; cursor: pointer; }
    input[type="text"], input[type="password"], input[type="number"], textarea {
      width: 100%; box-sizing: border-box; background: #0f172a; border: 1px solid #475569;
      color: #f8fafc; border-radius: 8px; padding: 9px 11px; font-family: Consolas, monospace; font-size: 13px;
    }
    textarea { min-height: 82px; resize: vertical; }
    .row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-top: 12px; }
    button { background: #3b82f6; color: #fff; border: none; border-radius: 8px; padding: 9px 16px; font-size: 13px; font-weight: 600; cursor: pointer; }
    button:hover { background: #2563eb; }
    button.danger { background: #dc2626; }
    button.danger:hover { background: #b91c1c; }
    button.secondary { background: #475569; }
    .msg { font-size: 13px; color: #4ade80; }
    .err { font-size: 13px; color: #f87171; }
    pre.log { background: #020617; border: 1px solid #1e293b; border-radius: 8px; padding: 12px; max-height: 320px; overflow: auto; font-size: 12px; line-height: 1.5; }
    code { background: #0f172a; padding: 2px 6px; border-radius: 5px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>Windows Local Agent MCP · 本机安全控制台</h1>
      <div class="muted">仅允许通过 <code>http://127.0.0.1:${config.port}/local-admin</code> 直接访问（公网隧道请求自动拒绝）。</div>
      <div id="endpointInfo" class="muted" style="margin-top:8px"></div>
    </div>

    <div class="card">
      <h2>1. 人工确认策略与目录白名单</h2>
      <label class="toggle"><input type="checkbox" id="chkWrite" /> 写入 / 编辑文件时弹出 Windows 本机确认窗口</label>
      <label class="toggle"><input type="checkbox" id="chkDelete" /> 删除文件 / 目录时弹出 Windows 本机确认窗口</label>
      <label class="toggle"><input type="checkbox" id="chkCmd" /> 执行 PowerShell 命令时弹出 Windows 本机确认窗口</label>
      <div class="row">
        <span class="muted">弹窗超时秒数（超时默认拒绝）：</span>
        <input type="number" id="timeoutSec" min="15" max="300" style="width:100px" />
      </div>
      <div style="margin-top:14px">
        <div class="muted" style="margin-bottom:6px">允许 Gemini 访问的目录白名单（每行一个绝对路径）：</div>
        <textarea id="rootsBox"></textarea>
      </div>
      <div style="margin-top:14px">
        <div class="muted" style="margin-bottom:6px">公网固定域名（Cloudflare Tunnel 绑定地址，如 https://gemini-mcp.example.com）：</div>
        <input type="text" id="publicUrl" placeholder="https://gemini-mcp.yourdomain.com" />
      </div>
      <div class="row">
        <button onclick="saveSettings()">保存配置</button>
        <button class="secondary" onclick="testPopup()">测试本机确认弹窗</button>
        <span id="saveMsg"></span>
      </div>
    </div>

    <div class="card">
      <h2>2. OAuth 2.1 鉴权与口令管理</h2>
      <div id="oauthInfo" class="muted"></div>
      <div class="row">
        <button class="danger" onclick="revokeAll()">一键吊销所有已授权令牌</button>
        <span id="revokeMsg"></span>
      </div>
      <hr style="border-color:#334155;margin:16px 0" />
      <div class="muted" style="margin-bottom:8px">修改本机授权主口令（OAuth 首次登录时输入）：</div>
      <div class="row">
        <input type="password" id="curPass" placeholder="当前口令" style="max-width:240px" />
        <input type="password" id="newPass" placeholder="新口令（至少8位）" style="max-width:240px" />
        <button onclick="changePass()">更新口令</button>
        <span id="passMsg"></span>
      </div>
    </div>

    <div class="card">
      <h2>3. 最近操作审计日志 <button class="secondary" style="margin-left:10px;padding:4px 10px" onclick="refreshState()">刷新</button></h2>
      <pre class="log" id="logBox">加载中...</pre>
    </div>
  </div>
  <script>
    async function refreshState() {
      const r = await fetch('/local-admin/api/state');
      const d = await r.json();
      document.getElementById('chkWrite').checked = !!d.config.approval.requireLocalApprovalForWrite;
      document.getElementById('chkDelete').checked = !!d.config.approval.requireLocalApprovalForDelete;
      document.getElementById('chkCmd').checked = !!d.config.approval.requireLocalApprovalForCommand;
      document.getElementById('timeoutSec').value = d.config.approval.timeoutSeconds || 90;
      document.getElementById('rootsBox').value = (d.config.allowedRoots || []).join('\\n');
      document.getElementById('publicUrl').value = d.config.publicBaseUrl || '';
      const mcpUrl = d.config.publicBaseUrl ? (d.config.publicBaseUrl + d.config.mcpPath) : '（尚未配置固定公网域名）';
      const slotsInfo = (d.relay && typeof d.relay.activeSlots === 'number') ? (' (' + d.relay.activeSlots + '/' + d.relay.totalSlots + ' 双通道)') : '';
      const relayTxt = d.relay && d.relay.configured ? (d.relay.connected ? ('🟢 Cloudflare 固定通道已连接' + slotsInfo) : '🟠 Cloudflare 通道重连中') : '⚪ 未配置固定通道';
      document.getElementById('endpointInfo').innerHTML = 'MCP 端点地址：<code>' + mcpUrl + '</code> &nbsp;|&nbsp; ' + relayTxt;
      document.getElementById('oauthInfo').textContent =
        '已注册客户端：' + d.oauth.clientCount + ' | 有效访问令牌：' + d.oauth.activeAccessTokens + ' | 有效刷新令牌：' + d.oauth.activeRefreshTokens;
      document.getElementById('logBox').textContent = d.logs.length
        ? d.logs.map(x => JSON.stringify(x)).join('\\n')
        : '暂无日志记录';
    }
    async function saveSettings() {
      const el = document.getElementById('saveMsg');
      el.className = 'muted'; el.textContent = '保存中...';
      const body = {
        approval: {
          requireLocalApprovalForWrite: document.getElementById('chkWrite').checked,
          requireLocalApprovalForDelete: document.getElementById('chkDelete').checked,
          requireLocalApprovalForCommand: document.getElementById('chkCmd').checked,
          timeoutSeconds: Number(document.getElementById('timeoutSec').value) || 90
        },
        allowedRoots: document.getElementById('rootsBox').value.split(/\\r?\\n/).map(s => s.trim()).filter(Boolean),
        publicBaseUrl: document.getElementById('publicUrl').value.trim()
      };
      const r = await fetch('/local-admin/api/settings', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) });
      const d = await r.json();
      el.className = d.ok ? 'msg' : 'err';
      el.textContent = d.ok ? '已保存并实时生效' : (d.error || '保存失败');
      refreshState();
    }
    async function revokeAll() {
      const el = document.getElementById('revokeMsg');
      await fetch('/local-admin/api/revoke-all', { method: 'POST' });
      el.className = 'msg'; el.textContent = '已吊销全部令牌，Gemini 下次访问需重新授权。';
      refreshState();
    }
    async function changePass() {
      const el = document.getElementById('passMsg');
      const r = await fetch('/local-admin/api/passphrase', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ current: document.getElementById('curPass').value, next: document.getElementById('newPass').value })
      });
      const d = await r.json();
      el.className = d.ok ? 'msg' : 'err';
      el.textContent = d.ok ? '口令已更新' : (d.error || '更新失败');
      if (d.ok) { document.getElementById('curPass').value = ''; document.getElementById('newPass').value = ''; }
    }
    async function testPopup() {
      const el = document.getElementById('saveMsg');
      el.className = 'muted'; el.textContent = '已弹出确认窗口，请点击允许或拒绝...';
      const r = await fetch('/local-admin/api/test-popup', { method: 'POST' });
      const d = await r.json();
      el.className = 'msg'; el.textContent = '弹窗返回结果：' + d.reason;
    }
    refreshState();
  </script>
</body>
</html>`;
}
