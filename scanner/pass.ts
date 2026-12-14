import { closeBrowser } from "./browser";
import { SETTINGS, jurisdiction, pass as passDef } from "./config";
import { checkEgress, verifyEgress } from "./egress";
import { scanSite } from "./scan";
import { loadRun, newRunId, saveRun, saveScan } from "./store";
import type { RunInfo, Site, SiteScan } from "./types";

export interface PassOptions {
  passId: string;
  sites: Site[];
  maxPages?: number;
  resumeRunId?: string;
  freshCrawl?: boolean;
  concurrency?: number;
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

  const owned = opts.sites.filter((s) => s.trimbleOwned);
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
    log(`${p.label} → ${j.name}. Network expected: ${p.network}.`);

    const egressOk = async (): Promise<boolean> => {
      if (SETTINGS.skipEgressCheck) { log("Location check skipped (SKIP_EGRESS_CHECK)"); return true; }
      const e = await checkEgress();
      run.egress = e;
      const v = verifyEgress(e, j);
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
          saveScan(scan);
          opts.onScan?.(scan);
          run.completed.push(site.id);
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
