// A lock shared by every process that uses DATA_DIR (the local server and CLI, or the cloud
// hub's API and ingest functions on one EFS volume). mkdir is atomic on local disks and on NFS.
import fs from "node:fs";
import path from "node:path";
import { SETTINGS } from "./config";

const STALE_MS = 60_000;

export async function withLock<T>(name: string, fn: () => T | Promise<T>, opts: { timeoutMs?: number } = {}): Promise<T> {
  const dir = path.join(SETTINGS.dataDir, "locks", `${name.replace(/[^\w.-]/g, "_")}.lock`);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  for (let wait = 20; ; wait = Math.min(wait * 2, 500)) {
    try { fs.mkdirSync(dir); break; } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      // A holder that died (a function timed out) leaves the directory behind.
      try { if (Date.now() - fs.statSync(dir).mtimeMs > STALE_MS) { fs.rmSync(dir, { recursive: true, force: true }); continue; } } catch { continue; }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for lock ${name}`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  try { return await fn(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
