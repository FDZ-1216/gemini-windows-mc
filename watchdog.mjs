import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, "server.mjs");
const LOGS_DIR = path.join(__dirname, "logs");
const OUT_LOG = path.join(LOGS_DIR, "server-stdout.log");
const ERR_LOG = path.join(LOGS_DIR, "server-stderr.log");

let child = null;
let stopping = false;

async function rotateIfLarge(filePath, maxBytes = 5 * 1024 * 1024) {
  try {
    const st = await stat(filePath);
    if (st.size > maxBytes) {
      await rename(filePath, filePath + ".prev").catch(() => {});
    }
  } catch {}
}

async function launch() {
  if (stopping) return;
  await mkdir(LOGS_DIR, { recursive: true });
  await rotateIfLarge(OUT_LOG);
  await rotateIfLarge(ERR_LOG);

  const outStream = createWriteStream(OUT_LOG, { flags: "a" });
  const errStream = createWriteStream(ERR_LOG, { flags: "a" });
  outStream.write(`\n[${new Date().toISOString()}] [WATCHDOG] Starting server.mjs...\n`);

  child = spawn(process.execPath, [SERVER_PATH], {
    cwd: __dirname,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });

  child.stdout.pipe(outStream);
  child.stderr.pipe(errStream);

  child.on("exit", (code, signal) => {
    outStream.write(`[${new Date().toISOString()}] [WATCHDOG] server.mjs exited (code=${code}, signal=${signal})\n`);
    outStream.end();
    errStream.end();
    child = null;
    if (!stopping) {
      setTimeout(() => launch(), 1500);
    }
  });
}

function shutdown() {
  stopping = true;
  if (child) {
    try { child.kill("SIGTERM"); } catch {}
  }
  setTimeout(() => process.exit(0), 500);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

launch();
