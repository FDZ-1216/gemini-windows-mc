import { DurableObject } from "cloudflare:workers";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "accept-encoding"
]);

const ACK_TIMEOUT_MS = 2000;
const WAIT_AGENT_TIMEOUT_MS = 12000;
const IDEMPOTENT_RESPONSE_TIMEOUT_MS = 3500;
const RESPONSE_TIMEOUT_MS = 135000;

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  if (bytes.length === 0) return "";
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToUint8Array(b64) {
  if (!b64) return new Uint8Array(0);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function timingSafeBearerCheck(headerVal, secret) {
  if (!secret || !headerVal || !headerVal.startsWith("Bearer ")) return false;
  const provided = headerVal.slice(7).trim();
  const enc = new TextEncoder();
  const [h1, h2] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(secret))
  ]);
  const a = new Uint8Array(h1);
  const b = new Uint8Array(h2);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export class TunnelRelay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.pending = new Map(); // reqId -> { ws, acked, resolve, reject, ackTimer, respTimer }
    this.agentWaiters = [];   // [{ resolve, reject, timer }]
    this.lastSeen = new WeakMap(); // ws -> timestamp
  }

  getLiveAgents(excludeSet = null) {
    const all = this.ctx.getWebSockets("agent");
    const filtered = excludeSet ? all.filter(s => !excludeSet.has(s)) : all;
    // Sort newest / most recently active first
    return filtered.sort((a, b) => (this.lastSeen.get(b) || 0) - (this.lastSeen.get(a) || 0));
  }

  notifyAgentWaiters(ws) {
    if (this.agentWaiters.length === 0) return;
    const waiters = this.agentWaiters.splice(0, this.agentWaiters.length);
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.resolve(ws);
    }
  }

  waitForAgent(timeoutMs, excludeSet = null) {
    const live = this.getLiveAgents(excludeSet);
    if (live.length > 0) return Promise.resolve(live[0]);
    return new Promise((resolve, reject) => {
      const entry = {
        resolve: (ws) => resolve(ws),
        reject: (err) => reject(err),
        timer: setTimeout(() => {
          const idx = this.agentWaiters.indexOf(entry);
          if (idx >= 0) this.agentWaiters.splice(idx, 1);
          reject(new Error("Windows PC tunnel agent did not reconnect within wait window"));
        }, timeoutMs)
      };
      this.agentWaiters.push(entry);
    });
  }

  sendOverSocket(ws, reqPayloadBase, options = {}) {
    const { isIdempotent = false, responseTimeoutMs = RESPONSE_TIMEOUT_MS } = options;
    const reqId = crypto.randomUUID();
    const payload = JSON.stringify({ ...reqPayloadBase, id: reqId });
    return new Promise((resolve, reject) => {
      const record = {
        ws,
        acked: false,
        isIdempotent,
        resolve,
        reject,
        ackTimer: null,
        respTimer: null
      };

      record.ackTimer = setTimeout(() => {
        if (!record.acked && this.pending.has(reqId)) {
          this.pending.delete(reqId);
          clearTimeout(record.respTimer);
          // Socket did not ACK in time -> zombie half-open connection; close it and allow failover!
          try { ws.close(1011, "ack_timeout"); } catch {}
          const err = new Error("Agent socket ACK timeout (zombie socket)");
          err.retryable = true;
          reject(err);
        }
      }, ACK_TIMEOUT_MS);

      record.respTimer = setTimeout(() => {
        if (this.pending.has(reqId)) {
          this.pending.delete(reqId);
          clearTimeout(record.ackTimer);
          if (isIdempotent) {
            try { ws.close(1011, "idempotent_response_timeout"); } catch {}
          }
          const err = new Error("Gateway Timeout waiting for local Windows MCP server");
          err.retryable = isIdempotent;
          reject(err);
        }
      }, responseTimeoutMs);

      this.pending.set(reqId, record);
      try {
        ws.send(payload);
      } catch (sendErr) {
        this.pending.delete(reqId);
        clearTimeout(record.ackTimer);
        clearTimeout(record.respTimer);
        try { ws.close(1011, "send_failed"); } catch {}
        const err = new Error("Relay send failed: " + sendErr.message);
        err.retryable = true;
        reject(err);
      }
    });
  }

  async fetch(request) {
    const url = new URL(request.url);

    // 1. Tunnel agent WebSocket registration (supports dual slots: slot=0 and slot=1)
    if (url.pathname === "/_tunnel/connect") {
      if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket") {
        return new Response("Not Found", { status: 404 });
      }
      const ok = await timingSafeBearerCheck(request.headers.get("authorization"), this.env.TUNNEL_SECRET);
      if (!ok) {
        return new Response("Not Found", { status: 404 });
      }

      const rawSlot = url.searchParams.get("slot") || "0";
      const slotTag = rawSlot === "1" ? "slot-1" : "slot-0";

      // Only replace older sockets belonging to the SAME slot, keeping the backup slot alive!
      for (const old of this.ctx.getWebSockets(slotTag)) {
        try { old.close(1000, "slot_replaced"); } catch {}
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ["agent", slotTag]);
      this.lastSeen.set(server, Date.now());
      this.notifyAgentWaiters(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. Relay incoming public HTTPS request with ACK failover + reconnect wait queue
    const bodyBuf = (request.method === "GET" || request.method === "HEAD")
      ? new ArrayBuffer(0)
      : await request.arrayBuffer();

    if (bodyBuf.byteLength > 4 * 1024 * 1024) {
      return new Response("Payload Too Large", { status: 413 });
    }

    const headers = {};
    for (const [k, v] of request.headers.entries()) {
      const lower = k.toLowerCase();
      if (HOP_BY_HOP.has(lower)) continue;
      headers[lower] = v;
    }
    headers["x-forwarded-proto"] = "https";
    headers["x-forwarded-host"] = url.host;
    if (!headers["x-forwarded-for"] && headers["cf-connecting-ip"]) {
      headers["x-forwarded-for"] = headers["cf-connecting-ip"];
    }

    const reqPayloadBase = {
      type: "http_req",
      method: request.method,
      path: url.pathname + url.search,
      headers,
      bodyBase64: arrayBufferToBase64(bodyBuf)
    };

    let isIdempotent = request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS";
    if (!isIdempotent && request.method === "POST" && bodyBuf.byteLength > 0 && bodyBuf.byteLength < 65536) {
      try {
        const parsed = JSON.parse(new TextDecoder().decode(bodyBuf));
        const rpcMethod = parsed?.method;
        if (rpcMethod === "initialize" || rpcMethod === "notifications/initialized" || rpcMethod === "tools/list" || rpcMethod === "ping") {
          isIdempotent = true;
        }
      } catch {}
    }

    const triedSockets = new Set();
    const deadline = Date.now() + WAIT_AGENT_TIMEOUT_MS;
    let lastError = null;
    const maxAttempts = isIdempotent ? 4 : 3;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const remainingWait = Math.max(1000, deadline - Date.now());
      let agent;
      try {
        agent = await this.waitForAgent(remainingWait, triedSockets);
      } catch (err) {
        lastError = err;
        break;
      }

      triedSockets.add(agent);
      try {
        const res = await this.sendOverSocket(agent, reqPayloadBase, {
          isIdempotent,
          responseTimeoutMs: isIdempotent ? IDEMPOTENT_RESPONSE_TIMEOUT_MS : RESPONSE_TIMEOUT_MS
        });
        const status = Number(res.status) || 502;
        const respHeaders = new Headers();
        if (res.headers && typeof res.headers === "object") {
          for (const [k, v] of Object.entries(res.headers)) {
            const lower = k.toLowerCase();
            if (HOP_BY_HOP.has(lower) || lower === "content-length") continue;
            if (Array.isArray(v)) {
              for (const item of v) respHeaders.append(k, String(item));
            } else if (v !== undefined && v !== null) {
              respHeaders.set(k, String(v));
            }
          }
        }
        const noBodyStatus = status === 204 || status === 304 || request.method === "HEAD";
        const bodyBytes = noBodyStatus ? null : base64ToUint8Array(res.bodyBase64 || "");
        return new Response(bodyBytes, { status, headers: respHeaders });
      } catch (err) {
        lastError = err;
        // Only retry if the socket failed before ACK (never double-execute a non-idempotent tool!)
        if (!err.retryable || Date.now() >= deadline) {
          break;
        }
      }
    }

    const isTimeout = lastError && !lastError.retryable && /Gateway Timeout/i.test(lastError.message);
    return new Response(JSON.stringify({
      error: isTimeout ? "gateway_timeout" : "pc_offline",
      message: lastError ? lastError.message : "Windows PC MCP relay agent is currently offline."
    }), {
      status: isTimeout ? 504 : 503,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
    });
  }

  async webSocketMessage(ws, message) {
    this.lastSeen.set(ws, Date.now());
    let msg;
    try {
      msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
    } catch {
      return;
    }
    if (msg.type === "ping") {
      try { ws.send(JSON.stringify({ type: "pong", ts: Date.now() })); } catch {}
      return;
    }
    if (msg.type === "http_ack" && msg.id) {
      const rec = this.pending.get(msg.id);
      if (rec) {
        rec.acked = true;
        clearTimeout(rec.ackTimer);
      }
      return;
    }
    if (msg.type === "http_res" && msg.id) {
      const rec = this.pending.get(msg.id);
      if (rec) {
        clearTimeout(rec.ackTimer);
        clearTimeout(rec.respTimer);
        this.pending.delete(msg.id);
        rec.resolve(msg);
      }
    }
  }

  async webSocketClose(ws) {
    // Reject only requests bound to THIS closed socket (retryable if not yet ACKed!)
    for (const [id, rec] of this.pending.entries()) {
      if (rec.ws === ws) {
        clearTimeout(rec.ackTimer);
        clearTimeout(rec.respTimer);
        this.pending.delete(id);
        const err = new Error("Windows PC tunnel socket closed");
        err.retryable = !rec.acked || Boolean(rec.isIdempotent);
        rec.reject(err);
      }
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}

export default {
  async fetch(request, env) {
    const stub = env.TUNNEL_RELAY.get(env.TUNNEL_RELAY.idFromName("primary"));
    return stub.fetch(request);
  }
};
