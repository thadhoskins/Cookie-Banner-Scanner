import fs from "node:fs";
import path from "node:path";
import { SETTINGS } from "./config";
import type { RunInfo, SiteScan } from "./types";

// M0 storage: JSON files under DATA_DIR. (Postgres comes in a later milestone.)
const dir = (...p: string[]) => path.join(SETTINGS.dataDir, ...p);

function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

export function newRunId(passId: string): string {
  const t = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${t}-${passId}`;
}

export function saveRun(run: RunInfo) { writeJson(dir("runs", `${run.id}.json`), run); }
export function loadRun(id: string): RunInfo | null {
  if (!/^[\w-]+$/.test(id)) return null;
  return readJson<RunInfo>(dir("runs", `${id}.json`));
}
export function listRuns(): RunInfo[] {
  const d = dir("runs");
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter((f) => f.endsWith(".json")).map((f) => readJson<RunInfo>(path.join(d, f))).filter((x): x is RunInfo => !!x)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export function saveScan(scan: SiteScan) {
  writeJson(dir("scans", scan.runId, `${scan.siteId}.json`), scan);
  writeJson(dir("latest", scan.jurisdiction, `${scan.siteId}.json`), scan);
}

export function loadScan(runId: string, siteId: string): SiteScan | null {
  if (!/^[\w-]+$/.test(runId) || !/^[\w-]+$/.test(siteId)) return null;
  return readJson<SiteScan>(dir("scans", runId, `${siteId}.json`));
}

/** Latest scan for each site × jurisdiction. */
export function loadLatest(): SiteScan[] {
  const root = dir("latest");
  if (!fs.existsSync(root)) return [];
  const out: SiteScan[] = [];
  for (const j of fs.readdirSync(root)) {
    const d = path.join(root, j);
    if (!fs.statSync(d).isDirectory()) continue;
    for (const f of fs.readdirSync(d)) if (f.endsWith(".json")) { const s = readJson<SiteScan>(path.join(d, f)); if (s) out.push(s); }
  }
  return out;
}

/** Scans for a site across all runs (newest first), for history. */
export function siteHistory(siteId: string): { runId: string; jurisdiction: string; status: string; statusConfirmed?: string; findings: number; finishedAt: string }[] {
  const root = dir("scans");
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const runId of fs.readdirSync(root)) {
    const s = readJson<SiteScan>(path.join(root, runId, `${siteId}.json`));
    if (s) out.push({ runId, jurisdiction: s.jurisdiction, status: s.status, statusConfirmed: s.statusConfirmed, findings: s.findings.length, finishedAt: s.finishedAt });
  }
  return out.sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
}

export const evidencePath = () => dir("evidence");

/** Every stored scan file: per-run copies and the latest copies. */
export function allScanFiles(): string[] {
  const out: string[] = [];
  for (const top of ["scans", "latest"]) {
    const root = dir(top);
    if (!fs.existsSync(root)) continue;
    for (const sub of fs.readdirSync(root)) {
      const d = path.join(root, sub);
      if (!fs.statSync(d).isDirectory()) continue;
      for (const f of fs.readdirSync(d)) if (f.endsWith(".json")) out.push(path.join(d, f));
    }
  }
  return out;
}

export function readScanFile(file: string): SiteScan | null { return readJson<SiteScan>(file); }
export function writeScanFile(file: string, scan: SiteScan) { writeJson(file, scan); }
