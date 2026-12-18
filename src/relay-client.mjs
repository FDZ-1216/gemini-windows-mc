import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { DATA_DIR } from "./config.mjs";

export const TUNNEL_CONFIG_PATH = path.join(DATA_DIR, "tunnel-relay.json");

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host"
]);

const PING_INTERVAL_MS = 6000;
const PONG_TIMEOUT_MS = 5000;
const ROLLING_REFRESH_MS = 15 * 60 * 1000;

function ts() {
  return new Date().toISOString();
}

function forwardToLocal(localHost, localPort, reqMsg) {
  return new Promise((resolve) => {
    const bodyBuf = reqMsg.bodyBase64 ? Buffer.from(reqMsg.bodyBase64, "base64") : Buffer.alloc(0);
    const outHeaders = {};
    for (const [k, v] of Object.entries(reqMsg.headers || {})) {
      const lower = k.toLowerCase();
      if (HOP_BY_HOP.has(lower)) continue;
      outHeaders[lower] = v;
    }
    if (bodyBuf.length > 0) {
      outHeaders["content-length"] = String(bodyBuf.length);
    }
    if (!outHeaders["x-forwarded-for"]) {
      outHeaders["x-forwarded-for"] = outHeaders["cf-connecting-ip"] || "relay";
    }

    const req = http.request({
      hostname: localHost,
      port: localPort,
      path: reqMsg.path || "/",
      method: reqMsg.method || "GET",
      headers: outHeaders
    }, (res) => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const respBuf = Buffer.concat(chunks);
        resolve({
          type: "http_res",
          id: reqMsg.id,
          status: res.statusCode || 500,
          headers: res.headers,
          bodyBase64: respBuf.toString("base64")
        });
      });
    });

    req.on("error", (err) => {
      const errBody = Buffer.from(JSON.stringify({ error: "local_unreachable", message: err.message }), "utf8");
      resolve({
        type: "http_res",
        id: reqMsg.id,
        status: 502,
        headers: { "content-type": "application/json" },
        bodyBase64: errBody.toString("base64")
      });
    });

    if (bodyBuf.length > 0 && reqMsg.method !== "GET" && reqMsg.method !== "HEAD") {
      req.write(bodyBuf);
    }
    req.end();
  });
}

class RelaySlot {
  constructor(slotId, parent) {
    this.slotId = slotId;
    this.parent = parent;
    this.ws = null;
    this.connected = false;
    this.connectedAt = 0;
    this.lastPongAt = 0;
    this.lastError = null;
    this.reconnectDelayMs = 300;
    this.pingTimer = null;
    this.pongTimer = null;
    this.reconnectTimer = null;
    this.refreshTimer = null;
  }

  getSlotUrl() {
    const u = new URL(this.parent.relayUrl);
    u.searchParams.set("slot", String(this.slotId));
    return u.toString();
  }

  connect() {
    if (this.parent.stopped) return;
    this.cleanupTimers();
    const url = this.getSlotUrl();

    try {
      const ws = new WebSocket(url, {
        headers: { Authorization: `Bearer ${this.parent.tunnelSecret}` }
      });
      this.ws = ws;
      // A dead TCP connection may never finish the WebSocket close handshake.
      const reset = () => {
        if (this.ws !== ws || this.parent.stopped) return;
        this.ws = null;
        this.connected = false;
        this.cleanupTimers();
        try { ws.close(); } catch {}
        this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelayMs + this.slotId * 500);
        this.reconnectDelayMs = Math.min(15000, this.reconnectDelayMs * 2);
      };
      this.openTimer = setTimeout(reset, 15000);

      ws.addEventListener("open", () => {
        if (this.ws !== ws) {
          try { ws.close(); } catch {}
          return;
        }
        clearTimeout(this.openTimer);
        this.connected = true;
        this.connectedAt = Date.now();
        this.lastPongAt = Date.now();
        this.lastError = null;
        this.reconnectDelayMs = 300;
        this.parent.lastConnectedAt = new Date().toISOString();
        console.log(`${ts()} [RELAY slot=${this.slotId}] Connected (${this.parent.getConnectedCount()}/2 active)`);

        this.pingTimer = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN || Date.now() - this.lastPongAt > 30000) {
            reset();
            return;
          }
          try {
            ws.send(JSON.stringify({ type: "ping", slot: this.slotId }));
            clearTimeout(this.pongTimer);
            this.pongTimer = setTimeout(() => {
              console.warn(`${ts()} [RELAY slot=${this.slotId}] Pong timeout; forcing fast reconnect`);
              reset();
            }, PONG_TIMEOUT_MS);
          } catch {
            reset();
          }
        }, PING_INTERVAL_MS);

        // Staggered rolling refresh so no NAT/proxy holds a stale long-lived socket
        const refreshDelay = ROLLING_REFRESH_MS + (this.slotId * 180000);
        this.refreshTimer = setTimeout(() => {
          // Only proactively recycle this slot if the peer slot is currently connected and healthy!
          const otherHealthy = this.parent.slots.some(s => s !== this && s.connected && (Date.now() - s.lastPongAt) < 12000);
          if (otherHealthy && ws.readyState === WebSocket.OPEN) {
            console.log(`${ts()} [RELAY slot=${this.slotId}] Proactive rolling refresh (backup slot healthy)`);
            reset();
          }
        }, refreshDelay);
      });

      ws.addEventListener("message", async (event) => {
        if (this.ws !== ws) return;
        let msg;
        try {
          msg = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8"));
        } catch {
          return;
        }
        if (msg.type === "pong") {
          this.lastPongAt = Date.now();
          clearTimeout(this.pongTimer);
          return;
        }
        if (msg.type === "http_req" && msg.id) {
          // Immediately ACK receipt so Cloudflare knows this socket is alive (prevents zombie failover!)
          if (ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify({ type: "http_ack", id: msg.id })); } catch {}
          }
          const cfg = this.parent.getConfig();
          const resMsg = await forwardToLocal(cfg.host || "127.0.0.1", cfg.port || 41829, msg);
          if (ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify(resMsg)); } catch {}
          }
        }
      });

      ws.addEventListener("close", (ev) => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.connected = false;
        this.cleanupTimers();
        if (!this.parent.stopped) {
          const delay = ev.reason === "rolling_refresh" ? 150 : this.reconnectDelayMs;
          console.log(`${ts()} [RELAY slot=${this.slotId}] Closed (code=${ev.code}${ev.reason ? " " + ev.reason : ""}); retrying in ${delay}ms (${this.parent.getConnectedCount()}/2 active)`);
          this.reconnectTimer = setTimeout(() => this.connect(), delay);
          this.reconnectDelayMs = Math.min(Math.round(this.reconnectDelayMs * 1.8), 4000);
        }
      });

      ws.addEventListener("error", (ev) => {
        if (this.ws !== ws) return;
        this.lastError = ev?.message || "WebSocket error";
        this.parent.lastError = this.lastError;
        reset();
      });
    } catch (err) {
      this.lastError = err.message;
      this.parent.lastError = err.message;
      console.error(`${ts()} [RELAY slot=${this.slotId}] Connect exception:`, err.message);
      this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelayMs);
      this.reconnectDelayMs = Math.min(Math.round(this.reconnectDelayMs * 1.8), 4000);
    }
  }

  cleanupTimers() {
    clearTimeout(this.openTimer);
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.refreshTimer) { clearTimeout(this.refreshTimer); this.refreshTimer = null; }
  }

  stop() {
    this.cleanupTimers();
    if (this.ws) {
      try { this.ws.close(1000, "shutdown"); } catch {}
      this.ws = null;
    }
    this.connected = false;
  }
}

export class RelayClient {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.relayUrl = "";
    this.tunnelSecret = "";
    this.lastConnectedAt = null;
    this.lastError = null;
    this.stopped = false;
    this.slots = [new RelaySlot(0, this), new RelaySlot(1, this)];
  }

  getConnectedCount() {
    return this.slots.filter(s => s.connected).length;
  }

  async start() {
    let tunnelCfg;
    try {
      const raw = await readFile(TUNNEL_CONFIG_PATH, "utf8");
      tunnelCfg = JSON.parse(raw);
    } catch {
      console.log("[RELAY] No data/tunnel-relay.json configured yet; running local-only.");
      return;
    }
    if (!tunnelCfg?.relayUrl || !tunnelCfg?.tunnelSecret) {
      console.log("[RELAY] tunnel-relay.json incomplete; skipping relay client.");
      return;
    }
    this.relayUrl = tunnelCfg.relayUrl;
    this.tunnelSecret = tunnelCfg.tunnelSecret;
    // Start slot 0 immediately, stagger slot 1 by 2.5s for clean dual-slot redundancy
    this.slots[0].connect();
    setTimeout(() => {
      if (!this.stopped) this.slots[1].connect();
    }, 2500);
  }

  stop() {
    this.stopped = true;
    for (const s of this.slots) s.stop();
  }

  getStatus() {
    const active = this.getConnectedCount();
    return {
      configured: Boolean(this.relayUrl),
      connected: active > 0,
      activeSlots: active,
      totalSlots: this.slots.length,
      relayUrl: this.relayUrl,
      lastConnectedAt: this.lastConnectedAt,
      lastError: this.lastError
    };
  }
}
