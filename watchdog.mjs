import { spawn } from "node:child_process";
import { openSync, closeSync, appendFileSync } from "node:fs";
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

  appendFileSync(OUT_LOG, `\n[${new Date().toISOString()}] [WATCHDOG] Starting server.mjs...\n`);
  // Inherited file handles keep working if the supervisor exits unexpectedly.
  const out = openSync(OUT_LOG, "a");
  const err = openSync(ERR_LOG, "a");

  child = spawn(process.execPath, [SERVER_PATH], {
    cwd: __dirname,
    windowsHide: true,
    stdio: ["ignore", out, err]
  });

  closeSync(out);
  closeSync(err);
  const started = Date.now();

  child.once("close", (code, signal) => {
    appendFileSync(OUT_LOG, `[${new Date().toISOString()}] [WATCHDOG] server.mjs exited (code=${code}, signal=${signal})\n`);
    child = null;
    if (!stopping) {
      setTimeout(() => launch(), Date.now()-started < 5000 ? 10000 : 1500);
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

// A replacement watchdog can take over a still-running server without interruption.
const adopted = Number(process.argv[2]);
function supervise() {
  if (stopping) return;
  if (Number.isSafeInteger(adopted) && adopted > 0) {
    try {
      process.kill(adopted, 0);
      setTimeout(supervise, 2000);
      return;
    } catch {}
  }
  launch();
}
supervise();
