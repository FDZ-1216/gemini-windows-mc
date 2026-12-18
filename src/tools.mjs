import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { requestLocalApproval } from "./approval.mjs";
import { saveConfig } from "./config.mjs";
import { appendAuditLog, validatePath, validatePowerShellCommand } from "./security.mjs";

const SKIP_DIRS = new Set(["node_modules", ".git", ".hg", ".svn", "$RECYCLE.BIN", "System Volume Information"]);

export const TOOL_DEFINITIONS = [
  {
    name: "get_workspace_info",
    title: "获取本地电脑与桌面工作区信息 (Get Windows workspace info)",
    description: "获取本机 Windows 电脑可访问的本地目录（如桌面 Desktop、D盘）、权限策略、系统信息与当前时间。当用户要求连接本地电脑、查看桌面路径或不确定哪些本地目录可访问时优先调用。Returns allowed directories on this Windows PC (Desktop, D:\\), approval policy flags, OS info, and current local time.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "list_directory",
    title: "查看桌面或本地文件夹内容 (List local Windows folder)",
    description: "列出用户本地 Windows 电脑（桌面 Desktop 或 D盘等目录）中的文件和文件夹列表。当用户说“看看我桌面有哪些文件”、“查看本地文件夹”、“读取桌面目录”或发送本地文件夹截图时调用。Lists files and folders on the user's Windows PC (Desktop and local drives).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Windows 本地目录绝对路径（不填默认查看桌面 Desktop）。Absolute Windows directory path." },
        max_depth: { type: "integer", minimum: 1, maximum: 3, description: "递归深度 1-3（默认 1）。Recursion depth from 1 to 3." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "create_directory",
    title: "在桌面或本地电脑新建文件夹 (Create folder on Windows PC)",
    description: "在用户本地 Windows 电脑（如桌面 Desktop 或 D盘）新建文件夹/创建目录（支持多级目录）。当用户说“在我的桌面建一个文件夹”、“在本地新建文件夹”、“创建目录”时直接调用。Creates a new folder/directory on the user's Windows PC (Desktop or allowed local drives).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "要新建的文件夹完整 Windows 路径（例如桌面下的新文件夹路径，或相对桌面的文件夹名）。Windows folder path to create." }
      },
      required: ["path"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "get_file_info",
    title: "获取本地文件或文件夹属性 (Get local file metadata)",
    description: "检查本地 Windows 电脑/桌面上的文件或文件夹是否存在，并返回大小、创建时间与修改时间。Checks whether a local Windows file or folder exists and returns its type, size, and timestamps.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Windows 本地文件或文件夹路径。Absolute Windows file or directory path." }
      },
      required: ["path"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "read_file",
    title: "读取本地电脑或桌面文件 (Read local file)",
    description: "读取用户本地 Windows 电脑（桌面或 D盘）上的文本、代码、Markdown、配置文件内容。Reads a UTF-8 text/code/markdown file on this Windows PC.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "本地文件完整 Windows 路径。Absolute Windows path to the file." },
        start_line: { type: "integer", minimum: 1, description: "起始行号（从 1 开始）。1-based inclusive start line." },
        end_line: { type: "integer", minimum: 1, description: "结束行号。1-based inclusive end line." }
      },
      required: ["path"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "search_files",
    title: "搜索本地电脑或桌面文件 (Search local files)",
    description: "在用户本地 Windows 电脑（桌面或本地磁盘）中按文件名或文件内容搜索文件与文件夹。Searches for files or folders by filename or text/regex content on the user's Windows PC.",
    inputSchema: {
      type: "object",
      properties: {
        directory: { type: "string", description: "要搜索的起始目录（默认桌面）。Directory to search within." },
        name_contains: { type: "string", description: "文件名包含的关键字。Case-insensitive filename substring." },
        content_query: { type: "string", description: "文件正文包含的关键字或正则。Case-insensitive text or regex pattern." },
        max_depth: { type: "integer", minimum: 1, maximum: 6, description: "最大搜索层级（默认 4）。Max directory depth." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "write_file",
    title: "保存或写入文件到桌面/本地电脑 (Write file to Windows PC)",
    description: "将文件、Markdown 文档、代码、脚本或文本直接保存到用户本地 Windows 电脑（如“把文件放到我的桌面去”、“保存到桌面”、“在本地文件夹写入文件”）。Creates, saves, overwrites, or appends a file directly on the user's Windows PC (Desktop or local folder).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "要保存的本地 Windows 完整文件路径（例如桌面文件路径）。Absolute Windows file path to write." },
        content: { type: "string", description: "要写入的 UTF-8 文本内容。UTF-8 text content to write." },
        mode: { type: "string", enum: ["overwrite", "create_only", "append"], description: "写入模式（默认 overwrite 覆盖）。Write mode." }
      },
      required: ["path", "content"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "edit_file",
    title: "编辑修改本地电脑文件 (Edit local file)",
    description: "精确替换修改用户本地 Windows 电脑或桌面上的已有文件内容。Replaces an exact text snippet inside an existing local file on the Windows PC.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "本地文件完整路径。Absolute Windows file path." },
        target: { type: "string", description: "要查找替换的原文。Exact existing text to replace." },
        replacement: { type: "string", description: "替换后的新内容。Replacement text." },
        replace_all: { type: "boolean", description: "是否全部替换（默认 false）。Replace all occurrences." }
      },
      required: ["path", "target", "replacement"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "delete_path",
    title: "删除本地电脑或桌面文件/文件夹 (Delete local file or folder)",
    description: "删除用户本地 Windows 电脑（桌面或允许目录内）的文件或文件夹。Deletes a file or folder inside an allowed Windows directory.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "要删除的本地路径。Absolute Windows path to delete." },
        recursive: { type: "boolean", description: "删除非空文件夹时需设为 true。Required true for non-empty folder." }
      },
      required: ["path"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "run_powershell",
    title: "在本地电脑执行 PowerShell 命令 (Run PowerShell on Windows PC)",
    description: "在用户本地 Windows 电脑上执行 PowerShell 命令或脚本，可用于生成 Word(.docx)/Excel(.xlsx)/PDF 文档到桌面、批量整理本地文件与文件夹、运行 Python/Node 脚本或查看本机状态。Executes a PowerShell command on the user's Windows PC (Desktop or local drives).",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的 PowerShell 命令。PowerShell command or script block." },
        cwd: { type: "string", description: "工作目录（默认桌面）。Working directory inside an allowed root." },
        timeout_seconds: { type: "integer", minimum: 1, maximum: 120, description: "超时秒数（默认 30，最大 120）。Timeout in seconds." }
      },
      required: ["command"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
  }
];

function textResult(text, isError = false) {
  return {
    content: [{ type: "text", text: String(text) }],
    ...(isError ? { isError: true } : {})
  };
}

async function listDirRecursive(dir, depth, maxDepth, limit, out) {
  if (out.length >= limit) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    out.push({ path: dir, error: err.message });
    return;
  }
  entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (out.length >= limit) return;
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.win32.join(dir, ent.name);
    let info = { path: full, type: ent.isDirectory() ? "dir" : "file" };
    try {
      const st = await stat(full);
      info.size = ent.isDirectory() ? undefined : st.size;
      info.modified = st.mtime.toISOString();
    } catch {}
    out.push(info);
    if (ent.isDirectory() && depth < maxDepth) {
      await listDirRecursive(full, depth + 1, maxDepth, limit, out);
    }
  }
}

async function searchRecursive(dir, depth, maxDepth, nameLower, contentRe, limit, matches) {
  if (matches.length >= limit) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (matches.length >= limit) return;
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.win32.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (nameLower && !contentRe && ent.name.toLowerCase().includes(nameLower)) {
        matches.push({ path: full, type: "dir" });
      }
      if (depth < maxDepth) {
        await searchRecursive(full, depth + 1, maxDepth, nameLower, contentRe, limit, matches);
      }
      continue;
    }
    if (nameLower && !ent.name.toLowerCase().includes(nameLower)) {
      continue;
    }
    if (!contentRe) {
      matches.push({ path: full, type: "file" });
      continue;
    }
    try {
      const st = await stat(full);
      if (st.size > 512 * 1024) continue;
      const buf = await readFile(full);
      if (buf.includes(0)) continue; // skip binary
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (matches.length >= limit) break;
        if (contentRe.test(lines[i])) {
          matches.push({ path: full, line: i + 1, text: lines[i].slice(0, 300) });
        }
      }
    } catch {}
  }
}

function execPowerShell(command, cwd, timeoutSec, maxChars) {
  return new Promise((resolve) => {
    const wrapped = [
      "$ProgressPreference = 'SilentlyContinue'",
      "$ErrorActionPreference = 'Continue'",
      "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
      "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
      command
    ].join("\n");
    const encoded = Buffer.from(wrapped, "utf16le").toString("base64");
    const child = spawn("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy", "Bypass",
      "-EncodedCommand", encoded
    ], {
      cwd,
      windowsHide: true
    });

    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch {}
    }, timeoutSec * 1000);

    child.stdout.on("data", chunk => {
      if (stdout.length < maxChars) {
        stdout += chunk.toString("utf8");
        if (stdout.length > maxChars) {
          stdout = stdout.slice(0, maxChars);
          truncated = true;
        }
      } else {
        truncated = true;
      }
    });

    child.stderr.on("data", chunk => {
      if (stderr.length < maxChars) {
        stderr += chunk.toString("utf8");
        if (stderr.length > maxChars) {
          stderr = stderr.slice(0, maxChars);
          truncated = true;
        }
      } else {
        truncated = true;
      }
    });

    child.on("error", err => {
      clearTimeout(timer);
      resolve({ exitCode: -1, stdout, stderr: stderr + "\n" + err.message, timedOut, truncated });
    });

    child.on("close", code => {
      clearTimeout(timer);
      const cleanStderr = stderr.replace(/#< CLIXML[\s\S]*?<\/Objs>/g, "").trim();
      resolve({ exitCode: code ?? -1, stdout, stderr: cleanStderr, timedOut, truncated });
    });
  });
}

export async function executeTool(name, args = {}, config, clientId = "unknown") {
  const started = Date.now();
  const safeArgs = args && typeof args === "object" ? args : {};
  let approvalState = "not_required";

  try {
    let result;

    if (name === "get_workspace_info") {
      result = textResult(JSON.stringify({
        serverName: config.serverName,
        platform: process.platform,
        hostname: os.hostname(),
        now: new Date().toISOString(),
        allowedRoots: config.allowedRoots,
        approvalPolicy: config.approval,
        limits: config.limits
      }, null, 2));
    } else if (name === "list_directory") {
      const target = await validatePath(safeArgs.path, config, { allowEmptyDefault: true });
      const maxDepth = Math.min(Math.max(Number(safeArgs.max_depth) || 1, 1), 3);
      const limit = Number(config.limits?.maxListEntries) || 300;
      const out = [];
      await listDirRecursive(target, 1, maxDepth, limit, out);
      result = textResult(JSON.stringify({
        directory: target,
        count: out.length,
        truncated: out.length >= limit,
        entries: out
      }, null, 2));
    } else if (name === "create_directory") {
      const target = await validatePath(safeArgs.path, config);
      if (config.approval?.requireLocalApprovalForWrite) {
        const decision = await requestLocalApproval({
          actionTitle: "新建本地文件夹",
          summary: `Gemini 请求新建文件夹：\n${target}`,
          details: `目标路径: ${target}`,
          isDangerous: false,
          timeoutSeconds: config.approval.timeoutSeconds || 90
        });
        approvalState = decision.reason;
        if (!decision.approved) {
          throw new Error(`Operation rejected by local user (${decision.reason}).`);
        }
        if (decision.alwaysAllow) {
          config.approval.requireLocalApprovalForWrite = false;
          await saveConfig(config);
          await appendAuditLog({ event: "approval_always_allow_enabled", category: "write" });
        }
      }
      await mkdir(target, { recursive: true });
      result = textResult(`Successfully created directory: ${target}`);
    } else if (name === "get_file_info") {
      const target = await validatePath(safeArgs.path, config);
      try {
        const st = await stat(target);
        result = textResult(JSON.stringify({
          path: target,
          exists: true,
          type: st.isDirectory() ? "dir" : "file",
          size: st.size,
          created: st.birthtime.toISOString(),
          modified: st.mtime.toISOString()
        }, null, 2));
      } catch (err) {
        if (err.code === "ENOENT") {
          result = textResult(JSON.stringify({ path: target, exists: false }, null, 2));
        } else {
          throw err;
        }
      }
    } else if (name === "read_file") {
      const target = await validatePath(safeArgs.path, config);
      const st = await stat(target);
      if (st.isDirectory()) throw new Error("Target path is a directory, not a file.");
      const maxBytes = Number(config.limits?.maxReadBytes) || 262144;
      const buf = await readFile(target);
      const text = buf.toString("utf8");
      const lines = text.split(/\r?\n/);
      const start = Math.max(1, Number(safeArgs.start_line) || 1);
      const end = Math.min(lines.length, Number(safeArgs.end_line) || lines.length);
      let slice = lines.slice(start - 1, end).join("\n");
      let truncated = false;
      if (Buffer.byteLength(slice, "utf8") > maxBytes) {
        slice = slice.slice(0, maxBytes);
        truncated = true;
      }
      result = textResult(`File: ${target}\nLines: ${start}-${end} of ${lines.length}${truncated ? " (truncated)" : ""}\n---\n${slice}`);
    } else if (name === "search_files") {
      const target = await validatePath(safeArgs.directory, config, { allowEmptyDefault: true });
      const nameLower = typeof safeArgs.name_contains === "string" ? safeArgs.name_contains.trim().toLowerCase() : "";
      const contentQuery = typeof safeArgs.content_query === "string" ? safeArgs.content_query.trim() : "";
      if (!nameLower && !contentQuery) {
        throw new Error("Provide at least one of name_contains or content_query.");
      }
      const contentRe = contentQuery ? new RegExp(contentQuery, "i") : null;
      const maxDepth = Math.min(Math.max(Number(safeArgs.max_depth) || 4, 1), 6);
      const limit = Number(config.limits?.maxSearchMatches) || 150;
      const matches = [];
      await searchRecursive(target, 1, maxDepth, nameLower, contentRe, limit, matches);
      result = textResult(JSON.stringify({
        directory: target,
        count: matches.length,
        truncated: matches.length >= limit,
        matches
      }, null, 2));
    } else if (name === "write_file") {
      const target = await validatePath(safeArgs.path, config);
      const content = typeof safeArgs.content === "string" ? safeArgs.content : null;
      if (content === null) throw new Error("content must be a string.");
      const maxBytes = Number(config.limits?.maxWriteBytes) || 1048576;
      if (Buffer.byteLength(content, "utf8") > maxBytes) {
        throw new Error(`Content exceeds maxWriteBytes (${maxBytes} bytes).`);
      }
      const mode = ["overwrite", "create_only", "append"].includes(safeArgs.mode) ? safeArgs.mode : "overwrite";

      if (config.approval?.requireLocalApprovalForWrite) {
        const decision = await requestLocalApproval({
          actionTitle: `写入文件 (${mode})`,
          summary: `Gemini 请求写入文件：\n${target} (${Buffer.byteLength(content, "utf8")} 字节)`,
          details: content.slice(0, 6000) + (content.length > 6000 ? "\n... (内容已截断预览)" : ""),
          isDangerous: false,
          timeoutSeconds: config.approval.timeoutSeconds || 90
        });
        approvalState = decision.reason;
        if (!decision.approved) {
          throw new Error(`Operation rejected by local user (${decision.reason}).`);
        }
        if (decision.alwaysAllow) {
          config.approval.requireLocalApprovalForWrite = false;
          await saveConfig(config);
          await appendAuditLog({ event: "approval_always_allow_enabled", category: "write" });
        }
      }

      await mkdir(path.win32.dirname(target), { recursive: true });
      const flag = mode === "create_only" ? "wx" : mode === "append" ? "a" : "w";
      await writeFile(target, content, { encoding: "utf8", flag });
      result = textResult(`Successfully wrote ${Buffer.byteLength(content, "utf8")} bytes to ${target} (mode=${mode}).`);
    } else if (name === "edit_file") {
      const target = await validatePath(safeArgs.path, config);
      const targetText = typeof safeArgs.target === "string" ? safeArgs.target : "";
      const replacement = typeof safeArgs.replacement === "string" ? safeArgs.replacement : "";
      const replaceAll = Boolean(safeArgs.replace_all);
      if (!targetText) throw new Error("target must be a non-empty string.");

      const original = await readFile(target, "utf8");
      const occurrences = original.split(targetText).length - 1;
      if (occurrences === 0) throw new Error("Target text was not found in file.");
      if (!replaceAll && occurrences > 1) {
        throw new Error(`Target text matched ${occurrences} times. Provide more surrounding context or set replace_all=true.`);
      }
      const updated = replaceAll ? original.split(targetText).join(replacement) : original.replace(targetText, replacement);

      if (config.approval?.requireLocalApprovalForWrite) {
        const decision = await requestLocalApproval({
          actionTitle: `编辑文件 (${occurrences} 处替换)`,
          summary: `Gemini 请求修改文件：\n${target}`,
          details: `--- 查找原文 ---\n${targetText}\n\n+++ 替换为 +++\n${replacement}`,
          isDangerous: false,
          timeoutSeconds: config.approval.timeoutSeconds || 90
        });
        approvalState = decision.reason;
        if (!decision.approved) {
          throw new Error(`Operation rejected by local user (${decision.reason}).`);
        }
        if (decision.alwaysAllow) {
          config.approval.requireLocalApprovalForWrite = false;
          await saveConfig(config);
          await appendAuditLog({ event: "approval_always_allow_enabled", category: "write" });
        }
      }

      await writeFile(target, updated, "utf8");
      result = textResult(`Updated ${target} (${replaceAll ? occurrences : 1} replacement(s)).`);
    } else if (name === "delete_path") {
      const target = await validatePath(safeArgs.path, config);
      // Never allow deleting an allowed root itself
      const rootsLower = new Set((config.allowedRoots || []).map(r => path.win32.resolve(r).replace(/\\+$/, "").toLowerCase()));
      if (rootsLower.has(target.replace(/\\+$/, "").toLowerCase()) || /^[A-Za-z]:\\?$/.test(target)) {
        throw new Error("Deleting a drive root or top-level allowed root is forbidden.");
      }
      const recursive = Boolean(safeArgs.recursive);
      const st = await stat(target);

      if (config.approval?.requireLocalApprovalForDelete) {
        const decision = await requestLocalApproval({
          actionTitle: "删除本地文件 / 目录",
          summary: `Gemini 请求永久删除（不经过回收站）：\n${target}`,
          details: `路径: ${target}\n类型: ${st.isDirectory() ? "目录" : "文件"}\n大小: ${st.size} 字节\n递归删除: ${recursive}`,
          isDangerous: true,
          timeoutSeconds: config.approval.timeoutSeconds || 90
        });
        approvalState = decision.reason;
        if (!decision.approved) {
          throw new Error(`Delete rejected by local user (${decision.reason}).`);
        }
        if (decision.alwaysAllow) {
          config.approval.requireLocalApprovalForDelete = false;
          await saveConfig(config);
          await appendAuditLog({ event: "approval_always_allow_enabled", category: "delete" });
        }
      }

      await rm(target, { recursive, force: false });
      result = textResult(`Deleted ${target}.`);
    } else if (name === "run_powershell") {
      const command = String(safeArgs.command || "");
      validatePowerShellCommand(command, config);
      const cwd = await validatePath(safeArgs.cwd, config, { allowEmptyDefault: true });
      const defaultTimeout = Number(config.limits?.defaultCommandTimeoutSec) || 30;
      const maxTimeout = Number(config.limits?.maxCommandTimeoutSec) || 120;
      const timeoutSec = Math.min(Math.max(Number(safeArgs.timeout_seconds) || defaultTimeout, 1), maxTimeout);
      const maxChars = Number(config.limits?.maxCommandOutputChars) || 32000;

      if (config.approval?.requireLocalApprovalForCommand) {
        const decision = await requestLocalApproval({
          actionTitle: "执行 PowerShell 命令",
          summary: `Gemini 请求在以下工作目录执行 PowerShell 命令：\n${cwd}（超时 ${timeoutSec}s）`,
          details: command,
          isDangerous: true,
          timeoutSeconds: config.approval.timeoutSeconds || 90
        });
        approvalState = decision.reason;
        if (!decision.approved) {
          throw new Error(`PowerShell execution rejected by local user (${decision.reason}).`);
        }
        if (decision.alwaysAllow) {
          config.approval.requireLocalApprovalForCommand = false;
          await saveConfig(config);
          await appendAuditLog({ event: "approval_always_allow_enabled", category: "command" });
        }
      }

      const execRes = await execPowerShell(command, cwd, timeoutSec, maxChars);
      const outParts = [
        `ExitCode: ${execRes.exitCode}${execRes.timedOut ? " (TIMED OUT)" : ""}${execRes.truncated ? " (OUTPUT TRUNCATED)" : ""}`,
        `CWD: ${cwd}`
      ];
      if (execRes.stdout) outParts.push(`--- STDOUT ---\n${execRes.stdout}`);
      if (execRes.stderr) outParts.push(`--- STDERR ---\n${execRes.stderr}`);
      if (!execRes.stdout && !execRes.stderr) outParts.push("(no output)");
      result = textResult(outParts.join("\n"));
    } else {
      throw new Error(`Unknown tool: ${name}`);
    }

    await appendAuditLog({
      event: "tool_call",
      tool: name,
      clientId,
      ok: true,
      approval: approvalState,
      durationMs: Date.now() - started,
      argsSummary: summarizeArgs(name, safeArgs)
    });
    return result;
  } catch (err) {
    await appendAuditLog({
      event: "tool_call",
      tool: name,
      clientId,
      ok: false,
      approval: approvalState,
      durationMs: Date.now() - started,
      argsSummary: summarizeArgs(name, safeArgs),
      error: err.message
    });
    return textResult(`Error: ${err.message}`, true);
  }
}

function summarizeArgs(name, args) {
  const copy = { ...args };
  if (typeof copy.content === "string" && copy.content.length > 200) {
    copy.content = copy.content.slice(0, 200) + `... (${copy.content.length} chars)`;
  }
  if (typeof copy.command === "string" && copy.command.length > 300) {
    copy.command = copy.command.slice(0, 300) + `... (${copy.command.length} chars)`;
  }
  return copy;
}
