// Cloud-mode behaviour of the hub API (SCANNER_MODE=cloud): scans go to the distributed
// scanners, the reachability check runs as a background Lambda invocation, rechecks become
// one-site scans from the home scanner, and scheduled sweeps arrive as Lambda events.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PASSES, SETTINGS, pass as passDef } from "../config";
import { deadSiteIds, isOffline, loadHealth } from "../health";
import { withLock } from "../lock";
import { checkReachability, recordCheck, selectSites, selectionCounts, type CheckSelection, type ReachCheck } from "../reachcheck";
import { untagDead } from "../newsites";
import { loadSites } from "../sites";
import { loadLatest } from "../store";
import type { RunInfo, Site } from "../types";
import { startCloudRuns, type HubDeps } from "./dispatcher";
import { loadScannerRecords } from "./ingest";
import { loadRegistry, type RegistrationState } from "./registry";

export const cloudMode = () => process.env.SCANNER_MODE === "cloud";

let deps: HubDeps | null = null;
/** Tests set in-memory dependencies; otherwise they come from the environment (aws.ts). */
export function setHubDeps(d: HubDeps | null) { deps = d; }
export async function hubDeps(): Promise<HubDeps> {
  if (deps) return deps;
  const { hubDepsFromEnv } = await import("./aws");
  return (deps = hubDepsFromEnv());
}

/** The location used for rechecks and the reachability check: the hub's own scanner. */
export const homePass = () => process.env.HOME_PASS || "us";

/**
 * Every scanner the hub knows: registered ones in any state but removed (registry.ts), plus any
 * the hub was given directly (tests), which count as approved. Removed ones are listed only
 * with `all`.
 */
export async function scannerList(opts: { all?: boolean } = {}) {
  const d = await hubDeps();
  const recs = loadScannerRecords();
  const reg = loadRegistry();
  const rows = [
    ...Object.values(reg).filter((r) => opts.all || r.state !== "removed"),
    ...d.scanners.filter((s) => !reg[s.id]).map((s) => ({ ...s, state: "approved" as const })),
  ];
  return rows.map((s: any) => {
    const p = PASSES.find((x) => x.id === s.passId);
    return {
      id: s.id, passId: s.passId, jurisdiction: p?.jurisdiction, label: s.label ?? p?.label.replace(/^\d+\.\s*/, "") ?? s.passId, region: s.region, maxTasks: s.maxTasks,
      state: s.state as RegistrationState, note: s.note, registeredAt: s.registeredAt, decidedBy: s.decidedBy, decidedAt: s.decidedAt, imageVersion: s.imageVersion,
      status: recs[s.id] ?? null,
    };
  }).sort((a, b) => rank(a.state) - rank(b.state) || passOrder(a.passId) - passOrder(b.passId) || a.id.localeCompare(b.id));
}
const STATE_ORDER = ["approved", "pending", "disabled", "removed"];
const rank = (s: string) => STATE_ORDER.indexOf(s);
function passOrder(id: string) {
  const i = PASSES.findIndex((p) => p.id === id);
  return i < 0 ? PASSES.length : i;
}

/** Sites in this location with no scan yet (dead and not-owned sites left out). */
export function unscanned(passId: string, sites = loadSites()): Site[] {
  const j = passDef(passId).jurisdiction;
  const done = new Set(loadLatest().filter((s) => s.jurisdiction === j).map((s) => s.siteId));
  const dead = deadSiteIds();
  return sites.filter((s) => s.trimbleOwned && !dead.has(s.id) && !done.has(s.id));
}

export interface ScanRequestBody { passIds?: string[]; passId?: string; siteIds?: string[]; scope?: "all" | "new"; maxPages?: number; freshCrawl?: boolean; reachabilityCheck?: boolean; quickCheck?: boolean }

/** POST /api/runs in cloud mode, and scheduled sweeps. One run per location. */
export async function startScans(body: ScanRequestBody, origin: "manual" | "schedule" = "manual"): Promise<RunInfo[]> {
  const d = await hubDeps();
  const passIds = [...new Set(body.passIds?.length ? body.passIds : body.passId ? [body.passId] : d.scanners.map((s) => s.passId))].map((p) => passDef(p).id);
  let sites = loadSites();
  if (!sites.length) throw Object.assign(new Error("No sites to scan. Import a site list first."), { status: 400 });
  const chosen = Array.isArray(body.siteIds) && body.siteIds.length > 0;
  const reach = body.reachabilityCheck ?? body.quickCheck; // quickCheck: the old name
  const opts = { maxPages: body.maxPages ? Number(body.maxPages) : undefined, freshCrawl: !!body.freshCrawl, quickCheck: typeof reach === "boolean" ? reach : undefined };
  if (chosen) {
    const want = new Set(body.siteIds);
    sites = sites.filter((s) => want.has(s.id));
    if (!sites.length) throw Object.assign(new Error("None of those sites are in the site list"), { status: 400 });
    return startCloudRuns(d, { passIds, sites, origin, adhoc: true, ...opts });
  }
  if (body.scope === "new") {
    const runs: RunInfo[] = [];
    for (const p of passIds) {
      const s = unscanned(p, sites);
      if (s.length) runs.push(...await startCloudRuns(d, { passIds: [p], sites: s, origin, ...opts }));
    }
    if (!runs.length) throw Object.assign(new Error("No new sites: every active site has been scanned in every chosen location."), { status: 400 });
    return runs;
  }
  return startCloudRuns(d, { passIds, sites, origin, ...opts });
}

/** Confirming that offline sites work again: a scan from the home scanner (browser), offline sites included. */
export async function recheckScan(sites: Site[]): Promise<RunInfo[]> {
  const d = await hubDeps();
  return startCloudRuns(d, { passIds: [homePass()], sites, origin: "recheck", adhoc: true, quickCheck: true });
}

// ---------------------------------------------------------------- reachability check

/** A check result as stored in the job: without the raw browser answer. */
export type CheckRow = Omit<ReachCheck, "browser">;

export interface CheckJob {
  id: string;
  label: string;
  state: "running" | "done" | "failed" | "cancelled";
  startedAt: string;
  finishedAt?: string;
  total: number;
  /** In-list site ids, and pasted addresses that are not in the list. */
  siteIds: string[];
  adhoc?: string[];
  rows: CheckRow[];
  error?: string;
  /** Scans from the home scanner that confirm offline sites the plain request found answering. */
  runIds?: string[];
  confirming?: number;
  /** Not found in the list and not a valid address. */
  unknown?: string[];
}
const checkFile = () => path.join(SETTINGS.dataDir, "checks", "current.json");
const cancelFile = () => path.join(SETTINGS.dataDir, "checks", "cancel");

export function loadCheck(): CheckJob | null { try { return JSON.parse(fs.readFileSync(checkFile(), "utf8")); } catch { return null; } }
function saveCheck(job: CheckJob) {
  fs.mkdirSync(path.dirname(checkFile()), { recursive: true });
  const tmp = `${checkFile()}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job));
  fs.renameSync(tmp, checkFile());
}
export function cancelCheck() { fs.mkdirSync(path.dirname(cancelFile()), { recursive: true }); fs.writeFileSync(cancelFile(), new Date().toISOString()); }
export function checkCounts() { return selectionCounts(loadSites(), loadHealth()); }

/** How the background part runs: by default an asynchronous invocation of the tasks Lambda (or this one). */
let runner: (id: string) => Promise<void> = async (id) => {
  const { LambdaClient, InvokeCommand } = await import("@aws-sdk/client-lambda");
  await new LambdaClient({}).send(new InvokeCommand({ FunctionName: process.env.TASKS_FUNCTION_NAME || process.env.AWS_LAMBDA_FUNCTION_NAME, InvocationType: "Event", Payload: Buffer.from(JSON.stringify({ task: "reachability", id })) }));
};
export function setCheckRunner(r: (id: string) => Promise<void>) { runner = r; }

/** Start a reachability check of the chosen sites (ids, a preset, a pasted list). */
export async function startCheck(sel: CheckSelection): Promise<CheckJob> {
  const cur = loadCheck();
  // A check that has not written for 15 minutes died with its invocation.
  if (cur?.state === "running" && Date.now() - fs.statSync(checkFile()).mtimeMs < 15 * 60_000) throw Object.assign(new Error("A check is already running"), { status: 409, job: cur });
  const { sites, label, unknown } = selectSites(sel, loadSites(), loadHealth());
  if (!sites.length) throw Object.assign(new Error(unknown.length ? `Not in the site list and not an address: ${unknown.join(", ")}` : "No sites match. Import a site list first, or choose other sites."), { status: 400 });
  const job: CheckJob = {
    id: new Date().toISOString(), label, state: "running", startedAt: new Date().toISOString(), total: sites.length,
    siteIds: sites.filter((s) => s.inList !== false).map((s) => s.id), adhoc: sites.filter((s) => s.inList === false).map((s) => s.url), rows: [], unknown,
  };
  fs.rmSync(cancelFile(), { force: true });
  saveCheck(job);
  await runner(job.id);
  return job;
}

/**
 * The background part: a plain request to each site, from the hub's network (no browser there).
 * No DNS and refused are certain, and recorded. For offline sites anything else is settled by a scan
 * from the home scanner, which loads them in a browser and brings them back if they work.
 */
export async function runCheck(id: string): Promise<CheckJob | null> {
  const job = loadCheck();
  if (!job || job.id !== id || job.state !== "running") return job;
  const all = loadSites();
  const byId = new Map(all.map((s) => [s.id, s]));
  const sites = [
    ...job.siteIds.map((i) => byId.get(i)).filter((s): s is Site => !!s),
    ...selectSites({ list: job.adhoc ?? [] }, all, {}).sites.filter((s) => s.inList === false),
  ];
  let lastSave = 0;
  const trim = ({ browser: _b, ...r }: ReachCheck): CheckRow => r;
  try {
    const results = await checkReachability(sites, {
      browser: false, record: false,
      cancelled: () => fs.existsSync(cancelFile()),
      onResult: (c) => {
        job.rows.push(trim(c));
        if (Date.now() - lastSave > 2000) { lastSave = Date.now(); saveCheck(job); }
      },
    });
    // Health is shared with ingest: apply every check result under its lock.
    const confirm: Site[] = [];
    await withLock("health", () => {
      const health = loadHealth();
      for (const c of results) {
        if (!c.inList) continue;
        const wasOffline = isOffline(health[c.siteId]);
        const r = recordCheck(c);
        const i = job.rows.findIndex((x) => x.siteId === c.siteId);
        // Only no DNS and refused are certain without a browser; for an offline site anything else
        // (an answer, a 404, a reset, a timeout) is settled by a browser scan from the home scanner.
        if (wasOffline && !c.confirmed && byId.get(c.siteId)) {
          confirm.push(byId.get(c.siteId)!);
          r.change = `${c.verdict === "down" ? "no page for a plain request" : "answers a plain request"}: confirming with a scan from the home scanner`;
        }
        if (i >= 0) job.rows[i] = trim(r);
      }
    });
    if (confirm.length && !fs.existsSync(cancelFile())) {
      job.confirming = confirm.length;
      job.runIds = (await recheckScan(confirm)).map((r) => r.id);
    }
    // New sites (from OneTrust) that just reached three failures are dead: they lose the tag.
    await withLock("sites", async () => { untagDead(loadHealth()); });
    job.state = fs.existsSync(cancelFile()) ? "cancelled" : "done";
  } catch (e: any) { job.state = "failed"; job.error = String(e?.message || e); }
  job.finishedAt = new Date().toISOString();
  saveCheck(job);
  return job;
}

