import { closeBrowser } from "./browser";
import { SETTINGS, jurisdiction, pass as passDef } from "./config";
import { locationCheck } from "./egress";
import { deadSiteIds, recordScan, transition } from "./health";
import { quickCheck, quickCheckScan } from "./quickcheck";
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
  /** Plain HTTP check first; skip sites with no DNS or that refuse connections. Default SETTINGS.quickCheck. */
  quickCheck?: boolean;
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
  const owned = opts.sites.filter((s) => s.trimbleOwned && !dead.has(s.id));
  const run: RunInfo = prior ?? {
    id: newRunId(p.id), passId: p.id, jurisdiction: j.id, startedAt: new Date().toISOString(), state: "running",
    siteIds: owned.map((s) => s.id), completed: [], failed: [], progress: [], log: [],
  };
  run.state = "running";
  run.pauseReason = undefined;
  run.finishedAt = undefined;
  let cancelled = false;

  const log = (line: string) => {
    const l = `${new Date().toISOString().slice(11, 19)} ${line}`;
    run.log.push(l);
    if (run.log.length > 2000) run.log.splice(0, run.log.length - 2000);
    opts.onLog?.(l);
  };
  const save = () => saveRun(run);

  const done = (async (): Promise<RunInfo> => {
    for (const s of opts.sites.filter((x) => !x.trimbleOwned)) log(`Skipped ${s.url}: not marked Trimble-owned`);
    const deadSkipped = opts.sites.filter((x) => x.trimbleOwned && dead.has(x.id));
    if (deadSkipped.length) log(`Skipped ${deadSkipped.length} site(s) marked dead (recheck them on the Unreachable tab): ${deadSkipped.map((s) => s.host).join(", ")}`);
    log(`${p.label} → ${j.name}. Network expected: ${p.network}.`);

    let verified: EgressInfo | undefined; // the last location check that passed, reused while the IP is unchanged
    const egressOk = async (): Promise<boolean> => {
      if (SETTINGS.skipEgressCheck) { log("Location check skipped (SKIP_EGRESS_CHECK)"); return true; }
      const { egress: e, verdict: v } = await locationCheck(j, verified);
      run.egress = e;
      if (v.ok) verified = e;
      log(`Location check: ${v.reason}`);
      if (!v.ok) {
        run.state = "paused";
        run.pauseReason = `Location check failed: ${v.reason}. Connect to: ${p.network}, then resume.`;
        log(run.pauseReason);
      }
      save();
      return v.ok;
    };

    if (!(await egressOk())) return run;

    const byId = new Map(opts.sites.map((s) => [s.id, s]));
    const queue = run.siteIds.filter((id) => !run.completed.includes(id) && byId.has(id));
    const missing = run.siteIds.filter((id) => !byId.has(id));
    if (missing.length) log(`Not in the current site list (skipped): ${missing.join(", ")}`);
    log(`${queue.length} site(s) to scan, ${run.completed.length} already done.`);
    run.failed = run.failed.filter((id) => !queue.includes(id));
    save();

    const store = (scan: SiteScan, prefix: string) => {
      saveScan(scan);
      const { before, after } = recordScan(scan);
      const t = transition(before, after);
      if (t) log(`${prefix} ${scan.siteUrl}: ${t}`);
      opts.onScan?.(scan);
      run.completed.push(scan.siteId);
    };

    if ((opts.quickCheck ?? SETTINGS.quickCheck) && queue.length) {
      log(`Quick check: one plain request to each of ${queue.length} site(s)...`);
      const results = await quickCheck(queue.map((id) => byId.get(id)!), { cancelled: () => cancelled });
      const skip = results.filter((r) => r.skip);
      for (const r of skip) {
        queue.splice(queue.indexOf(r.site.id), 1);
        store(quickCheckScan(r, p, run.id, run.egress), "[quick check]");
        log(`[quick check] ${r.site.url} → skipped: ${r.probe.detail}`);
      }
      log(`Quick check: ${results.length - skip.length} answered or need the browser to tell, ${skip.length} skipped (no DNS or connection refused).`);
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
        const step = (s: string) => {
          const ix = run.progress.findIndex((x) => x.siteId === site.id);
          if (ix >= 0) run.progress[ix].step = s; else run.progress.push({ siteId: site.id, step: s });
        };
        log(`[w${n}] ${site.url}`);
        try {
          const scan = await scanSite(site, p, { runId: run.id, egress: run.egress, maxPages: opts.maxPages, freshCrawl: opts.freshCrawl, onStep: step });
          store(scan, `[w${n}]`);
          log(`[w${n}] ${site.url} → ${scan.status} (${scan.findings.filter((f) => f.severity !== "info").length} finding(s), CMP ${scan.cmpVendor})`);
        } catch (e: any) {
          run.failed.push(site.id);
          log(`[w${n}] ${site.url} failed: ${String(e?.message || e).split("\n")[0]}`);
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
    if (cancelled) { run.state = "cancelled"; log("Cancelled."); }
    else if (stopReason === "paused" || run.state === "paused") { run.state = "paused"; }
    else {
      run.state = "done";
      run.finishedAt = new Date().toISOString();
      log(`Done: ${run.completed.length} scanned, ${run.failed.length} failed.`);
    }
    save();
    return run;
  })().catch((e) => {
    run.state = "failed";
    log(`Run failed: ${String(e?.message || e)}`);
    save();
    return run;
  });

  saveRun(run);
  return { run, done, cancel: () => { cancelled = true; } };
}
