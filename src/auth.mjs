import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson, DATA_DIR, INITIAL_PASSPHRASE_PATH, verifyPassphrase } from "./config.mjs";
import { appendAuditLog } from "./security.mjs";

const OAUTH_STATE_PATH = path.join(DATA_DIR, "oauth-state.json");

function sha256Hex(str) {
  return createHash("sha256").update(String(str), "utf8").digest("hex");
}

function sha256Base64Url(str) {
  return createHash("sha256").update(String(str), "utf8").digest("base64url");
}

function safeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function getPublicBaseUrl(request, config) {
  if (config.publicBaseUrl && config.publicBaseUrl.trim()) {
    return config.publicBaseUrl.trim().replace(/\/+$/, "");
  }
  const fwdHost = request.headers["x-forwarded-host"] || request.headers.host || `${config.host}:${config.port}`;
  const fwdProto = request.headers["x-forwarded-proto"] || (String(fwdHost).startsWith("127.0.0.1") || String(fwdHost).startsWith("localhost") ? "http" : "https");
  const host = String(fwdHost).split(",")[0].trim();
  const proto = String(fwdProto).split(",")[0].trim();
  return `${proto}://${host}`;
}

export class OAuthManager {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.state = { clients: {}, accessTokens: {}, refreshTokens: {} };
    this.authCodes = new Map(); // code -> record (short-lived, memory only)
    this.csrfTokens = new Map(); // nonce -> { expiresAt, params }
    this.failedLogins = new Map(); // ip -> { count, resetAt }
  }

  async load() {
    try {
      const raw = await readFile(OAUTH_STATE_PATH, "utf8");
      const parsed = JSON.parse(raw);
      this.state = {
        clients: parsed.clients || {},
        accessTokens: parsed.accessTokens || {},
        refreshTokens: parsed.refreshTokens || {}
      };
      this.pruneExpired();
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      await this.save();
    }
  }

  async save() {
    this.pruneExpired();
    await atomicWriteJson(OAUTH_STATE_PATH, this.state);
  }

  pruneExpired() {
    const now = Date.now();
    for (const [k, v] of Object.entries(this.state.accessTokens)) {
      if (!v || v.expiresAt <= now) delete this.state.accessTokens[k];
    }
    for (const [k, v] of Object.entries(this.state.refreshTokens)) {
      if (!v || v.expiresAt <= now) delete this.state.refreshTokens[k];
    }
    for (const [k, v] of this.authCodes.entries()) {
      if (!v || v.expiresAt <= now) this.authCodes.delete(k);
    }
    for (const [k, v] of this.csrfTokens.entries()) {
      if (!v || v.expiresAt <= now) this.csrfTokens.delete(k);
    }
    for (const [ip, rec] of this.failedLogins.entries()) {
      if (!rec || rec.resetAt <= now) this.failedLogins.delete(ip);
    }
  }

  getClientIp(request) {
    const cf = request.headers["cf-connecting-ip"];
    if (cf) return String(cf).trim();
    const xff = request.headers["x-forwarded-for"];
    if (xff) return String(xff).split(",")[0].trim();
    return request.socket?.remoteAddress || "unknown";
  }

  isRateLimited(ip) {
    this.pruneExpired();
    const rec = this.failedLogins.get(ip);
    return Boolean(rec && rec.count >= 5 && rec.resetAt > Date.now());
  }

  recordFailedLogin(ip) {
    const now = Date.now();
    const rec = this.failedLogins.get(ip);
    if (!rec || rec.resetAt <= now) {
      this.failedLogins.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
    } else {
      rec.count += 1;
    }
  }

  clearFailedLogin(ip) {
    this.failedLogins.delete(ip);
  }

  getProtectedResourceMetadata(request) {
    const config = this.getConfig();
    const baseUrl = getPublicBaseUrl(request, config);
    const mcpUrl = `${baseUrl}${config.mcpPath}`;
    return {
      resource: mcpUrl,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:tools"],
      resource_name: config.serverName || "Windows Local Agent"
    };
  }

  getAuthServerMetadata(request) {
    const config = this.getConfig();
    const baseUrl = getPublicBaseUrl(request, config);
    return {
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/oauth/authorize`,
      token_endpoint: `${baseUrl}/oauth/token`,
      registration_endpoint: `${baseUrl}/oauth/register`,
      revocation_endpoint: `${baseUrl}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp:tools"]
    };
  }

  async handleRegister(bodyText, request) {
    let payload;
    try {
      payload = JSON.parse(bodyText || "{}");
    } catch {
      return { status: 400, json: { error: "invalid_client_metadata", error_description: "Invalid JSON body." } };
    }

    const redirectUris = Array.isArray(payload.redirect_uris) ? payload.redirect_uris : [];
    if (redirectUris.length === 0 || redirectUris.length > 10) {
      return { status: 400, json: { error: "invalid_redirect_uri", error_description: "redirect_uris must be a non-empty array." } };
    }
    for (const uri of redirectUris) {
      try {
        const u = new URL(uri);
        const isLocal = u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
        if (u.protocol !== "https:" && !isLocal) {
          return { status: 400, json: { error: "invalid_redirect_uri", error_description: "Redirect URI must use HTTPS." } };
        }
      } catch {
        return { status: 400, json: { error: "invalid_redirect_uri", error_description: `Malformed redirect_uri: ${uri}` } };
      }
    }

    const authMethod = ["none", "client_secret_post", "client_secret_basic"].includes(payload.token_endpoint_auth_method)
      ? payload.token_endpoint_auth_method
      : "none";
    const clientName = String(payload.client_name || "MCP Client").slice(0, 120);
    const clientId = "mcp_" + randomBytes(16).toString("hex");
    const issuedAt = Math.floor(Date.now() / 1000);

    let plainSecret = undefined;
    let secretHash = null;
    if (authMethod !== "none") {
      plainSecret = "mcps_" + randomBytes(24).toString("hex");
      secretHash = sha256Hex(plainSecret);
    }

    this.state.clients[clientId] = {
      clientId,
      clientName,
      redirectUris,
      tokenEndpointAuthMethod: authMethod,
      clientSecretHash: secretHash,
      createdAt: new Date().toISOString()
    };
    await this.save();
    await appendAuditLog({
      event: "oauth_client_registered",
      clientId,
      clientName,
      redirectUris,
      authMethod,
      ip: this.getClientIp(request)
    });

    const resp = {
      client_id: clientId,
      client_id_issued_at: issuedAt,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: authMethod,
      scope: "mcp:tools"
    };
    if (plainSecret) {
      resp.client_secret = plainSecret;
      resp.client_secret_expires_at = 0;
    }
    return { status: 201, json: resp };
  }

  validateAuthorizeParams(params) {
    const responseType = params.get("response_type") || "";
    const clientId = params.get("client_id") || "";
    const redirectUri = params.get("redirect_uri") || "";
    const state = params.get("state") || "";
    const scope = params.get("scope") || "mcp:tools";
    const codeChallenge = params.get("code_challenge") || "";
    const codeChallengeMethod = params.get("code_challenge_method") || "";
    const resource = params.get("resource") || "";

    const client = this.state.clients[clientId];
    if (!client) {
      return { error: "未知的 client_id，请重新在 Gemini 中发起关联。" };
    }
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
      return { error: "redirect_uri 与已注册客户端不匹配，已拒绝请求。" };
    }
    if (responseType !== "code") {
      return { redirectError: "unsupported_response_type", redirectUri, state };
    }
    if (!codeChallenge || codeChallengeMethod !== "S256") {
      return { redirectError: "invalid_request", errorDescription: "PKCE S256 is required.", redirectUri, state };
    }
    return {
      ok: true,
      client,
      params: { clientId, redirectUri, state, scope, codeChallenge, codeChallengeMethod, resource }
    };
  }

  renderAuthorizePage({ client, params, csrfNonce, errorMessage = "" }) {
    const config = this.getConfig();
    return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>授权访问 - ${escapeHtml(config.serverName)}</title>
  <style>
    body { font-family: "Microsoft YaHei UI", system-ui, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; box-sizing: border-box; }
    .card { width: 100%; max-width: 480px; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }
    h1 { margin: 0 0 8px; font-size: 20px; color: #f8fafc; }
    .sub { color: #94a3b8; font-size: 13px; margin-bottom: 20px; }
    .meta { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 14px; font-size: 13px; margin-bottom: 18px; line-height: 1.6; word-break: break-all; }
    .meta b { color: #cbd5e1; }
    .err { background: #450a0a; border: 1px solid #dc2626; color: #fecaca; border-radius: 8px; padding: 10px 12px; font-size: 13px; margin-bottom: 16px; }
    label { display: block; font-size: 13px; margin-bottom: 6px; color: #cbd5e1; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 11px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 15px; margin-bottom: 18px; }
    .actions { display: flex; gap: 10px; }
    button { flex: 1; padding: 11px; border-radius: 8px; border: none; font-size: 14px; font-weight: 600; cursor: pointer; }
    .approve { background: #22c55e; color: #052e16; }
    .approve:hover { background: #16a34a; color: #fff; }
    .deny { background: #334155; color: #e2e8f0; }
    .deny:hover { background: #475569; }
    .note { font-size: 12px; color: #94a3b8; margin-top: 16px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>授权连接到你的 Windows 电脑</h1>
    <div class="sub">${escapeHtml(config.serverName)} · OAuth 2.1 + PKCE 安全验证</div>
    <div class="meta">
      <div><b>请求应用：</b>${escapeHtml(client.clientName)}</div>
      <div><b>回调地址：</b>${escapeHtml(params.redirectUri)}</div>
      <div><b>申请权限：</b>${escapeHtml(params.scope)}</div>
    </div>
    ${errorMessage ? `<div class="err">${escapeHtml(errorMessage)}</div>` : ""}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfNonce)}" />
      <label for="passphrase">请输入你的本机主口令 (Master Passphrase)</label>
      <input id="passphrase" name="passphrase" type="password" autocomplete="current-password" autofocus required />
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny" formnovalidate>拒绝</button>
        <button class="approve" type="submit" name="decision" value="approve">确认授权</button>
      </div>
    </form>
    <div class="note">
      提示：初始口令保存在你电脑的 <code>${escapeHtml(INITIAL_PASSPHRASE_PATH)}</code>。授权后可在 <code>http://127.0.0.1:${config.port}/local-admin</code> 随时吊销令牌。
    </div>
  </div>
</body>
</html>`;
  }

  handleAuthorizeGet(urlObj) {
    this.pruneExpired();
    const check = this.validateAuthorizeParams(urlObj.searchParams);
    if (check.error) {
      return { status: 400, html: `<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;padding:30px"><h2>授权请求无效</h2><p>${escapeHtml(check.error)}</p></body>` };
    }
    if (check.redirectError) {
      const target = new URL(check.redirectUri);
      target.searchParams.set("error", check.redirectError);
      if (check.errorDescription) target.searchParams.set("error_description", check.errorDescription);
      if (check.state) target.searchParams.set("state", check.state);
      return { status: 302, location: target.toString() };
    }

    const csrfNonce = randomBytes(24).toString("hex");
    this.csrfTokens.set(csrfNonce, {
      expiresAt: Date.now() + 10 * 60 * 1000,
      params: check.params
    });
    return {
      status: 200,
      html: this.renderAuthorizePage({ client: check.client, params: check.params, csrfNonce })
    };
  }

  async handleAuthorizePost(bodyText, request) {
    this.pruneExpired();
    const form = new URLSearchParams(bodyText);
    const csrfToken = form.get("csrf_token") || "";
    const decision = form.get("decision") || "deny";
    const passphrase = form.get("passphrase") || "";
    const ip = this.getClientIp(request);

    const session = this.csrfTokens.get(csrfToken);
    if (!session || session.expiresAt <= Date.now()) {
      return { status: 400, html: `<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;padding:30px"><h2>授权会话已过期</h2><p>请返回 Gemini 重新发起关联。</p></body>` };
    }
    this.csrfTokens.delete(csrfToken);

    const { params } = session;
    const client = this.state.clients[params.clientId];
    if (!client) {
      return { status: 400, html: `<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;padding:30px"><h2>客户端不存在</h2></body>` };
    }

    if (decision !== "approve") {
      await appendAuditLog({ event: "oauth_authorize_denied", clientId: client.clientId, ip });
      const target = new URL(params.redirectUri);
      target.searchParams.set("error", "access_denied");
      if (params.state) target.searchParams.set("state", params.state);
      return { status: 302, location: target.toString() };
    }

    if (this.isRateLimited(ip)) {
      const nextNonce = randomBytes(24).toString("hex");
      this.csrfTokens.set(nextNonce, { expiresAt: Date.now() + 10 * 60 * 1000, params });
      return {
        status: 429,
        html: this.renderAuthorizePage({
          client,
          params,
          csrfNonce: nextNonce,
          errorMessage: "口令错误次数过多，已暂时锁定 15 分钟。"
        })
      };
    }

    const config = this.getConfig();
    const valid = verifyPassphrase(passphrase, config.auth.passphraseSalt, config.auth.passphraseHash);
    if (!valid) {
      this.recordFailedLogin(ip);
      await appendAuditLog({ event: "oauth_authorize_bad_passphrase", clientId: client.clientId, ip });
      const nextNonce = randomBytes(24).toString("hex");
      this.csrfTokens.set(nextNonce, { expiresAt: Date.now() + 10 * 60 * 1000, params });
      return {
        status: 401,
        html: this.renderAuthorizePage({
          client,
          params,
          csrfNonce: nextNonce,
          errorMessage: "主口令不正确，请重试。"
        })
      };
    }

    this.clearFailedLogin(ip);
    const code = randomBytes(32).toString("base64url");
    this.authCodes.set(code, {
      clientId: client.clientId,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      scope: params.scope,
      resource: params.resource,
      expiresAt: Date.now() + 5 * 60 * 1000
    });
    await appendAuditLog({ event: "oauth_authorize_approved", clientId: client.clientId, clientName: client.clientName, ip });

    const target = new URL(params.redirectUri);
    target.searchParams.set("code", code);
    if (params.state) target.searchParams.set("state", params.state);
    return { status: 302, location: target.toString() };
  }

  extractClientAuth(request, params) {
    let clientId = params.get("client_id") || "";
    let clientSecret = params.get("client_secret") || "";
    const authHeader = request.headers.authorization || "";
    if (authHeader.startsWith("Basic ")) {
      try {
        const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
        const colon = decoded.indexOf(":");
        if (colon >= 0) {
          clientId = decodeURIComponent(decoded.slice(0, colon));
          clientSecret = decodeURIComponent(decoded.slice(colon + 1));
        }
      } catch {}
    }
    return { clientId, clientSecret };
  }

  verifyClientCredentials(client, clientSecret) {
    if (client.tokenEndpointAuthMethod === "none" && !client.clientSecretHash) {
      return true;
    }
    if (!clientSecret || !client.clientSecretHash) return false;
    return safeEqualStr(sha256Hex(clientSecret), client.clientSecretHash);
  }

  async mintTokens(clientId, scope) {
    const config = this.getConfig();
    const accessTtlSec = Number(config.auth.accessTokenTtlSec) || 86400;
    const refreshTtlSec = Number(config.auth.refreshTokenTtlSec) || 7776000;
    const now = Date.now();

    const accessToken = "mcp_at_" + randomBytes(32).toString("base64url");
    const refreshToken = "mcp_rt_" + randomBytes(32).toString("base64url");

    this.state.accessTokens[sha256Hex(accessToken)] = {
      clientId,
      scope,
      issuedAt: now,
      expiresAt: now + accessTtlSec * 1000
    };
    this.state.refreshTokens[sha256Hex(refreshToken)] = {
      clientId,
      scope,
      issuedAt: now,
      expiresAt: now + refreshTtlSec * 1000
    };
    await this.save();

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: accessTtlSec,
      refresh_token: refreshToken,
      scope: scope || "mcp:tools"
    };
  }

  parseTokenBody(bodyText, contentType) {
    if (String(contentType || "").includes("application/json")) {
      const obj = JSON.parse(bodyText || "{}");
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined && v !== null) params.set(k, String(v));
      }
      return params;
    }
    return new URLSearchParams(bodyText || "");
  }

  async handleToken(bodyText, request) {
    this.pruneExpired();
    let params;
    try {
      params = this.parseTokenBody(bodyText, request.headers["content-type"]);
    } catch {
      return { status: 400, json: { error: "invalid_request", error_description: "Malformed request body." } };
    }

    const grantType = params.get("grant_type") || "";
    const { clientId, clientSecret } = this.extractClientAuth(request, params);
    const client = this.state.clients[clientId];

    if (grantType === "authorization_code") {
      const code = params.get("code") || "";
      const redirectUri = params.get("redirect_uri") || "";
      const codeVerifier = params.get("code_verifier") || "";

      const record = this.authCodes.get(code);
      if (!record) {
        return { status: 400, json: { error: "invalid_grant", error_description: "Invalid or expired authorization code." } };
      }
      this.authCodes.delete(code);

      if (record.expiresAt <= Date.now()) {
        return { status: 400, json: { error: "invalid_grant", error_description: "Authorization code expired." } };
      }
      if (!client || record.clientId !== client.clientId) {
        return { status: 401, json: { error: "invalid_client", error_description: "Client mismatch." } };
      }
      if (!this.verifyClientCredentials(client, clientSecret)) {
        return { status: 401, json: { error: "invalid_client", error_description: "Invalid client secret." } };
      }
      if (redirectUri !== record.redirectUri) {
        return { status: 400, json: { error: "invalid_grant", error_description: "redirect_uri mismatch." } };
      }
      if (!codeVerifier || !safeEqualStr(sha256Base64Url(codeVerifier), record.codeChallenge)) {
        return { status: 400, json: { error: "invalid_grant", error_description: "PKCE verification failed." } };
      }

      const tokens = await this.mintTokens(client.clientId, record.scope);
      await appendAuditLog({ event: "oauth_token_issued", grantType, clientId: client.clientId, ip: this.getClientIp(request) });
      return { status: 200, json: tokens };
    }

    if (grantType === "refresh_token") {
      const refreshToken = params.get("refresh_token") || "";
      const rtHash = sha256Hex(refreshToken);
      const record = this.state.refreshTokens[rtHash];
      if (!record || record.expiresAt <= Date.now()) {
        return { status: 400, json: { error: "invalid_grant", error_description: "Invalid or expired refresh token." } };
      }
      const rtClient = client || this.state.clients[record.clientId];
      if (!rtClient || rtClient.clientId !== record.clientId) {
        return { status: 401, json: { error: "invalid_client", error_description: "Client mismatch." } };
      }
      if (client && !this.verifyClientCredentials(rtClient, clientSecret)) {
        return { status: 401, json: { error: "invalid_client", error_description: "Invalid client secret." } };
      }

      delete this.state.refreshTokens[rtHash];
      const tokens = await this.mintTokens(rtClient.clientId, record.scope);
      await appendAuditLog({ event: "oauth_token_refreshed", clientId: rtClient.clientId, ip: this.getClientIp(request) });
      return { status: 200, json: tokens };
    }

    return { status: 400, json: { error: "unsupported_grant_type" } };
  }

  async handleRevoke(bodyText, request) {
    let params;
    try {
      params = this.parseTokenBody(bodyText, request.headers["content-type"]);
    } catch {
      return { status: 200, json: { revoked: false } };
    }
    const token = params.get("token") || "";
    if (token) {
      const h = sha256Hex(token);
      delete this.state.accessTokens[h];
      delete this.state.refreshTokens[h];
      await this.save();
    }
    return { status: 200, json: { revoked: true } };
  }

  verifyBearer(request) {
    this.pruneExpired();
    const config = this.getConfig();
    if (config.auth?.requireAuth === false) {
      return { ok: true, clientId: "auth-disabled" };
    }
    const authHeader = request.headers.authorization || "";
    if (!authHeader.startsWith("Bearer ")) {
      return { ok: false, missing: true };
    }
    const token = authHeader.slice(7).trim();
    if (!token) return { ok: false, missing: true };
    const record = this.state.accessTokens[sha256Hex(token)];
    if (!record || record.expiresAt <= Date.now()) {
      return { ok: false, invalid: true };
    }
    return { ok: true, clientId: record.clientId, scope: record.scope };
  }

  async revokeAllTokens() {
    this.state.accessTokens = {};
    this.state.refreshTokens = {};
    this.authCodes.clear();
    await this.save();
    await appendAuditLog({ event: "oauth_all_tokens_revoked" });
  }

  async createStaticClient(clientName = "Gemini Manual Client", redirectUris = ["https://gemini.google.com/oauth-callback", "https://vertexaisearch.cloud.google.com/oauth-redirect"]) {
    const clientId = "mcp_static_" + randomBytes(12).toString("hex");
    const plainSecret = "mcps_" + randomBytes(24).toString("hex");
    this.state.clients[clientId] = {
      clientId,
      clientName,
      redirectUris,
      tokenEndpointAuthMethod: "client_secret_post",
      clientSecretHash: sha256Hex(plainSecret),
      createdAt: new Date().toISOString()
    };
    await this.save();
    return { clientId, clientSecret: plainSecret };
  }

  getSummary() {
    this.pruneExpired();
    return {
      clientCount: Object.keys(this.state.clients).length,
      clients: Object.values(this.state.clients).map(c => ({
        clientId: c.clientId,
        clientName: c.clientName,
        redirectUris: c.redirectUris,
        createdAt: c.createdAt
      })),
      activeAccessTokens: Object.keys(this.state.accessTokens).length,
      activeRefreshTokens: Object.keys(this.state.refreshTokens).length
    };
  }
}
