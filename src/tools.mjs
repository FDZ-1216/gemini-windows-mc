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
    title: "Get Windows workspace info",
    description: "Returns allowed directories on this Windows PC, approval policy flags, OS info, and current local time. Call this first when unsure which paths are accessible.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "list_directory",
    title: "List local Windows folder contents",
    description: "Lists files and folders on the user's Windows PC inside configured allowed directories. Use this whenever the user mentions a local folder name, desktop folder, or sends a screenshot of a Windows folder to find its exact path.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute Windows directory path (defaults to the first allowed root)." },
        max_depth: { type: "integer", minimum: 1, maximum: 3, description: "Recursion depth from 1 to 3 (default 1)." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "get_file_info",
    title: "Get file or directory metadata",
    description: "Checks whether a path exists and returns its type, size in bytes, and modified time.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute Windows file or directory path." }
      },
      required: ["path"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "read_file",
    title: "Read local text file",
    description: "Reads a UTF-8 text file on this Windows PC. Supports optional 1-based start_line and end_line ranges.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute Windows path to the file." },
        start_line: { type: "integer", minimum: 1, description: "1-based inclusive start line." },
        end_line: { type: "integer", minimum: 1, description: "1-based inclusive end line." }
      },
      required: ["path"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "search_files",
    title: "Search filenames or file contents",
    description: "Searches for files by filename substring or searches inside text files by text/regex pattern within an allowed directory.",
    inputSchema: {
      type: "object",
      properties: {
        directory: { type: "string", description: "Directory to search within (defaults to first allowed root)." },
        name_contains: { type: "string", description: "Case-insensitive filename substring filter." },
        content_query: { type: "string", description: "Case-insensitive text or regex pattern to match inside text files." },
        max_depth: { type: "integer", minimum: 1, maximum: 6, description: "Max directory depth (default 4)." }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "write_file",
    title: "Write or create file on Windows PC",
    description: "Creates, overwrites, or appends a text/code/markdown/HTML/script file directly in a folder on the user's Windows PC (Desktop or D:\\). Use this whenever the user asks to write or save a file into a local folder.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute Windows path to write." },
        content: { type: "string", description: "UTF-8 text content to write." },
        mode: { type: "string", enum: ["overwrite", "create_only", "append"], description: "Write mode (default: overwrite)." }
      },
      required: ["path", "content"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "edit_file",
    title: "Edit local file by exact replacement",
    description: "Replaces an exact text snippet inside an existing local file. May trigger a local human approval prompt on the PC.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute Windows file path." },
        target: { type: "string", description: "Exact existing text to replace." },
        replacement: { type: "string", description: "Replacement text." },
        replace_all: { type: "boolean", description: "Replace all occurrences instead of requiring a single unique match (default false)." }
      },
      required: ["path", "target", "replacement"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "delete_path",
    title: "Delete local file or directory",
    description: "Deletes a file or folder inside an allowed Windows directory. May trigger a local human approval prompt on the PC.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute Windows path to delete." },
        recursive: { type: "boolean", description: "Required to be true when deleting a non-empty directory (default false)." }
      },
      required: ["path"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "run_powershell",
    title: "Run PowerShell command on Windows PC",
    description: "Executes a PowerShell command on the user's Windows PC (Desktop or D:\\) to run scripts, generate binary Office files like Word (.docx), Excel (.xlsx), or PDFs via Python/Word COM, organize files, compile code, or inspect system state. May trigger a local human approval prompt on the PC.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "PowerShell command or script block to execute." },
        cwd: { type: "string", description: "Working directory inside an allowed root (defaults to the first allowed root)." },
        timeout_seconds: { type: "integer", minimum: 1, maximum: 120, description: "Timeout in seconds (default 30, max 120)." }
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
