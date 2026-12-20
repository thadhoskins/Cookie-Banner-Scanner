import { closeBrowser } from "./browser";
import { SETTINGS, jurisdiction, pass as passDef } from "./config";
import { locationCheck } from "./egress";
import { environmentSnapshot, FailureTally, locationFields, logSiteFailure, scanFields, stepTracker } from "./diagnostics";
import { errorInfo, logger, textSink } from "./log";
import { deadSiteIds, loadHealth, recordScan, transition } from "./health";
import { afterScan, awaitingCheck } from "./newsites";
import { checkReachability, skippedScan, skipsScan, VERDICTS } from "./reachcheck";
import { scanSite } from "./scan";
import { loadRun, newRunId, saveRun, saveScan } from "./store";
import type { EgressInfo, RunInfo, Site, SiteScan } from "./types";

export interface PassOptions {
  passId: string;
  sites: Site[];
  maxPages?: number;
  resumeRunId?: string;
  freshCrawl?: boolean;
  concurrency?: number;
  /** Run the reachability check first and skip the sites it finds down (reachcheck.ts). Default SETTINGS.reachabilityCheck. */
  reachabilityCheck?: boolean;
  /** Scan sites marked dead too (normally skipped). */
  includeDead?: boolean;
  onLog?: (line: string) => void;
  onScan?: (scan: SiteScan) => void;
}

export interface PassHandle {
  run: RunInfo;
  done: Promise<RunInfo>;
  cancel: () => void;
}

export function startPass(opts: PassOptions): PassHandle {
  const p = passDef(opts.passId);
  const j = jurisdiction(p.jurisdiction);
  const prior = opts.resumeRunId ? loadRun(opts.resumeRunId) : null;
  if (opts.resumeRunId && !prior) throw new Error(`Run ${opts.resumeRunId} not found`);
  if (prior && prior.passId !== p.id) throw new Error(`Run ${prior.id} is a ${prior.passId} pass, not ${p.id}`);

  const dead = opts.includeDead ? new Set<string>() : deadSiteIds();
  // New sites (added from OneTrust) wait until a reachability check finds them online.
  const waiting = awaitingCheck(opts.sites, loadHealth());
  const owned = opts.sites.filter((s) => s.trimbleOwned && !dead.has(s.id) && !waiting.has(s.id));
  const run: RunInfo = prior ?? {
    id: newRunId(p.id), passId: p.id, jurisdiction: j.id, startedAt: new Date().toISOString(), state: "running",
    siteIds: owned.map((s) => s.id), completed: [], failed: [], progress: [], log: [],
  };
  run.state = "running";
  run.pauseReason = undefined;
  run.finishedAt = undefined;
  let cancelled = false;

  // Structured events go to the log files (log.ts); the readable line also goes to the run's own log.
  const L = logger.child({ runId: run.id, passId: p.id }, [textSink((l) => {
    run.log.push(l);
    if (run.log.length > 2000) run.log.splice(0, run.log.length - 2000);
    opts.onLog?.(l);
  }, { stamp: true })]);
  const log = (line: string, event = "run.note") => L.info(event, line);
  const save = () => saveRun(run);
  const failures = new FailureTally();
  const t0 = Date.now();

  const done = (async (): Promise<RunInfo> => {
    L.info(prior ? "run.resume" : "run.start", `${prior ? "Resuming" : "Starting"} ${p.label} → ${j.name}. Network expected: ${p.network}.`, {
      data: { sites: run.siteIds.length, alreadyDone: run.completed.length, maxPages: opts.maxPages ?? SETTINGS.maxPages, freshCrawl: !!opts.freshCrawl, concurrency: opts.concurrency ?? SETTINGS.concurrency, environment: environmentSnapshot() },
    });
    for (const s of opts.sites.filter((x) => !x.trimbleOwned)) L.info("site.skipped", `Skipped ${s.url}: not marked Trimble-owned`, { siteId: s.id, host: s.host, data: { why: "not-owned" } });
    const deadSkipped = opts.sites.filter((x) => x.trimbleOwned && dead.has(x.id));
    const newSkipped = opts.sites.filter((x) => x.trimbleOwned && !dead.has(x.id) && waiting.has(x.id));
    if (newSkipped.length) L.info("site.skipped", `Skipped ${newSkipped.length} new site(s) not found online yet (the every-other-day check of new sites scans them once they are): ${newSkipped.map((s) => s.host).join(", ")}`, { data: { why: "new-not-checked", sites: newSkipped.map((s) => s.id) } });
    if (deadSkipped.length) L.info("site.skipped", `Skipped ${deadSkipped.length} site(s) marked dead (recheck them on the Unreachable tab): ${deadSkipped.map((s) => s.host).join(", ")}`, { data: { why: "dead", sites: deadSkipped.map((s) => s.id) } });

    let verified: EgressInfo | undefined; // the last location check that passed, reused while the IP is unchanged
    const egressOk = async (): Promise<boolean> => {
      if (SETTINGS.skipEgressCheck) { L.warn("location.check", "Location check skipped (SKIP_EGRESS_CHECK)", { data: { skipped: true } }); return true; }
      const started = Date.now();
      const r = await locationCheck(j, verified);
      const { egress: e, verdict: v } = r;
      (v.ok ? L.info : L.warn)("location.check", `Location check: ${v.reason}`, { ms: Date.now() - started, data: { ...locationFields(r, verified), afterSites: run.completed.length } });
      run.egress = e;
      if (v.ok) verified = e;
      if (!v.ok) {
        run.state = "paused";
        run.pauseReason = `Location check failed: ${v.reason}. Connect to: ${p.network}, then resume.`;
        L.warn("run.pause", run.pauseReason, { data: { why: "location", completed: run.completed.length, remaining: run.siteIds.length - run.completed.length } });
      }
      save();
      return v.ok;
    };

    if (!(await egressOk())) return run;

    const byId = new Map(opts.sites.map((s) => [s.id, s]));
    const queue = run.siteIds.filter((id) => !run.completed.includes(id) && byId.has(id));
    const missing = run.siteIds.filter((id) => !byId.has(id));
    if (missing.length) L.warn("site.skipped", `Not in the current site list (skipped): ${missing.join(", ")}`, { data: { why: "not-in-list", sites: missing } });
    log(`${queue.length} site(s) to scan, ${run.completed.length} already done.`);
    run.failed = run.failed.filter((id) => !queue.includes(id));
    save();

    const store = (scan: SiteScan, prefix: string) => {
      saveScan(scan);
      const { before, after } = recordScan(scan);
      afterScan(scan);
      const t = transition(before, after);
      if (t) L.info("site.health", `${prefix} ${scan.siteUrl}: ${t}`, { siteId: scan.siteId, data: { before: before?.state, after: after?.state } });
      opts.onScan?.(scan);
      run.completed.push(scan.siteId);
    };

    if ((opts.reachabilityCheck ?? SETTINGS.reachabilityCheck) && queue.length) {
      log(`Reachability check of ${queue.length} site(s) before scanning...`, "reach.start");
      const qs = Date.now();
      // Not recorded here: each site's stored scan (skipped or full) records its health once.
      const results = await checkReachability(queue.map((id) => byId.get(id)!), { jurisdiction: j.id, record: false, cancelled: () => cancelled, logger: L.child({}, []) });
      // Down, or redirected with no pages of its own: nothing to assess, so skipped (and counted as a failure).
      const skip = results.filter(skipsScan);
      for (const c of skip) {
        const s = byId.get(c.siteId)!;
        queue.splice(queue.indexOf(c.siteId), 1);
        store(skippedScan(c, s, p, run.id, run.egress), "[reachability]");
        L.info("site.skipped", `[reachability] ${s.url} → skipped, ${c.verdict}: ${c.detail}`, { siteId: s.id, host: s.host, data: { why: c.verdict === "down" ? "unreachable" : "redirected", tags: c.tags } });
      }
      const by = (v: string) => results.filter((c) => c.verdict === v).length;
      L.info("reach.done", `Reachability check: ${by("live")} live, ${by("blocked")} blocked (scanned anyway), ${by("redirected")} redirected with no pages of their own and ${by("down")} down (skipped)${by("error") ? `, ${by("error")} checker error(s) (scanned anyway)` : ""}.`, { ms: Date.now() - qs, data: { checked: results.length, byVerdict: Object.fromEntries(Object.keys(VERDICTS).map((v) => [v, by(v)])) } });
      save();
    }

    const inFlightHosts = new Set<string>();
    let sinceCheck = 0;
    let checking: Promise<boolean> | null = null;
    let stopReason: "paused" | null = null;
    const workers = Math.max(1, opts.concurrency ?? SETTINGS.concurrency);

    const next = (): Site | undefined => {
      const i = queue.findIndex((id) => !inFlightHosts.has(byId.get(id)!.host));
      if (i < 0) return undefined;
      return byId.get(queue.splice(i, 1)[0]);
    };

    const worker = async (n: number) => {
      while (!cancelled && !stopReason && run.state !== "paused") {
        if (checking) { if (!(await checking)) { stopReason = "paused"; break; } }
        const site = next();
        if (!site) {
          if (queue.length === 0) break;
          await new Promise((r) => setTimeout(r, 250)); // only same-host sites left; wait for the other worker
          continue;
        }
        inFlightHosts.add(site.host);
        const SL = L.child({ siteId: site.id, host: site.host, worker: n });
        const t = stepTracker(SL, (s: string) => {
          const ix = run.progress.findIndex((x) => x.siteId === site.id);
          if (ix >= 0) run.progress[ix].step = s; else run.progress.push({ siteId: site.id, step: s });
        });
        SL.info("site.start", `[w${n}] ${site.url}`);
        try {
          const scan = await scanSite(site, p, { runId: run.id, egress: run.egress, maxPages: opts.maxPages, freshCrawl: opts.freshCrawl, onStep: t.step });
          store(scan, `[w${n}]`);
          const f = scanFields(scan);
          SL.info("site.done", `[w${n}] ${site.url} → ${scan.status} (${f.findings} finding(s), CMP ${scan.cmpVendor}${f.pageErrorCount ? `, ${f.pageErrorCount} page error(s)` : ""})`, { ms: t.elapsed(), data: { ...f, slowestSteps: t.slowest() } });
          for (const pe of f.pageErrors.slice(0, 3)) SL.warn("page.error", `[w${n}] ${site.host} ${pe.scenario}: ${pe.url} → ${pe.error}`, { data: pe });
        } catch (e: any) {
          run.failed.push(site.id);
          failures.add(logSiteFailure(SL, site, e, t, { worker: n }), site.id);
        } finally {
          inFlightHosts.delete(site.host);
          run.progress = run.progress.filter((x) => x.siteId !== site.id);
          save();
        }
        sinceCheck++;
        if (sinceCheck >= SETTINGS.egressRecheckEvery && !checking && queue.length) {
          sinceCheck = 0;
          checking = egressOk().finally(() => { setTimeout(() => { checking = null; }, 0); });
        }
      }
    };

    await Promise.all(Array.from({ length: workers }, (_, i) => worker(i + 1)));
    await closeBrowser();
    const summary = { completed: run.completed.length, failed: run.failed.length, remaining: run.siteIds.length - run.completed.length - run.failed.length, failuresByCause: failures.summary() };
    if (cancelled) { run.state = "cancelled"; L.info("run.cancel", "Cancelled.", { ms: Date.now() - t0, data: summary }); }
    else if (stopReason === "paused" || run.state === "paused") { run.state = "paused"; L.info("run.stop", `Stopped while paused: ${summary.completed} done, ${summary.remaining} left.`, { ms: Date.now() - t0, data: summary }); }
    else {
      run.state = "done";
      run.finishedAt = new Date().toISOString();
      L.info("run.done", `Done: ${run.completed.length} scanned, ${run.failed.length} failed.${failures.size ? ` Failures by cause: ${failures.text()}.` : ""}`, { ms: Date.now() - t0, data: summary });
    }
    save();
    return run;
  })().catch((e) => {
    run.state = "failed";
    L.error("run.failed", `Run failed: ${String(e?.message || e)}`, { ms: Date.now() - t0, err: errorInfo(e) });
    save();
    return run;
  });

  saveRun(run);
  return { run, done, cancel: () => { cancelled = true; } };
}
