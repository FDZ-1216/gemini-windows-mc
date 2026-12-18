# Gemini Windows MCP v2.0.0 (`gemini-windows-mcp`)

让 **Google Gemini**（网页版 & 桌面端）通过标准 **MCP Streamable HTTP + OAuth 2.1 (PKCE + DCR)** 和 **Cloudflare Workers Durable Object 固定公网隧道**，安全读写本机 Windows 文件并执行 PowerShell 命令。

- **零外部 npm 依赖**：本机 MCP 服务端完全基于 Node.js 原生模块构建（需 Node.js >= 20）。
- **永久固定 HTTPS 公网地址**：部署在你自己的 Cloudflare 账号免费 `*.workers.dev` 子域名下，免买域名、无警告拦截页、无虚拟网卡冲突，支持双通道 WebSocket 反向连接（心跳保活 + 断线自动重连 + 故障切换）。
- **纵深安全防护**：OAuth 2.1 + PKCE S256 + 动态客户端注册、本机主口令（`scrypt` 加盐哈希 + 失败锁定）、目录白名单、高危命令拦截、可选本机 Windows 弹窗确认，以及全量 JSONL 审计日志。

---

## 核心架构

```text
Google Gemini (Web / Desktop)
        │  HTTPS (MCP Streamable HTTP + OAuth 2.1 Bearer Token)
        ▼
Cloudflare Worker + SQLite Durable Object (cloudflare-worker/)
        ▲  Dual-Slot WSS Reverse Tunnel (256-bit TUNNEL_SECRET)
        │
Local Windows MCP Server (watchdog.mjs -> server.mjs, 127.0.0.1:41829)
        ├── Local Admin Console: http://127.0.0.1:41829/local-admin
        ├── OAuth 2.1 + PKCE + DCR: src/auth.mjs
        ├── Directory Whitelist & Command Guard: src/security.mjs
        ├── Windows Local Approval Popup: src/approval.mjs
        └── MCP Tools: src/tools.mjs
```

### 内置 MCP 工具

| 工具名 | 权限 | 说明 |
| :--- | :--- | :--- |
| `get_workspace_info` | 只读 | 获取允许访问的目录、审批策略、系统信息与本地时间 |
| `list_directory` | 只读 | 列出允许目录中的文件与子目录（支持递归深度 1-3） |
| `get_file_info` | 只读 | 查询文件或目录的存在状态、大小与修改时间 |
| `read_file` | 只读 | 读取 UTF-8 文本文件（支持按行号范围读取） |
| `search_files` | 只读 | 按文件名或正文关键字/正则搜索文件 |
| `create_directory` | 写入 | 在允许目录内新建文件夹（支持多级目录） |
| `write_file` | 写入 | 创建、覆盖或追加文本/代码/文档文件 |
| `edit_file` | 写入 | 按精确文本替换编辑已有文件 |
| `delete_path` | 删除 | 删除允许目录内的文件或文件夹 |
| `run_powershell` | 执行 | 在允许目录内执行 PowerShell 命令（含高危命令拦截） |

---

## 快速部署指南

### 1. 环境准备

- Windows 10 / 11
- [Node.js](https://nodejs.org/) >= 20
- 一个免费的 [Cloudflare](https://dash.cloudflare.com/) 账号（用于部署固定中继 Worker）

### 2. 部署 Cloudflare Worker 中继

```powershell
cd cloudflare-worker
npx wrangler login
npx wrangler deploy
```

部署成功后，记下 Wrangler 输出的固定域名，例如：
`https://gemini-windows-mcp.<your-subdomain>.workers.dev`

接着生成一个 256-bit 随机密钥并写入 Worker 的 `TUNNEL_SECRET`：

```powershell
# 生成 64 位十六进制随机密钥
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# 将上面生成的密钥设置到 Cloudflare Worker
npx wrangler secret put TUNNEL_SECRET
```

### 3. 配置本机隧道中继

复制 `data/tunnel-relay.example.json` 为 `data/tunnel-relay.json`，并填入你的 Worker 地址与刚刚生成的 `TUNNEL_SECRET`：

```json
{
  "relayUrl": "wss://gemini-windows-mcp.<your-subdomain>.workers.dev/_tunnel/connect",
  "publicBaseUrl": "https://gemini-windows-mcp.<your-subdomain>.workers.dev",
  "tunnelSecret": "你的64位十六进制密钥"
}
```

### 4. 启动本地服务并配置白名单

1. 双击 **`启动服务.bat`**（或在终端运行 `powershell -File scripts\start.ps1`）。
2. 首次启动会自动生成：
   - `config.json`（默认仅开放当前用户桌面目录，所有写入/删除/命令均开启本机弹窗确认）
   - `data\INITIAL_PASSPHRASE.txt`（初始主口令）
3. 双击 **`打开控制台.bat`**（或访问 `http://127.0.0.1:41829/local-admin`）：
   - 填写你的 `Public Base URL`（例如 `https://gemini-windows-mcp.<your-subdomain>.workers.dev`）
   - 按需增减允许访问的目录白名单（`allowedRoots`）与弹窗确认开关
   - 建议修改主口令后删除 `data\INITIAL_PASSPHRASE.txt`

### 5. 在 Gemini 中添加并使用 MCP 服务器

在 Gemini 的「自定义 → 关联应用 → 创建自定义应用」中填入你的固定公网地址：

```text
https://gemini-windows-mcp.<your-subdomain>.workers.dev/mcp
```

首次连接会自动跳转至你的 OAuth 2.1 授权页，输入你在本机设置的主口令（Master Passphrase）即可完成绑定。

### 6. 选择自动挂载方式

先在 Gemini 输入 `@Win`，选择 **Windows Local Agent**，发送“只读查询本机工作区信息，只回复电脑时间”。在 `logs/http.jsonl` 中核对 `tools/call` 与 `get_workspace_info`。建议保留本机写入、删除和命令执行确认。应用标签仅表示已选中，实际调用由 Gemini 决定。

**原版 Windows 客户端**使用中文界面和默认应用名。以下步骤适用于 Windows x64，需有 .NET Framework 4.x 的 C# 编译器及 WPF 组件。在项目根目录用 Windows PowerShell 运行。先确认没有任务正在执行。

```powershell
.\scripts\stop.ps1
powershell.exe -NoProfile -File .\desktop\build-monitor.ps1
powershell.exe -NoProfile -File .\desktop\build.ps1
Set-Content -Path .\bin\monitor.path -Value (Join-Path $PWD 'logs\monitor.log') -Encoding UTF8
.\scripts\start.ps1
.\scripts\install-autostart.ps1
.\desktop\manage.ps1 install
```

**Edge 网页版**打开 `edge://extensions`，开启开发人员模式，加载解压缩的扩展，选择 `gemini-auto` 目录。刷新 Gemini 网页并新建对话，等完整应用标签出现再输入。扩展仅处理新对话，旧对话补挂由 Windows 助手提供。

**从 1.x 升级**先停止服务，备份安装目录，保留原有 `config.json` 和 `data`，将发布包中的源码覆盖到原安装目录，再执行上面的构建与启动步骤。更新已安装的助手前先运行 `.\desktop\manage.ps1 stop`。回滚时停止服务和助手，恢复备份并重新启动。本次使用 Node.js 26.14 验证，建议使用该版本，旧版 Node.js 可能缺少内置 WebSocket 支持。

---

## 日常使用与管理脚本

| 脚本 | 作用 |
| :--- | :--- |
| `启动服务.bat` | 一键启动守护进程、本地 MCP 服务与 Cloudflare 双通道中继 |
| `停止服务.bat` | 一键停止守护进程、本地服务与隧道连接 |
| `打开控制台.bat` | 打开仅限本机访问的 Web 安全控制台 (`http://127.0.0.1:41829/local-admin`) |
| `关闭全部本机弹窗-一直允许.bat` | 关闭写入/删除/PowerShell 的本机弹窗确认（谨慎使用） |
| `恢复本机弹窗确认.bat` | 重新开启写入/删除/PowerShell 的本机弹窗确认 |
| `scripts\status.ps1` | 查看服务进程、公网通道与 OAuth 令牌状态 |
| `scripts\reset-passphrase.ps1` | 在命令行重置本机主口令 |
| `scripts\install-autostart.ps1` | 注册 Windows 登录开机静默自启快捷方式 |
| `scripts\uninstall-autostart.ps1` | 取消 Windows 开机自启 |

---

## 安全提示

- `.gitignore` 已默认忽略 `config.json`、`data/*`（除示例文件）、`logs/`、`bin/` 和 `.wrangler/`，**切勿将你的真实 `config.json`、`tunnel-relay.json`、`oauth-state.json` 或日志文件提交到任何公开仓库**。
- 本机控制台 `/local-admin` 仅允许 `127.0.0.1` / `::1` 本地回环访问，所有经由公网中继转发的请求均无法访问控制台。
- 如怀疑令牌泄露，可在本地控制台一键吊销所有 OAuth 令牌，并重新轮换 `TUNNEL_SECRET`。

## License

[MIT](LICENSE)

## Windows 稳定性监控与桌面助手

在有 config.json 的部署目录中运行 desktop/build-monitor.ps1 生成 bin/GeminiMonitor.exe。scripts/start.ps1 会启动托盘监控，监控再启动 watchdog.mjs。未编译监控时仍支持直接启动守护进程。使用部署目录的停止服务.bat 可以同时停止监控与服务，下一次手动启动或登录自启会恢复。托盘菜单的退出监控只关闭监控。

- 绿色表示本机和公网 /health 最近都可访问，橙色表示正在重试。托盘右键可立即检查。结果变化记录在 logs/monitor.log。健康检查不使用 OAuth 凭证，无法判定某个聊天是否有工具权限。
- 本机连续五次无响应时监控会尝试重启该目录的服务，两次强制恢复至少间隔五分钟。公网探测失败不会直接重启服务。休眠恢复或网络地址改变后触发复查。
- 桌面助手用 desktop/build.ps1 编译，通过 desktop/manage.ps1 install 安装登录启动。bin/monitor.path 可写入实际部署目录的 monitor.log 绝对路径，用于感知恢复。
- 仅在原版 Gemini 位于前台且输入框空白时尝试选中本机应用。新建、切换聊天、离开前台超过 15 分钟再返回、每 30 分钟以及监控恢复在线后都会重新检查。请等完整标签出现再打字。助手不发送消息。若自动选择被打断，切换聊天再回来即可重新触发，已有草稿不会主动清空。
- desktop/停止桌面助手.bat 暂停自动选择，desktop/卸载桌面助手自启.bat 停止并移除助手启动项。两者都不影响 MCP 服务。
