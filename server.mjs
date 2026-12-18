import { appendFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { handleAdminRequest } from "./src/admin.mjs";
import { getPublicBaseUrl, OAuthManager } from "./src/auth.mjs";
import { loadOrCreateConfig, LOGS_DIR } from "./src/config.mjs";
import { RelayClient } from "./src/relay-client.mjs";
import { executeTool, TOOL_DEFINITIONS } from "./src/tools.mjs";

const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const HTTP_LOG_PATH = path.join(LOGS_DIR, "http.jsonl");

process.on("uncaughtException", (err) => {
  console.error("[FATAL-GUARD] Uncaught exception:", err?.stack || err);
});
process.on("unhandledRejection", (reason) => {
  console.error("[FATAL-GUARD] Unhandled rejection:", reason);
});

async function logHttp(entry) {
  await appendFile(HTTP_LOG_PATH, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", "utf8").catch(() => {});
}

let config = await loadOrCreateConfig();
const oauth = new OAuthManager(() => config);
await oauth.load();
const relay = new RelayClient(() => config);

function buildCorsHeaders(request) {
  const origin = request.headers.origin;
  const allowOrigin = origin && /^https:\/\/([a-z0-9-]+\.)?google\.com$/i.test(origin)
    ? origin
    : "https://gemini.google.com";
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version",
    "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate"
  };
}

function sendResponse(request, response, status, headers = {}, body = "") {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  const merged = {
    ...buildCorsHeaders(request),
    "X-Content-Type-Options": "nosniff",
    ...headers,
    "Content-Length": buf.length
  };
  response.writeHead(status, merged);
  if (request.method === "HEAD" || buf.length === 0) {
    response.end();
  } else {
    response.end(buf);
  }
}

function sendJson(request, response, status, obj, extraHeaders = {}) {
  sendResponse(request, response, status, {
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders
  }, JSON.stringify(obj));
}

async function readBody(request, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error("Payload Too Large");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const server = createServer(async (request, response) => {
  try {
    const urlObj = new URL(request.url || "/", `http://${config.host}:${config.port}`);
    const pathname = urlObj.pathname;

    if (request.method === "OPTIONS") {
      sendResponse(request, response, 204, { "Content-Type": "text/plain" }, "");
      return;
    }

    // 1. Local-only admin panel (never reachable through Cloudflare/proxy)
    if (pathname === "/local-admin" || pathname.startsWith("/local-admin/")) {
      const bodyText = request.method === "POST" ? await readBody(request, 256 * 1024) : "";
      const res = await handleAdminRequest(request, urlObj, bodyText, {
        getConfig: () => config,
        setConfig: (next) => { config = next; },
        oauth,
        relay
      });
      sendResponse(request, response, res.status, {
        "Content-Type": res.contentType || "text/plain; charset=utf-8",
        "Cache-Control": "no-store"
      }, res.body);
      return;
    }

    // 2. Health check (minimal, no sensitive details)
    if (request.method === "GET" && pathname === "/health") {
      sendJson(request, response, 200, { status: "ok", server: config.serverName });
      return;
    }

    // 3. OAuth 2.1 Discovery Endpoints (RFC 9728 & RFC 8414)
    const protectedResourcePaths = new Set([
      "/.well-known/oauth-protected-resource",
      `/.well-known/oauth-protected-resource${config.mcpPath}`
    ]);
    if ((request.method === "GET" || request.method === "HEAD") && protectedResourcePaths.has(pathname)) {
      sendJson(request, response, 200, oauth.getProtectedResourceMetadata(request), { "Cache-Control": "no-store" });
      return;
    }

    if ((request.method === "GET" || request.method === "HEAD") && (
      pathname === "/.well-known/oauth-authorization-server" ||
      pathname === "/.well-known/openid-configuration"
    )) {
      sendJson(request, response, 200, oauth.getAuthServerMetadata(request), { "Cache-Control": "no-store" });
      return;
    }

    // 4. OAuth 2.1 Dynamic Client Registration (RFC 7591)
    if (request.method === "POST" && pathname === "/oauth/register") {
      const bodyText = await readBody(request, 64 * 1024);
      const res = await oauth.handleRegister(bodyText, request);
      sendJson(request, response, res.status, res.json, { "Cache-Control": "no-store" });
      return;
    }

    // 5. OAuth 2.1 Authorization Endpoint (Browser Login with Master Passphrase)
    if (pathname === "/oauth/authorize") {
      if (request.method === "GET") {
        const res = oauth.handleAuthorizeGet(urlObj);
        if (res.status === 302) {
          sendResponse(request, response, 302, { Location: res.location, "Cache-Control": "no-store" }, "");
        } else {
          sendResponse(request, response, res.status, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Frame-Options": "DENY"
          }, res.html);
        }
        return;
      }
      if (request.method === "POST") {
        const bodyText = await readBody(request, 32 * 1024);
        const res = await oauth.handleAuthorizePost(bodyText, request);
        if (res.status === 302) {
          sendResponse(request, response, 302, { Location: res.location, "Cache-Control": "no-store" }, "");
        } else {
          sendResponse(request, response, res.status, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Frame-Options": "DENY"
          }, res.html);
        }
        return;
      }
      sendResponse(request, response, 405, { Allow: "GET, POST", "Content-Type": "text/plain" }, "Method Not Allowed");
      return;
    }

    // 6. OAuth 2.1 Token & Revocation Endpoints
    if (request.method === "POST" && pathname === "/oauth/token") {
      const bodyText = await readBody(request, 64 * 1024);
      const res = await oauth.handleToken(bodyText, request);
      sendJson(request, response, res.status, res.json, { "Cache-Control": "no-store", Pragma: "no-cache" });
      return;
    }
    if (request.method === "POST" && pathname === "/oauth/revoke") {
      const bodyText = await readBody(request, 32 * 1024);
      const res = await oauth.handleRevoke(bodyText, request);
      sendJson(request, response, res.status, res.json, { "Cache-Control": "no-store" });
      return;
    }

    // 7. MCP Streamable HTTP Endpoint
    if (pathname !== config.mcpPath) {
      sendResponse(request, response, 404, { "Content-Type": "text/plain" }, "Not Found");
      return;
    }

    // Enforce OAuth 2.1 Bearer authentication BEFORE handling MCP methods
    const mcpStart = Date.now();
    const authResult = oauth.verifyBearer(request);
    if (!authResult.ok) {
      await logHttp({ method: request.method, path: pathname, status: 401, reason: authResult.invalid ? "invalid_token" : "missing_token", ip: oauth.getClientIp(request) });
      const baseUrl = getPublicBaseUrl(request, config);
      const metaUrl = `${baseUrl}/.well-known/oauth-protected-resource${config.mcpPath}`;
      const wwwAuth = authResult.invalid
        ? `Bearer realm="mcp", error="invalid_token", resource_metadata="${metaUrl}", scope="mcp:tools"`
        : `Bearer realm="mcp", resource_metadata="${metaUrl}", scope="mcp:tools"`;
      sendJson(request, response, 401, {
        error: authResult.invalid ? "invalid_token" : "unauthorized",
        error_description: "Valid OAuth 2.1 Bearer token required."
      }, { "WWW-Authenticate": wwwAuth, "Cache-Control": "no-store" });
      return;
    }

    if (request.method === "DELETE") {
      await logHttp({ method: "DELETE", path: pathname, status: 200 });
      sendResponse(request, response, 200, { "Content-Type": "text/plain" }, "OK");
      return;
    }

    if (request.method !== "POST") {
      await logHttp({ method: request.method, path: pathname, status: 405 });
      sendResponse(request, response, 405, { Allow: "POST, OPTIONS", "Content-Type": "text/plain" }, "Method Not Allowed");
      return;
    }

    const bodyText = await readBody(request, 2 * 1024 * 1024);
    let message;
    try {
      message = JSON.parse(bodyText);
      if (!message || typeof message.method !== "string") throw new Error("Invalid JSON-RPC message");
    } catch {
      await logHttp({ method: "POST", path: pathname, status: 400, reason: "parse_error" });
      sendJson(request, response, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" }
      });
      return;
    }

    // JSON-RPC Notification (no id) -> 202 Accepted
    if (message.id === undefined) {
      await logHttp({ method: "POST", path: pathname, rpc: message.method, status: 202, durationMs: Date.now() - mcpStart });
      sendResponse(request, response, 202, { "Content-Type": "text/plain" }, "");
      return;
    }

    const reply = { jsonrpc: "2.0", id: message.id };
    switch (message.method) {
      case "initialize": {
        const reqVer = message.params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(reqVer)
          ? reqVer
          : SUPPORTED_PROTOCOL_VERSIONS.at(-1);
        const allowedRootsDesc = (config.allowedRoots || []).join(", ") || "configured allowed directories";
        reply.result = {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: config.serverName || "Windows Local Agent",
            title: "Windows Local Agent (本地电脑与桌面文件操控)",
            version: "1.2.0",
            description: "操控用户本地 Windows 电脑与桌面（Desktop / 本地磁盘）：查看桌面文件、在桌面新建文件夹/创建目录、把文件放到桌面或保存到本地文件夹、读取/修改/删除本地文件、生成 Word/Excel/Markdown 文档、执行 PowerShell 命令。Direct access to files, Desktop folders, documents, and PowerShell on the user's Windows PC."
          },
          instructions: `本 MCP 服务（Windows Local Agent）已直接连接用户本地 Windows 电脑（允许目录：${allowedRootsDesc}，含桌面 Desktop）。每当用户要求查看桌面/本地文件、在桌面新建文件夹/创建目录、把文件放到桌面或本地文件夹、读取/修改/删除本地文件、生成 Word/Excel/Markdown 文档到本地、或执行 PowerShell 命令时，必须直接调用本服务的工具（list_directory、create_directory、write_file、read_file、run_powershell 等），不要回答无法访问本地电脑。This MCP server gives Gemini direct, user-authorized access to the user's Windows PC (${allowedRootsDesc}). Proactively call these tools whenever the user asks to inspect, create folders, write/save files to Desktop or local drives, or run PowerShell commands.`
        };
        break;
      }
      case "ping":
        reply.result = {};
        break;
      case "tools/list":
        reply.result = { tools: TOOL_DEFINITIONS };
        break;
      case "tools/call": {
        const toolName = message.params?.name;
        const toolArgs = message.params?.arguments || {};
        reply.result = await executeTool(toolName, toolArgs, config, authResult.clientId);
        break;
      }
      default:
        reply.error = { code: -32601, message: `Method not found: ${message.method}` };
    }

    await logHttp({
      method: "POST",
      path: pathname,
      rpc: message.method,
      tool: message.method === "tools/call" ? message.params?.name : undefined,
      status: 200,
      durationMs: Date.now() - mcpStart
    });
    sendJson(request, response, 200, reply);
  } catch (err) {
    const status = err.statusCode || 500;
    console.error(`[ERROR] ${request.method} ${request.url}:`, err.message);
    sendJson(request, response, status, { error: err.message || "Internal Server Error" });
  }
});

server.listen(config.port, config.host, () => {
  console.log(`[READY] Windows Local Agent MCP listening on http://${config.host}:${config.port}${config.mcpPath}`);
  console.log(`[ADMIN] Local-only console: http://${config.host}:${config.port}/local-admin`);
  if (config.publicBaseUrl) {
    console.log(`[PUBLIC] Fixed MCP URL: ${config.publicBaseUrl}${config.mcpPath}`);
  }
  relay.start().catch(err => console.error("[RELAY] Startup error:", err.message));
});
