// Scanner: pull jobs, scan, store the evidence and scan JSON in the hub bucket, report back.
// Stateless: everything a job needs is in the job; nothing is kept between tasks.
// docs/SCANNERS.md §3.5 describes the loop.
import fs from "node:fs";
import path from "node:path";
import { closeBrowser } from "../browser";
import { RULE_SET_VERSION, SETTINGS, jurisdiction, pass as passDef } from "../config";
import { readCrawlCache, writeCrawlCache } from "../crawl";
import { environmentSnapshot, locationFields, logSiteFailure, scanFields, stepTracker } from "../diagnostics";
import { createLogger, errorInfo, textSink, type Logger } from "../log";
import { checkEgress, locationCheck, verifyEgress } from "../egress";
import { checkReachability, unreachableScan } from "../reachcheck";
import { scanSite } from "../scan";
import type { EgressInfo, SiteScan } from "../types";
import {
  PROTOCOL_VERSION, SUPPORTED_VERSIONS, ProtocolError, controlKey, parseJob, resultKey, sha256, siteFromJob,
  type ImageInfo, type JobOutcome, type JobResult, type Report, type RunControl, type ScanJob, type ScannerState,
} from "./protocol";
import type { Blobs, InQueue, OutQueue, QueueMessage } from "./transport";

export interface WorkerConfig {
  scannerId: string;
  /** The location this scanner scans as. Jobs for another location are refused. */
  passId: string;
  /** Browsers at once (each slot runs one job). */
  slots: number;
  /** Exit when both queues have been empty this long. */
  idleExitSeconds: number;
  /** Long-poll wait on the sweep queue. */
  waitSeconds: number;
  /** Matches the queue's maxReceiveCount: on the last try a failure is reported, not retried. */
  maxReceives: number;
  /** Visibility timeout while a job runs; extended every extendEverySeconds. */
  visibilitySeconds: number;
  extendEverySeconds: number;
  /** A failed try becomes visible again after this long. */
  retryAfterSeconds: number;
  controlCacheSeconds: number;
  imageVersion: string;
  task?: string;
  skipEgressCheck?: boolean;
}

export interface ScanContext { egress?: EgressInfo; onStep: (step: string) => void; log?: Logger }
export type ScanFn = (job: ScanJob, ctx: ScanContext) => Promise<{ scan: SiteScan; outcome: "scanned" | "skipped" }>;

export interface WorkerDeps {
  now: InQueue;
  jobs: InQueue;
  reports: OutQueue;
  blobs: Blobs;
  checkEgress?: () => Promise<EgressInfo>;
  /** The public IP echo (tests). */
  publicIp?: () => Promise<string | undefined>;
  scan?: ScanFn;
  log?: (line: string) => void;
}

export interface WorkerResult { jobsDone: number; exit: "idle" | "egress-mismatch" | "interrupted" | "stopped"; outcomes: Record<string, number> }

export const defaultWorkerConfig = (env = process.env): WorkerConfig => ({
  scannerId: env.SCANNER_ID || "local",
  passId: env.SCANNER_PASS || "us",
  slots: Math.max(1, Number(env.SCANNER_SLOTS || SETTINGS.concurrency)),
  idleExitSeconds: Number(env.SCANNER_IDLE_EXIT_SECONDS || 60),
  waitSeconds: Math.min(20, Number(env.SCANNER_WAIT_SECONDS || 10)),
  maxReceives: Number(env.SCANNER_MAX_RECEIVES || 3),
  visibilitySeconds: Number(env.SCANNER_VISIBILITY_SECONDS || 900),
  extendEverySeconds: Number(env.SCANNER_EXTEND_EVERY_SECONDS || 120),
  retryAfterSeconds: Number(env.SCANNER_RETRY_AFTER_SECONDS || 60),
  controlCacheSeconds: Number(env.SCANNER_CONTROL_CACHE_SECONDS || 30),
  imageVersion: env.IMAGE_VERSION || "dev",
  task: env.ECS_TASK_ID,
  skipEgressCheck: SETTINGS.skipEgressCheck,
});

/** The scan engine, run for one job. */
export const engineScan: ScanFn = async (job, ctx) => {
  const site = siteFromJob(job.site);
  const p = passDef(job.passId);
  if (job.crawl && !job.options.freshCrawl) writeCrawlCache(site.id, job.crawl);
  if (job.options.darkPatterns !== undefined) SETTINGS.darkPatterns = job.options.darkPatterns;
  if (job.options.linkChecks !== undefined) SETTINGS.linkChecks = job.options.linkChecks;
  if (job.options.quickCheck) {
    // The reachability check first ("quickCheck" is the protocol's name for the option).
    ctx.onStep("reachability check");
    const [c] = await checkReachability([site], { jurisdiction: p.jurisdiction, record: false, probeConcurrency: 1, browserConcurrency: 1, logger: ctx.log });
    if (c?.verdict === "down") return { scan: unreachableScan(c, site, p, job.runId, ctx.egress), outcome: "skipped" };
  }
  const scan = await scanSite(site, p, { runId: job.runId, egress: ctx.egress, maxPages: job.options.maxPages, freshCrawl: job.options.freshCrawl, onStep: ctx.onStep });
  return { scan, outcome: "scanned" };
};

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

export interface WorkerHandle { done: Promise<WorkerResult>; interrupt: () => Promise<void>; stop: () => void }

export function runWorker(deps: WorkerDeps, cfg: WorkerConfig): WorkerHandle {
  // In AWS every event is one JSON line on stdout (CloudWatch Logs Insights can query the fields);
  // tests pass a text logger. "Location check FAILED" stays in the message: the scanner stack's
  // alarm filter looks for it.
  const hostOf = (u: string) => { try { return new URL(u).hostname; } catch { return u; } };
  const L = createLogger({ scanner: cfg.scannerId, passId: cfg.passId, task: cfg.task }, deps.log ? [textSink(deps.log)] : undefined);
  const log = (line: string, event = "scanner.note") => L.info(event, line);
  const scan = deps.scan ?? engineScan;
  const image: ImageInfo = { version: cfg.imageVersion, ruleSetVersion: RULE_SET_VERSION, protocol: SUPPORTED_VERSIONS };
  const j = jurisdiction(passDef(cfg.passId).jurisdiction);
  const outcomes: Record<string, number> = {};
  const inFlight = new Map<string, { m: QueueMessage; q: InQueue }>();
  const controlCache = new Map<string, { at: number; c: RunControl | null }>();
  let jobsDone = 0, sinceCheck = 0, egress: EgressInfo | undefined;
  let verified: EgressInfo | undefined; // the last location check that passed, reused while the IP is unchanged
  let stopping: WorkerResult["exit"] | null = null;
  let checking: Promise<boolean> | null = null;
  let lastWork = Date.now();
  let busy = 0;

  const send = async (r: Report) => {
    for (let i = 0; ; i++) {
      try { await deps.reports.send([{ body: JSON.stringify(r) }]); return; } catch (e) {
        if (i >= 3) throw e;
        await new Promise((res) => setTimeout(res, 500 * 2 ** i));
      }
    }
  };
  const status = (state: ScannerState, extra: Partial<Report> = {}) => send({
    v: PROTOCOL_VERSION, type: "scanner.status", scanner: cfg.scannerId, task: cfg.task, at: new Date().toISOString(), passId: cfg.passId,
    state, image, slots: cfg.slots, jobsDone, ...extra,
  } as Report).catch((e) => L.warn("report.failed", `Could not report status ${state}: ${e?.message || e}`, { err: errorInfo(e) }));

  const locationOk = async (): Promise<boolean> => {
    if (cfg.skipEgressCheck) { L.warn("location.check", "Location check skipped (SKIP_EGRESS_CHECK)", { data: { skipped: true } }); return true; }
    const started = Date.now();
    const r = await locationCheck(j, verified, { lookup: deps.checkEgress ?? checkEgress, ip: deps.publicIp });
    const fields = locationFields(r, verified);
    egress = r.egress;
    const v = r.verdict;
    if (v.ok) verified = egress;
    // "Location check FAILED" is what the scanner stack's alarm looks for (infra/scanner-stack.ts).
    (v.ok ? L.info : L.error)("location.check", `Location check ${v.ok ? "passed" : "FAILED"}: ${v.reason}`, { ms: Date.now() - started, data: { ...fields, afterJobs: jobsDone } });
    if (!v.ok) {
      stopping = "egress-mismatch";
      await status("egress-mismatch", { egress: { country: egress.country, region: egress.region, matches: false, reason: v.reason } } as any);
    }
    return v.ok;
  };

  const control = async (runId: string): Promise<RunControl | null> => {
    const hit = controlCache.get(runId);
    if (hit && Date.now() - hit.at < cfg.controlCacheSeconds * 1000) return hit.c;
    let c: RunControl | null = null;
    try { const b = await deps.blobs.get(controlKey(runId)); c = b ? JSON.parse(b.toString("utf8")) : null; } catch (e: any) { L.warn("control.failed", `Could not read run control for ${runId}: ${e?.message || e}`, { runId, err: errorInfo(e) }); c = hit?.c ?? null; }
    controlCache.set(runId, { at: Date.now(), c });
    return c;
  };

  const result = (job: Pick<ScanJob, "jobId" | "runId"> & { siteId: string }, attempt: number, outcome: JobOutcome, extra: Partial<JobResult> = {}): JobResult => ({
    v: PROTOCOL_VERSION, type: "job.result", scanner: cfg.scannerId, task: cfg.task, at: new Date().toISOString(),
    jobId: job.jobId, runId: job.runId, siteId: job.siteId, attempt, outcome, image,
    egress: egress && { country: egress.country, region: egress.region, checkedAt: egress.checkedAt },
    finishedAt: new Date().toISOString(), ...extra,
  });

  const finish = async (m: QueueMessage, q: InQueue, r: JobResult) => {
    await send(r); // report first: if the task dies before the delete, the job runs again and the hub ignores the repeat
    await q.delete(m);
    outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
  };

  /** Refuse without scanning: a message this scanner can't or mustn't run. */
  const refuse = async (m: QueueMessage, q: InQueue, err: Error, code: string) => {
    let ids: { jobId?: string; runId?: string; site?: { id?: string } } = {};
    try { ids = JSON.parse(m.body); } catch { /* not JSON */ }
    L.warn("job.refused", `Refused message ${m.id}: ${err.message}`, { runId: ids.runId, siteId: ids.site?.id, data: { code, messageId: m.id, receiveCount: m.receiveCount } });
    if (typeof ids.jobId === "string" && typeof ids.runId === "string" && typeof ids.site?.id === "string") {
      try { await finish(m, q, result({ jobId: ids.jobId, runId: ids.runId, siteId: ids.site.id }, m.receiveCount, "refused", { error: { code, message: err.message, retryable: false } })); return; } catch (e: any) {
        // The hub can't read it either (a bad id): drop it below.
        L.error("report.failed", `Could not report the refusal: ${e?.message || e}`, { err: errorInfo(e) });
      }
    }
    await q.delete(m);
    outcomes.refused = (outcomes.refused ?? 0) + 1;
  };

  const process1 = async (m: QueueMessage, q: InQueue): Promise<"done" | "paused"> => {
    let job: ScanJob;
    try { job = parseJob(m.body); } catch (e: any) { await refuse(m, q, e, e instanceof ProtocolError ? e.code : "BAD_MESSAGE"); return "done"; }
    if (job.passId !== cfg.passId || job.scanner !== cfg.scannerId) { await refuse(m, q, new Error(`Job is for ${job.scanner}/${job.passId}; this is ${cfg.scannerId}/${cfg.passId}`), "WRONG_SCANNER"); return "done"; }
    if (job.ruleSetVersion !== RULE_SET_VERSION) { await refuse(m, q, new Error(`Job needs rules ${job.ruleSetVersion}; this image has ${RULE_SET_VERSION}`), "RULES_MISMATCH"); return "done"; }
    const ids = { jobId: job.jobId, runId: job.runId, siteId: job.site.id };
    const c = await control(job.runId);
    if (c?.state === "cancelled") { await finish(m, q, result(ids, m.receiveCount, "cancelled", { error: { code: "CANCELLED", message: c.reason ?? "Run cancelled", retryable: false } })); return "done"; }
    // A paused run's jobs are dropped (each look would use up a try); the hub sends what is left again on resume.
    if (c?.state === "paused") { await q.delete(m); outcomes.held = (outcomes.held ?? 0) + 1; return "paused"; }
    if (Date.now() > Date.parse(job.expiresAt)) { await finish(m, q, result(ids, m.receiveCount, "expired", { error: { code: "EXPIRED", message: `Not started before ${job.expiresAt}`, retryable: false } })); return "done"; }

    const startedAt = new Date().toISOString();
    let lastStep = "";
    const onStep = (step: string) => {
      if (step === lastStep) return;
      lastStep = step;
      t?.step(step);
      send({ v: PROTOCOL_VERSION, type: "job.update", scanner: cfg.scannerId, task: cfg.task, at: new Date().toISOString(), ...ids, attempt: m.receiveCount, step } as Report)
        .catch(() => undefined); // progress is best effort
    };
    const JL = L.child({ runId: job.runId, siteId: job.site.id, host: hostOf(job.site.url) });
    const t = stepTracker(JL);
    const beat = setInterval(() => { q.setVisibility(m, cfg.visibilitySeconds).catch((e) => JL.warn("job.extend", `Could not extend ${job.jobId}: ${e?.message || e}`, { err: errorInfo(e) })); }, cfg.extendEverySeconds * 1000);
    const evidenceDir = path.join(SETTINGS.dataDir, "evidence", job.runId, job.site.id);
    try {
      onStep("started");
      const { scan: s, outcome } = await scan(job, { egress, onStep, log: JL });
      onStep("uploading");
      for (const f of filesUnder(evidenceDir)) {
        const rel = path.relative(path.join(SETTINGS.dataDir, "evidence"), f).split(path.sep).join("/");
        await deps.blobs.put(`${job.output.evidencePrefix}${rel}`, fs.readFileSync(f), f.endsWith(".jpg") ? "image/jpeg" : "application/octet-stream");
      }
      const body = Buffer.from(JSON.stringify(s));
      const key = resultKey(job, m.receiveCount);
      await deps.blobs.put(key, body, "application/json");
      const crawl = readCrawlCache(job.site.id);
      await finish(m, q, result(ids, m.receiveCount, outcome, {
        startedAt,
        scan: { bucket: job.output.bucket, key, sha256: sha256(body), bytes: body.length, status: s.status, findings: s.findings.length },
        crawl: crawl ? { createdAt: crawl.createdAt, maxPages: crawl.maxPages, pages: crawl.pages } : undefined,
      }));
      const f = scanFields(s);
      JL.info("site.done", `${job.site.url} → ${outcome === "skipped" ? "skipped (quick check)" : s.status}`, { ms: t.elapsed(), data: { ...f, outcome, attempt: m.receiveCount, bytes: body.length, slowestSteps: t.slowest() } });
    } catch (e: any) {
      const message = String(e?.message || e).split("\n")[0];
      const site = { id: job.site.id, url: job.site.url, host: hostOf(job.site.url) } as any;
      logSiteFailure(JL, site, e, t, { attempt: m.receiveCount, maxAttempts: cfg.maxReceives, willRetry: m.receiveCount < cfg.maxReceives });
      if (m.receiveCount >= cfg.maxReceives) {
        log(`${job.site.url} failed on the last try: ${message}`, "job.failed");
        await finish(m, q, result(ids, m.receiveCount, "failed", { startedAt, error: { code: "SCAN_ERROR", message, retryable: false } }));
      } else {
        log(`${job.site.url} failed (try ${m.receiveCount} of ${cfg.maxReceives}), retrying later: ${message}`, "job.retry");
        onStep(`retrying after an error: ${message.slice(0, 120)}`);
        await q.setVisibility(m, cfg.retryAfterSeconds).catch(() => undefined);
      }
    } finally {
      clearInterval(beat);
      fs.rmSync(evidenceDir, { recursive: true, force: true });
    }
    return "done";
  };

  const slot = async () => {
    while (!stopping) {
      if (checking && !(await checking)) break;
      let got: { m: QueueMessage; q: InQueue } | null = null;
      // Ad hoc jobs first, so a one-site scan doesn't wait behind a sweep.
      const fromNow = await deps.now.receive({ max: 1, waitSeconds: 0, visibilitySeconds: cfg.visibilitySeconds });
      if (fromNow.length) got = { m: fromNow[0], q: deps.now };
      else {
        const fromJobs = await deps.jobs.receive({ max: 1, waitSeconds: cfg.waitSeconds, visibilitySeconds: cfg.visibilitySeconds });
        if (fromJobs.length) got = { m: fromJobs[0], q: deps.jobs };
      }
      if (stopping) { if (got) await got.q.setVisibility(got.m, 0).catch(() => undefined); break; }
      if (!got) {
        if (busy === 0 && Date.now() - lastWork > cfg.idleExitSeconds * 1000) break;
        // Without long polling (tests, or a queue that answers at once), don't spin.
        if (cfg.waitSeconds < 1) await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      busy++;
      inFlight.set(got.m.receiptHandle, got);
      let r: "done" | "paused" = "done";
      try { r = await process1(got.m, got.q); } catch (e: any) {
        // A report or delete failed: leave the message to come back (the hub ignores a repeat).
        L.error("job.unfinished", `Job ${got.m.id} not finished: ${e?.message || e}`, { err: errorInfo(e), data: { messageId: got.m.id } });
      } finally {
        inFlight.delete(got.m.receiptHandle);
        busy--;
      }
      if (r === "done") {
        lastWork = Date.now();
        jobsDone++;
        sinceCheck++;
        if (sinceCheck >= SETTINGS.egressRecheckEvery && !checking) {
          sinceCheck = 0;
          checking = locationOk().finally(() => { setTimeout(() => { checking = null; }, 0); });
        }
      }
    }
  };

  const done = (async (): Promise<WorkerResult> => {
    await status("starting");
    try {
      if (!(await locationOk())) return { jobsDone, exit: "egress-mismatch", outcomes };
      await status("ready", egress ? { egress: { country: egress.country, region: egress.region, matches: true, reason: verifyEgress(egress, j).reason } } as any : {});
      L.info("scanner.ready", `Scanner ${cfg.scannerId} (${cfg.passId}) ready with ${cfg.slots} slot(s).`, { data: { environment: environmentSnapshot(), slots: cfg.slots } });
      await Promise.all(Array.from({ length: cfg.slots }, slot));
    } catch (e: any) {
      L.error("scanner.error", `Scanner error: ${e?.message || e}`, { err: errorInfo(e) });
      await status("error", { detail: String(e?.message || e) } as any);
      throw e;
    } finally {
      await closeBrowser().catch(() => undefined);
    }
    const exit: WorkerResult["exit"] = stopping ?? "idle";
    if (exit !== "interrupted" && exit !== "egress-mismatch") await status("stopped", { detail: exit === "idle" ? "Queues empty" : "Stopped" } as any);
    L.info("scanner.exit", `Scanner ${cfg.scannerId} exiting (${exit}) after ${jobsDone} job(s).`, { data: { exit, jobsDone, outcomes } });
    return { jobsDone, exit, outcomes };
  })();

  return {
    done,
    stop: () => { stopping ??= "stopped"; },
    /** Spot interruption (SIGTERM): stop taking jobs, give the in-flight ones back now, say so. */
    interrupt: async () => {
      stopping = "interrupted";
      await Promise.all([...inFlight.values()].map(({ m, q }) => q.setVisibility(m, 0).catch(() => undefined)));
      await status("interrupted", { detail: `${inFlight.size} job(s) returned to the queue` } as any);
    },
  };
}
