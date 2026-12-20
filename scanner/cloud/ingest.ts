// Hub: apply scanner reports. job.update → run progress; job.result → stored scan, site health,
// crawl list, run counters; scanner.status → scanner state (and pause on a location mismatch);
// scanner.register and scanner.deregister → the scanner registry (registry.ts).
// Each report is applied once: a second result for the same job is ignored.
import fs from "node:fs";
import path from "node:path";
import { SETTINGS } from "../config";
import { writeCrawlCache } from "../crawl";
import { recordScan, transition } from "../health";
import { afterScan } from "../newsites";
import { withLock } from "../lock";
import { loadRun, saveRun, saveScan } from "../store";
import type { RunInfo, SiteScan } from "../types";
import { pauseRun, type HubDeps } from "./dispatcher";
import { applyDeregistration, applyRegistration } from "./registry";
import { parseReport, sha256, type JobResult, type JobUpdate, type Report, type ScannerStatus } from "./protocol";

export interface IngestOutcome { applied: boolean; note: string }

const stamp = () => new Date().toISOString().slice(11, 19);
const logTo = (run: RunInfo, line: string) => { run.log.push(`${stamp()} ${line}`); if (run.log.length > 2000) run.log.splice(0, run.log.length - 2000); };
const finished = (run: RunInfo, siteId: string) => run.completed.includes(siteId) || run.failed.includes(siteId) || !!run.skipped?.some((x) => x.siteId === siteId);

/**
 * Who may report for which scanner. Ingest checks each message's SQS SenderId against this:
 * a report naming scanner "eu" must come from the eu scanner's roles. Omit to skip the check.
 */
export type SenderCheck = (scannerId: string, senderId: string | undefined) => boolean | Promise<boolean>;

export async function applyReportText(deps: HubDeps, text: string, senderId?: string, check?: SenderCheck): Promise<IngestOutcome> {
  const r = parseReport(text);
  if (check && !(await check(r.scanner, senderId))) return { applied: false, note: `Rejected: ${r.type} for scanner ${r.scanner} from an unexpected sender (${senderId ?? "unknown"})` };
  return applyReport(deps, r);
}

export async function applyReport(deps: HubDeps, r: Report): Promise<IngestOutcome> {
  if (r.type === "job.update") return applyUpdate(r);
  if (r.type === "job.result") return applyResult(deps, r);
  if (r.type === "scanner.register") return applyRegistration(r);
  if (r.type === "scanner.deregister") return applyDeregistration(r);
  return applyStatus(deps, r);
}

async function applyUpdate(u: JobUpdate): Promise<IngestOutcome> {
  return withLock(`run-${u.runId}`, () => {
    const run = loadRun(u.runId);
    if (!run) return { applied: false, note: `Unknown run ${u.runId}` };
    // Updates can arrive late or out of order: drop those for finished jobs or runs.
    if (finished(run, u.siteId) || run.state === "done" || run.state === "cancelled") return { applied: false, note: "Job already finished" };
    const step = `${u.step}${u.attempt > 1 ? ` (try ${u.attempt})` : ""}`;
    const ix = run.progress.findIndex((x) => x.siteId === u.siteId);
    if (ix >= 0) run.progress[ix].step = step; else run.progress.push({ siteId: u.siteId, step });
    saveRun(run);
    return { applied: true, note: step };
  });
}

async function applyResult(deps: HubDeps, r: JobResult): Promise<IngestOutcome> {
  // Fetch and check the scan file before taking the lock (S3 reads can take a moment).
  let scan: SiteScan | null = null;
  if (r.outcome === "scanned" || r.outcome === "skipped") {
    const body = await deps.blobs.get(r.scan!.key);
    if (!body) throw new Error(`Scan file ${r.scan!.key} not found`); // retried by the queue
    if (sha256(body) !== r.scan!.sha256) throw new Error(`Scan file ${r.scan!.key} does not match its checksum`);
    scan = JSON.parse(body.toString("utf8")) as SiteScan;
    if (scan.runId !== r.runId || scan.siteId !== r.siteId) throw new Error(`Scan file ${r.scan!.key} is for ${scan.runId}/${scan.siteId}, not ${r.runId}/${r.siteId}`);
  }
  return withLock(`run-${r.runId}`, async () => {
    const run = loadRun(r.runId);
    if (!run) return { applied: false, note: `Unknown run ${r.runId}` };
    if (run.cloud && run.cloud.scannerId !== r.scanner) return { applied: false, note: `Run ${r.runId} belongs to scanner ${run.cloud.scannerId}, not ${r.scanner}` };
    if (!run.siteIds.includes(r.siteId)) return { applied: false, note: `Site ${r.siteId} is not in run ${r.runId}` };
    if (finished(run, r.siteId)) return { applied: false, note: "Duplicate result ignored" };
    run.progress = run.progress.filter((x) => x.siteId !== r.siteId);
    const url = scan?.siteUrl ?? r.siteId;
    let note: string;
    if (scan) {
      saveScan(scan);
      const t = await withLock("health", () => { const { before, after } = recordScan(scan!); return transition(before, after); });
      await withLock("sites", async () => afterScan(scan!));
      if (r.crawl?.pages.length) writeCrawlCache(r.siteId, r.crawl);
      run.completed.push(r.siteId);
      if (!run.egress && scan.egress) run.egress = scan.egress;
      note = r.outcome === "skipped" ? `${url} → skipped by the quick check: ${scan.quickCheck?.detail ?? scan.live.reason}`
        : `${url} → ${scan.status} (${scan.findings.filter((f) => f.severity !== "info").length} finding(s), CMP ${scan.cmpVendor})`;
      if (t) note += `; ${t}`;
    } else if (r.outcome === "failed") {
      run.failed.push(r.siteId);
      note = `${url} failed: ${r.error?.message ?? "unknown error"}`;
    } else {
      (run.skipped ??= []).push({ siteId: r.siteId, outcome: r.outcome, detail: r.error?.message });
      note = `${url}: ${r.outcome}${r.error ? ` (${r.error.message})` : ""}`;
    }
    logTo(run, `[${r.scanner}] ${note}`);
    const accounted = run.completed.length + run.failed.length + (run.skipped?.length ?? 0);
    if (accounted >= run.siteIds.length && run.state !== "cancelled") {
      run.state = "done";
      run.finishedAt = new Date().toISOString();
      logTo(run, `Done: ${run.completed.length} scanned, ${run.failed.length} failed${run.skipped?.length ? `, ${run.skipped.length} not scanned` : ""}.`);
    }
    saveRun(run);
    return { applied: true, note };
  });
}

// ---------------------------------------------------------------- scanner status

export interface ScannerRecord { id: string; passId: string; state: string; at: string; detail?: string; egress?: ScannerStatus["egress"]; image: ScannerStatus["image"]; task?: string; jobsDone: number; slots: number }
const scannerFile = (id: string) => path.join(SETTINGS.dataDir, "scanners", `${id}.json`);

export function loadScannerRecords(): Record<string, ScannerRecord> {
  const d = path.join(SETTINGS.dataDir, "scanners");
  if (!fs.existsSync(d)) return {};
  const out: Record<string, ScannerRecord> = {};
  for (const f of fs.readdirSync(d)) if (f.endsWith(".json")) { try { const x = JSON.parse(fs.readFileSync(path.join(d, f), "utf8")); out[x.id] = x; } catch { /* skip */ } }
  return out;
}

async function applyStatus(deps: HubDeps, s: ScannerStatus): Promise<IngestOutcome> {
  const rec: ScannerRecord = { id: s.scanner, passId: s.passId, state: s.state, at: s.at, detail: s.detail, egress: s.egress, image: s.image, task: s.task, jobsDone: s.jobsDone, slots: s.slots };
  await withLock(`scanner-${s.scanner}`, () => {
    const prev = loadScannerRecords()[s.scanner];
    if (prev && prev.at > s.at) return; // an older status arriving late
    rec.egress ??= prev?.egress; // keep the last location check until a new one
    fs.mkdirSync(path.dirname(scannerFile(s.scanner)), { recursive: true });
    fs.writeFileSync(scannerFile(s.scanner), JSON.stringify(rec, null, 2));
  });
  if (s.state === "egress-mismatch") {
    // Never record traffic from the wrong place: pause this scanner's running runs until someone looks.
    const runsDir = path.join(SETTINGS.dataDir, "runs");
    const ids = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)) : [];
    let n = 0;
    for (const id of ids) {
      const run = loadRun(id);
      if (run?.cloud?.scannerId === s.scanner && run.state === "running") { await pauseRun(deps, id, `Scanner ${s.scanner} location check failed: ${s.egress?.reason ?? s.detail ?? "location does not match"}`); n++; }
    }
    return { applied: true, note: `Scanner ${s.scanner} location mismatch; paused ${n} run(s)` };
  }
  return { applied: true, note: `Scanner ${s.scanner}: ${s.state}` };
}
