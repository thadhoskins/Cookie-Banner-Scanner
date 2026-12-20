// Hub: turn a scan request into runs (one per location) and one job per site, send the jobs to
// each location's scanner and start scanner tasks. Cancel, pause and resume runs.
import { RULE_SET_VERSION, SETTINGS, pass as passDef } from "../config";
import { readCrawlCache } from "../crawl";
import { deadSiteIds, loadHealth } from "../health";
import { awaitingCheck } from "../newsites";
import { withLock } from "../lock";
import { loadSites } from "../sites";
import { loadRun, newRunId, saveRun } from "../store";
import type { RunInfo, Site } from "../types";
import { PROTOCOL_VERSION, controlKey, dedupId, groupId, jobIdFor, jobSite, type RunControl, type ScanJob } from "./protocol";
import type { Blobs, OutQueue } from "./transport";

export interface ScannerConfig {
  id: string;
  /** The location this scanner scans as (a pass id: us, california, eu). */
  passId: string;
  region: string;
  label?: string;
  /** Most tasks one dispatch starts (each task runs SCANNER_SLOTS browsers). */
  maxTasks: number;
  /** About how many jobs one task gets through before the queue is empty. */
  jobsPerTask: number;
}

export interface TaskStarter {
  /** Start up to `count` scanner tasks. Returns how many started. */
  start(count: number, reason: string): Promise<number>;
  /** Tasks running or starting now. */
  running(): Promise<number>;
}

export interface ScannerChannels { jobs: OutQueue; now: OutQueue; tasks: TaskStarter }

export interface HubDeps {
  scanners: ScannerConfig[];
  channels(scannerId: string): ScannerChannels;
  blobs: Blobs;
  bucket: string;
  /** Jobs expire this long after they are sent (default 3 days; the queues keep messages 4). */
  jobTtlHours?: number;
  log?: (line: string) => void;
}

export interface CloudRunRequest {
  passIds: string[];
  sites: Site[];
  origin: "schedule" | "manual" | "recheck";
  /** Chosen sites (one site, a subset): sent on the priority queue and scanned even if dead. */
  adhoc?: boolean;
  maxPages?: number;
  freshCrawl?: boolean;
  quickCheck?: boolean;
}

const stamp = () => new Date().toISOString().slice(11, 19);
const logTo = (run: RunInfo, line: string) => { run.log.push(`${stamp()} ${line}`); if (run.log.length > 2000) run.log.splice(0, run.log.length - 2000); };

export function scannerFor(deps: HubDeps, passId: string): ScannerConfig {
  const s = deps.scanners.find((x) => x.passId === passId);
  if (!s) throw Object.assign(new Error(`No scanner is set up for the ${passId} location. Set up scanners: ${deps.scanners.map((x) => `${x.id} (${x.passId})`).join(", ") || "none"}`), { status: 400 });
  return s;
}

async function writeControl(deps: HubDeps, runId: string, state: RunControl["state"], reason?: string) {
  const c: RunControl = { runId, state, updatedAt: new Date().toISOString(), reason };
  await deps.blobs.put(controlKey(runId), JSON.stringify(c), "application/json");
}

export function buildJob(deps: HubDeps, run: RunInfo, scanner: ScannerConfig, site: Site, opts: { maxPages?: number; freshCrawl?: boolean; quickCheck?: boolean }): ScanJob {
  const now = new Date();
  const crawl = readCrawlCache(site.id);
  return {
    v: PROTOCOL_VERSION, type: "scan.job", jobId: jobIdFor(run.id, site.id), runId: run.id, scanner: scanner.id, passId: run.passId, jurisdiction: run.jurisdiction,
    issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + (deps.jobTtlHours ?? 72) * 3_600_000).toISOString(),
    ruleSetVersion: RULE_SET_VERSION, site: jobSite(site),
    crawl: crawl ? { createdAt: crawl.createdAt, maxPages: crawl.maxPages, pages: crawl.pages } : undefined,
    options: { quickCheck: opts.quickCheck ?? SETTINGS.reachabilityCheck, freshCrawl: !!opts.freshCrawl, maxPages: opts.maxPages, darkPatterns: SETTINGS.darkPatterns, linkChecks: SETTINGS.linkChecks },
    output: { bucket: deps.bucket, resultsPrefix: "results/", evidencePrefix: "evidence/" },
  };
}

/** Tasks to start so the queued jobs are worked through: about one per jobsPerTask, up to the cap, less those already running. */
export async function startTasks(deps: HubDeps, scanner: ScannerConfig, jobs: number, reason: string): Promise<number> {
  const ch = deps.channels(scanner.id);
  const want = Math.min(scanner.maxTasks, Math.max(1, Math.ceil(jobs / Math.max(1, scanner.jobsPerTask))));
  const running = await ch.tasks.running().catch(() => 0);
  const n = Math.max(0, want - running);
  return n ? ch.tasks.start(n, reason) : 0;
}

/** Create one run per location, send every job and start scanners. Returns the runs. */
export async function startCloudRuns(deps: HubDeps, req: CloudRunRequest): Promise<RunInfo[]> {
  if (!req.passIds.length) throw Object.assign(new Error("Choose at least one location"), { status: 400 });
  const scanners = req.passIds.map((p) => ({ p: passDef(p), scanner: scannerFor(deps, passDef(p).id) }));
  const dead = req.adhoc ? new Set<string>() : deadSiteIds();
  // New sites (added from OneTrust) wait until a reachability check finds them online.
  const waiting = req.adhoc ? new Set<string>() : awaitingCheck(req.sites, loadHealth());
  const owned = req.sites.filter((s) => s.trimbleOwned && !dead.has(s.id) && !waiting.has(s.id));
  const batchId = newRunId("batch");
  const runs: RunInfo[] = [];
  for (const { p, scanner } of scanners) {
    const run: RunInfo = {
      id: newRunId(p.id), passId: p.id, jurisdiction: p.jurisdiction, startedAt: new Date().toISOString(), state: "running",
      siteIds: owned.map((s) => s.id), completed: [], failed: [], skipped: [], progress: [], log: [],
      cloud: { scannerId: scanner.id, batchId, origin: req.origin, adhoc: !!req.adhoc, jobs: owned.length, tasksStarted: 0,
        options: { maxPages: req.maxPages, freshCrawl: !!req.freshCrawl, quickCheck: req.quickCheck ?? SETTINGS.reachabilityCheck } },
    };
    // Run ids must be unique per location even when two batches start in the same second.
    while (loadRun(run.id)) run.id = `${run.id.replace(/-[^-]+$/, "")}x-${p.id}`;
    const notOwned = req.sites.length - req.sites.filter((s) => s.trimbleOwned).length;
    if (notOwned) logTo(run, `Skipped ${notOwned} site(s) not marked Trimble-owned`);
    const deadSkipped = req.sites.filter((s) => s.trimbleOwned && dead.has(s.id)).length;
    if (deadSkipped) logTo(run, `Skipped ${deadSkipped} site(s) marked dead`);
    const newSkipped = req.sites.filter((s) => s.trimbleOwned && !dead.has(s.id) && waiting.has(s.id)).length;
    if (newSkipped) logTo(run, `Skipped ${newSkipped} new site(s) not found online yet`);
    logTo(run, `${p.label} → scanner ${scanner.id} (${scanner.region}). ${owned.length} job(s), ${req.adhoc ? "priority queue" : "sweep queue"}.`);
    if (!owned.length) { run.state = "done"; run.finishedAt = new Date().toISOString(); logTo(run, "Nothing to scan."); saveRun(run); runs.push(run); continue; }
    saveRun(run);
    await writeControl(deps, run.id, "running");
    const ch = deps.channels(scanner.id);
    const q = req.adhoc ? ch.now : ch.jobs;
    const jobs = owned.map((s) => buildJob(deps, run, scanner, s, req));
    for (let i = 0; i < jobs.length; i += 10) {
      await q.send(jobs.slice(i, i + 10).map((j) => ({ body: JSON.stringify(j), groupId: groupId(j.site.host), dedupId: dedupId(j.jobId) })));
    }
    let tasksStarted = 0, note: string;
    try {
      tasksStarted = await startTasks(deps, scanner, jobs.length, `run ${run.id}`);
      note = tasksStarted ? `Started ${tasksStarted} scanner task(s).` : "Scanner tasks already running; they take these jobs next.";
    } catch (e: any) {
      note = `Could not start scanner tasks: ${String(e?.message || e)}. The jobs wait on the queue; resume the run to try again.`;
    }
    // Ingest may already be writing results to this run: update it under the lock.
    await withLock(`run-${run.id}`, () => { const cur = loadRun(run.id) ?? run; cur.cloud!.tasksStarted = tasksStarted; logTo(cur, note); saveRun(cur); });
    deps.log?.(`Run ${run.id}: ${jobs.length} job(s) to ${scanner.id}`);
    runs.push(loadRun(run.id) ?? run);
  }
  return runs;
}

export async function cancelRun(deps: HubDeps, runId: string): Promise<RunInfo> {
  return withLock(`run-${runId}`, async () => {
    const run = loadRun(runId);
    if (!run?.cloud) throw Object.assign(new Error("Not a cloud run"), { status: 404 });
    if (run.state === "done" || run.state === "cancelled") return run;
    await writeControl(deps, runId, "cancelled", "Cancelled from the dashboard");
    run.state = "cancelled";
    run.finishedAt = new Date().toISOString();
    logTo(run, "Cancelled. Queued jobs are dropped as scanners reach them.");
    saveRun(run);
    return run;
  });
}

export async function pauseRun(deps: HubDeps, runId: string, reason: string): Promise<RunInfo | null> {
  return withLock(`run-${runId}`, async () => {
    const run = loadRun(runId);
    if (!run?.cloud || run.state !== "running") return run;
    await writeControl(deps, runId, "paused", reason);
    run.state = "paused";
    run.pauseReason = reason;
    logTo(run, `Paused: ${reason}`);
    saveRun(run);
    return run;
  });
}

/** Resume a paused run: send its unfinished jobs again (scanners dropped them while it was paused) and start tasks. */
export async function resumeRun(deps: HubDeps, runId: string): Promise<RunInfo> {
  const run = await withLock(`run-${runId}`, async () => {
    const r = loadRun(runId);
    if (!r?.cloud) throw Object.assign(new Error("Not a cloud run"), { status: 404 });
    if (r.state !== "paused" && r.state !== "running") throw Object.assign(new Error(`Run is ${r.state}`), { status: 409 });
    await writeControl(deps, runId, "running");
    r.state = "running";
    r.pauseReason = undefined;
    r.cloud.resumes = (r.cloud.resumes ?? 0) + 1;
    logTo(r, "Resumed.");
    saveRun(r);
    return r;
  });
  const scanner = scannerFor(deps, run.passId);
  const done = new Set([...run.completed, ...run.failed, ...(run.skipped ?? []).map((x) => x.siteId)]);
  const byId = new Map(loadSites().map((s) => [s.id, s]));
  const left = run.siteIds.filter((id) => !done.has(id));
  const gone = left.filter((id) => !byId.has(id));
  const jobs = left.filter((id) => byId.has(id)).map((id) => buildJob(deps, run, scanner, byId.get(id)!, run.cloud!.options));
  const ch = deps.channels(scanner.id);
  const q = run.cloud!.adhoc ? ch.now : ch.jobs;
  // A new deduplication id per resume: SQS FIFO would drop a copy sent within 5 minutes of the first.
  for (let i = 0; i < jobs.length; i += 10) {
    await q.send(jobs.slice(i, i + 10).map((j) => ({ body: JSON.stringify(j), groupId: groupId(j.site.host), dedupId: dedupId(`${j.jobId}:resume-${run.cloud!.resumes}`) })));
  }
  const n = jobs.length ? await startTasks(deps, scanner, jobs.length, `resume ${run.id}`).catch(() => 0) : 0;
  return withLock(`run-${runId}`, () => {
    const r = loadRun(runId)!;
    for (const id of gone) (r.skipped ??= []).push({ siteId: id, outcome: "removed", detail: "No longer in the site list" });
    logTo(r, `Sent ${jobs.length} unfinished job(s) again${n ? `; started ${n} scanner task(s)` : ""}.${gone.length ? ` ${gone.length} site(s) left the list and were dropped.` : ""}`);
    if (r.completed.length + r.failed.length + (r.skipped?.length ?? 0) >= r.siteIds.length) { r.state = "done"; r.finishedAt = new Date().toISOString(); }
    saveRun(r);
    return r;
  });
}
