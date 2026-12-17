import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BASE_DIR = path.resolve(__dirname, "..");
export const CONFIG_PATH = path.join(BASE_DIR, "config.json");
export const DATA_DIR = path.join(BASE_DIR, "data");
export const LOGS_DIR = path.join(BASE_DIR, "logs");
export const INITIAL_PASSPHRASE_PATH = path.join(DATA_DIR, "INITIAL_PASSPHRASE.txt");

export function hashPassphrase(passphrase, saltHex) {
  const salt = saltHex || randomBytes(16).toString("hex");
  const derived = scryptSync(String(passphrase), salt, 32, { N: 16384, r: 8, p: 1 });
  return { salt, hash: derived.toString("hex") };
}

export function verifyPassphrase(passphrase, saltHex, expectedHashHex) {
  if (!passphrase || !saltHex || !expectedHashHex) return false;
  const { hash } = hashPassphrase(passphrase, saltHex);
  const a = Buffer.from(hash, "hex");
  const b = Buffer.from(expectedHashHex, "hex");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function generateReadablePassphrase() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = randomBytes(20);
  let out = "";
  for (let i = 0; i < 20; i++) {
    if (i > 0 && i % 5 === 0) out += "-";
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

export function createDefaultConfig() {
  const initialPassphrase = generateReadablePassphrase();
  const { salt, hash } = hashPassphrase(initialPassphrase);
  const config = {
    version: 1,
    host: "127.0.0.1",
    port: 41829,
    mcpPath: "/mcp",
    publicBaseUrl: "",
    serverName: "Windows Local Agent",
    allowedRoots: [
      path.join(os.homedir(), "Desktop")
    ],
    blockedPaths: [
      path.join(BASE_DIR, "config.json"),
      DATA_DIR,
      path.join(BASE_DIR, "bin"),
      "C:\\Windows",
      "C:\\Program Files",
      "C:\\Program Files (x86)",
      "C:\\ProgramData"
    ],
    blockedPathSegments: [
      ".ssh",
      ".gnupg",
      ".aws",
      ".codex",
      ".gemini",
      ".cloudflared",
      "AppData"
    ],
    blockedCommandPatterns: [
      "\\bFormat-Volume\\b",
      "\\bClear-Disk\\b",
      "\\bInitialize-Disk\\b",
      "\\bStop-Computer\\b",
      "\\bRestart-Computer\\b",
      "\\bshutdown(\\.exe)?\\b",
      "\\breg\\s+(delete|save)\\b",
      "\\bbcdedit\\b",
      "\\bdiskpart\\b",
      "\\bRemove-Item\\b[^\\n]*\\b([A-Za-z]:\\\\|C:\\\\Windows)\\s*['\"]?\\s*$",
      `${path.basename(BASE_DIR).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\\\(config\\.json|data)`
    ],
    approval: {
      requireLocalApprovalForWrite: true,
      requireLocalApprovalForDelete: true,
      requireLocalApprovalForCommand: true,
      timeoutSeconds: 90
    },
    limits: {
      maxReadBytes: 262144,
      maxWriteBytes: 1048576,
      maxListEntries: 300,
      maxSearchMatches: 150,
      maxCommandOutputChars: 32000,
      defaultCommandTimeoutSec: 30,
      maxCommandTimeoutSec: 120
    },
    auth: {
      requireAuth: true,
      passphraseSalt: salt,
      passphraseHash: hash,
      accessTokenTtlSec: 86400,
      refreshTokenTtlSec: 7776000
    }
  };
  return { config, initialPassphrase };
}

export async function atomicWriteJson(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  await rename(tmpPath, filePath);
}

export async function loadOrCreateConfig() {
  await mkdir(DATA_DIR, { recursive: true });
  await mkdir(LOGS_DIR, { recursive: true });
  try {
    const raw = await readFile(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return parsed;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    const { config, initialPassphrase } = createDefaultConfig();
    await atomicWriteJson(CONFIG_PATH, config);
    const note = [
      "Windows Local Agent MCP - 初始授权口令 (Master Passphrase)",
      "========================================================",
      "",
      `口令: ${initialPassphrase}`,
      "",
      "用途:",
      "1. 在 Gemini 首次关联此 MCP 服务器并弹出 OAuth 授权页时输入此口令。",
      "2. 仅存储在你的本机（config.json 中仅保存 scrypt 哈希）。",
      "3. 建议在 http://127.0.0.1:41829/local-admin 修改为你自己的口令后删除本文件。",
      ""
    ].join("\r\n");
    await writeFile(INITIAL_PASSPHRASE_PATH, note, "utf8");
    console.log(`[INIT] Created default config at ${CONFIG_PATH}`);
    console.log(`[INIT] Initial master passphrase saved to ${INITIAL_PASSPHRASE_PATH}`);
    return config;
  }
}

export async function saveConfig(config) {
  await atomicWriteJson(CONFIG_PATH, config);
}
