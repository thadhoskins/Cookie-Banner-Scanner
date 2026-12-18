// One-off data migrations for stored JSON, run at start-up (server, CLI, ingest).
// v1: the Texas jurisdiction and pass became the US baseline: US-TX → US, pass "texas" → "us".
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LEGACY_JURISDICTION_IDS, LEGACY_PASS_IDS, SETTINGS } from "./config";

const readJson = (f: string): any => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
function writeJson(f: string, data: unknown) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, f);
}
const jsonFiles = (d: string) => (fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith(".json")).map((f) => path.join(d, f)) : []);

/** Rename legacy ids on a stored object. Returns true when something changed. */
function renameIds(o: any): boolean {
  if (!o || typeof o !== "object") return false;
  let changed = false;
  if (typeof o.jurisdiction === "string" && LEGACY_JURISDICTION_IDS[o.jurisdiction]) { o.jurisdiction = LEGACY_JURISDICTION_IDS[o.jurisdiction]; changed = true; }
  if (typeof o.passId === "string" && LEGACY_PASS_IDS[o.passId]) { o.passId = LEGACY_PASS_IDS[o.passId]; changed = true; }
  return changed;
}

export interface MigrationSummary { scans: number; latest: number; runs: number; health: number }

export function migrateData(dataDir = SETTINGS.dataDir): MigrationSummary {
  const out: MigrationSummary = { scans: 0, latest: 0, runs: 0, health: 0 };
  const marker = path.join(dataDir, ".migrated-us-baseline");
  if (fs.existsSync(marker) || !fs.existsSync(dataDir)) return out;

  // latest/<old>/<site>.json → latest/<new>/<site>.json. A newer copy already under the new id wins.
  for (const [oldId, newId] of Object.entries(LEGACY_JURISDICTION_IDS)) {
    const from = path.join(dataDir, "latest", oldId);
    for (const f of jsonFiles(from)) {
      const scan = readJson(f);
      const to = path.join(dataDir, "latest", newId, path.basename(f));
      const existing = readJson(to);
      if (scan && (!existing || String(existing.finishedAt) < String(scan.finishedAt))) { renameIds(scan); writeJson(to, scan); out.latest++; }
      fs.rmSync(f);
    }
    if (fs.existsSync(from)) fs.rmSync(from, { recursive: true, force: true });
  }
  const scans = path.join(dataDir, "scans");
  if (fs.existsSync(scans)) for (const run of fs.readdirSync(scans)) {
    for (const f of jsonFiles(path.join(scans, run))) { const s = readJson(f); if (renameIds(s)) { writeJson(f, s); out.scans++; } }
  }
  for (const f of jsonFiles(path.join(dataDir, "runs"))) { const r = readJson(f); if (renameIds(r)) { writeJson(f, r); out.runs++; } }
  const hf = path.join(dataDir, "sites", "health.json");
  const health = readJson(hf);
  if (health && typeof health === "object") {
    let n = 0;
    for (const h of Object.values<any>(health)) for (const ev of h?.events ?? []) if (renameIds(ev)) n++;
    if (n) { writeJson(hf, health); out.health = n; }
  }
  fs.writeFileSync(marker, new Date().toISOString() + "\n");
  return out;
}
