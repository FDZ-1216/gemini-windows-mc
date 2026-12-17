import { appendFile, lstat, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LOGS_DIR } from "./config.mjs";

export const AUDIT_LOG_PATH = path.join(LOGS_DIR, "audit.jsonl");

function normalizeWinPath(p) {
  const resolved = path.win32.resolve(p);
  // Keep trailing slash only for drive roots like D:\
  if (/^[A-Za-z]:\\$/.test(resolved)) return resolved.toLowerCase();
  return resolved.replace(/\\+$/, "").toLowerCase();
}

function isWithinRoot(targetLower, rootLower) {
  if (targetLower === rootLower) return true;
  if (rootLower.endsWith("\\")) {
    return targetLower.startsWith(rootLower);
  }
  return targetLower.startsWith(rootLower + "\\");
}

async function resolveWithRealpath(absPath) {
  // Walk up until we find an existing ancestor so we can canonicalize symlinks/junctions
  const missingParts = [];
  let current = path.win32.resolve(absPath);
  while (true) {
    try {
      await lstat(current);
      const real = await realpath(current);
      if (missingParts.length === 0) return real;
      return path.win32.join(real, ...missingParts.reverse());
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      const parent = path.win32.dirname(current);
      if (parent === current) {
        return absPath;
      }
      missingParts.push(path.win32.basename(current));
      current = parent;
    }
  }
}

export async function validatePath(inputPath, config, { allowEmptyDefault = false } = {}) {
  let raw = typeof inputPath === "string" ? inputPath.trim() : "";
  if (!raw) {
    if (allowEmptyDefault && config.allowedRoots?.length > 0) {
      raw = config.allowedRoots[0];
    } else {
      throw new Error("Path must be a non-empty string.");
    }
  }
  if (raw.includes("\0")) {
    throw new Error("Path contains invalid null byte.");
  }
  if (/^\\\\/.test(raw)) {
    throw new Error("UNC and device paths are not permitted.");
  }

  const baseDir = config.allowedRoots?.[0] || path.join(os.homedir(), "Desktop");
  const resolved = path.win32.isAbsolute(raw) ? path.win32.resolve(raw) : path.win32.resolve(baseDir, raw);
  const canonical = await resolveWithRealpath(resolved);
  const canonicalLower = normalizeWinPath(canonical);

  // Check allowedRoots
  const allowedRoots = (config.allowedRoots || []).map(normalizeWinPath);
  const allowed = allowedRoots.some(root => isWithinRoot(canonicalLower, root));
  if (!allowed) {
    throw new Error(`Access denied: "${canonical}" is outside allowed directories (${(config.allowedRoots || []).join(", ")}).`);
  }

  // Check blockedPaths
  const blockedPaths = (config.blockedPaths || []).map(normalizeWinPath);
  for (const blocked of blockedPaths) {
    if (isWithinRoot(canonicalLower, blocked)) {
      throw new Error(`Access denied: "${canonical}" is in a protected path.`);
    }
  }

  // Check blockedPathSegments
  const segments = canonicalLower.split("\\").filter(Boolean);
  const blockedSegments = new Set((config.blockedPathSegments || []).map(s => s.toLowerCase()));
  for (const seg of segments) {
    if (blockedSegments.has(seg)) {
      throw new Error(`Access denied: path contains protected directory segment "${seg}".`);
    }
  }

  return canonical;
}

export function validatePowerShellCommand(command, config) {
  if (typeof command !== "string" || !command.trim()) {
    throw new Error("Command must be a non-empty string.");
  }
  if (command.length > 16000) {
    throw new Error("Command exceeds maximum length (16000 chars).");
  }
  for (const patternStr of (config.blockedCommandPatterns || [])) {
    try {
      const re = new RegExp(patternStr, "i");
      if (re.test(command)) {
        throw new Error(`Command blocked by security guardrail pattern: ${patternStr}`);
      }
    } catch (err) {
      if (err.message.startsWith("Command blocked")) throw err;
    }
  }
}

export async function appendAuditLog(entry) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    ...entry
  }) + "\n";
  await appendFile(AUDIT_LOG_PATH, line, "utf8").catch(() => {});
}
