// Hub ↔ scanner protocol, without AWS or a browser: in-memory queues and bucket, a fake scan.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-cloud-"));
process.env.QUICK_CHECK = "false";
const { MemoryBlobs, MemoryQueue } = await import("../scanner/cloud/transport");
const { startCloudRuns, cancelRun, resumeRun } = await import("../scanner/cloud/dispatcher");
const { applyReportText, loadScannerRecords } = await import("../scanner/cloud/ingest");
const { runWorker } = await import("../scanner/cloud/worker");
const P = await import("../scanner/cloud/protocol");
const { parseSitesCsv, saveSites } = await import("../scanner/sites");
const { loadLatest, loadRun } = await import("../scanner/store");
const { getHealth } = await import("../scanner/health");
const { readCrawlCache } = await import("../scanner/crawl");
const { RULE_SET_VERSION, SETTINGS } = await import("../scanner/config");
import type { HubDeps, ScannerConfig } from "../scanner/cloud/dispatcher";
import type { ScanFn, WorkerConfig } from "../scanner/cloud/worker";
import type { EgressInfo, SiteScan } from "../scanner/types";

const { sites } = parseSitesCsv(["url,business_unit", ...["a", "b", "c"].map((h) => `https://${h}.example.test/,Test`), "https://a.example.test/docs/,Test"].join("\n"));
saveSites(sites);

function world() {
  const scanners: ScannerConfig[] = [
    { id: "eu", passId: "eu", region: "eu-central-1", maxTasks: 3, jobsPerTask: 2 },
    { id: "us", passId: "us", region: "us-east-1", maxTasks: 3, jobsPerTask: 30 },
  ];
  const q = Object.fromEntries(scanners.map((s) => [s.id, { jobs: new MemoryQueue(`${s.id}-jobs`, { maxReceives: 3 }), now: new MemoryQueue(`${s.id}-now`, { maxReceives: 3 }), started: [] as number[], running: 0 }]));
  const blobs = new MemoryBlobs();
  const reports = new MemoryQueue("reports", { senderId: "AROATEST:task" });
  const deps: HubDeps = {
    scanners, blobs, bucket: "hub-bucket",
    channels: (id) => ({ jobs: q[id].jobs, now: q[id].now, tasks: { start: async (n) => { q[id].started.push(n); return n; }, running: async () => q[id].running } }),
  };
  const ingestAll = async () => {
    const notes: string[] = [];
    for (const m of await reports.drain()) notes.push((await applyReportText(deps, m.body, m.senderId)).note);
    return notes;
  };
  return { deps, q, blobs, reports, ingestAll };
}

const egressAt = (country: string, region?: string): EgressInfo => ({ country, region, sources: [{ name: "test", ok: true, country, region }], checkedAt: new Date().toISOString() });

const fakeScan = (opts: { fail?: boolean; delayMs?: number } = {}): ScanFn => async (job, ctx) => {
  ctx.onStep("crawl");
  if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
  if (opts.fail) throw new Error("browser crashed");
  const shot = `${job.runId}/${job.site.id}/S0-landing.jpg`;
  const f = path.join(SETTINGS.dataDir, "evidence", shot);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, "jpeg-bytes");
  fs.mkdirSync(path.join(SETTINGS.dataDir, "crawl"), { recursive: true });
  fs.writeFileSync(path.join(SETTINGS.dataDir, "crawl", `${job.site.id}.json`), JSON.stringify({ siteId: job.site.id, createdAt: new Date().toISOString(), maxPages: 10, pages: [job.site.url, `${job.site.url}about`] }));
  const now = new Date().toISOString();
  const scan = {
    runId: job.runId, siteId: job.site.id, siteUrl: job.site.url, jurisdiction: job.jurisdiction, passId: job.passId, geoMethod: "egress", egress: ctx.egress,
    live: { live: true, status: 200, finalUrl: job.site.url }, scenarios: [{ scenario: "S0", pages: [job.site.url], cookies: [], requests: [], screenshots: [shot] }],
    findings: [], status: "compliant", statusConfirmed: "compliant", cmpVendor: "generic", startedAt: now, finishedAt: now, ruleSetVersion: RULE_SET_VERSION,
  } as unknown as SiteScan;
  return { scan, outcome: "scanned" };
};

const cfg = (over: Partial<WorkerConfig> = {}): WorkerConfig => ({
  scannerId: "eu", passId: "eu", slots: 2, idleExitSeconds: 0.15, waitSeconds: 0, maxReceives: 3, visibilitySeconds: 60, extendEverySeconds: 30,
  retryAfterSeconds: 0, controlCacheSeconds: 0, imageVersion: "test", ...over,
});

test("protocol: jobs and reports are checked", () => {
  assert.throws(() => P.parseJob("{"), /Not JSON/);
  assert.throws(() => P.parseJob(JSON.stringify({ v: 99, type: "scan.job" })), (e: any) => e.code === "UNSUPPORTED_VERSION");
  assert.throws(() => P.parseJob(JSON.stringify({ v: 1, type: "scan.job", jobId: "x" })), /runId must be a string/);
  assert.throws(() => P.parseReport(JSON.stringify({ v: 1, type: "job.result", scanner: "eu", at: "x", jobId: "j", runId: "r", siteId: "s", attempt: 1, outcome: "scanned", image: {}, finishedAt: "x" })), /job.result.scan/);
  assert.throws(() => P.parseReport(JSON.stringify({ v: 1, type: "job.update", scanner: "../eu", at: "x", jobId: "j", runId: "r", siteId: "s", attempt: 1, step: "x" })), /not allowed/);
  assert.equal(P.dedupId("a").length, 64);
  assert.equal(P.groupId("a.example.test"), "a.example.test");
});

test("memory FIFO queue: one message per group in flight, dedup, dead letters", async () => {
  const q = new MemoryQueue("t", { maxReceives: 2 });
  await q.send([{ body: "1", groupId: "h", dedupId: "1" }, { body: "2", groupId: "h", dedupId: "2" }, { body: "1 again", groupId: "h", dedupId: "1" }, { body: "3", groupId: "k", dedupId: "3" }]);
  assert.equal(q.size, 3, "duplicate dropped");
  const first = await q.receive({ max: 10, waitSeconds: 0 });
  assert.deepEqual(first.map((m) => m.body), ["1", "3"], "the second message of group h waits for the first");
  await q.delete(first[0]);
  assert.deepEqual((await q.receive({ max: 10, waitSeconds: 0 })).map((m) => m.body), ["2"]);
  await q.setVisibility(first[1], 0);
  const again = await q.receive({ max: 10, waitSeconds: 0 });
  assert.equal(again[0].receiveCount, 2);
  await q.setVisibility(again[0], 0);
  assert.deepEqual(await q.receive({ max: 10, waitSeconds: 0 }), []);
  assert.equal(q.deadLetters[0].body, "3");
});

test("a sweep runs in two locations; results, evidence, health and crawl lists reach the hub", async () => {
  const w = world();
  const runs = await startCloudRuns(w.deps, { passIds: ["eu", "us"], sites, origin: "manual" });
  assert.equal(runs.length, 2);
  assert.equal(runs[0].cloud!.batchId, runs[1].cloud!.batchId);
  assert.equal(w.q.eu.jobs.size, 4);
  assert.equal(w.q.eu.now.size, 0, "a sweep uses the sweep queue");
  assert.deepEqual(w.q.eu.started, [2], "4 jobs / 2 per task");
  assert.deepEqual(w.q.us.started, [1]);
  assert.equal(JSON.parse(w.blobs.objects.get(P.controlKey(runs[0].id))!.body.toString()).state, "running");
  const job = P.parseJob(w.q.eu.jobs.bodies()[0]);
  assert.equal(job.site.url, sites[0].url);
  assert.ok(!("ownerNames" in job.site) && !("businessUnit" in job.site), "owners and organization stay in the hub");

  const eu = await runWorker({ now: w.q.eu.now, jobs: w.q.eu.jobs, reports: w.reports, blobs: w.blobs, checkEgress: async () => egressAt("DE", "HE"), scan: fakeScan(), log: () => {} }, cfg()).done;
  assert.equal(eu.exit, "idle");
  assert.equal(eu.jobsDone, 4);
  assert.equal(w.q.eu.jobs.size, 0, "every job deleted");
  const us = await runWorker({ now: w.q.us.now, jobs: w.q.us.jobs, reports: w.reports, blobs: w.blobs, checkEgress: async () => egressAt("US", "VA"), scan: fakeScan(), log: () => {} }, cfg({ scannerId: "us", passId: "us" })).done;
  assert.equal(us.jobsDone, 4);

  const notes = await w.ingestAll();
  assert.ok(notes.some((n) => /compliant/.test(n)), notes.join("\n"));
  for (const r of runs) {
    const run = loadRun(r.id)!;
    assert.equal(run.state, "done", run.log.join("\n"));
    assert.equal(run.completed.length, 4);
    assert.deepEqual(run.progress, []);
  }
  const latest = loadLatest();
  assert.equal(latest.filter((s) => s.jurisdiction === "EU").length, 4);
  assert.equal(latest.filter((s) => s.jurisdiction === "US").length, 4);
  assert.ok(w.blobs.objects.has(`evidence/${runs[0].id}/${sites[0].id}/S0-landing.jpg`), "screenshots uploaded");
  assert.equal(getHealth(sites[0].id).events.length, 2, "one health event per location");
  assert.equal(readCrawlCache(sites[0].id)!.pages.length, 2, "crawl list kept by the hub");
  const recs = loadScannerRecords();
  assert.equal(recs.eu.state, "stopped");
  assert.equal(recs.us.egress?.matches, true);

  // A repeated result (the task died after reporting, before deleting) changes nothing.
  const anyResult = [...w.blobs.objects.keys()].find((k) => k.startsWith(`results/${runs[0].id}/`))!;
  const body = w.blobs.objects.get(anyResult)!.body;
  const scan = JSON.parse(body.toString()) as SiteScan;
  const dup = { v: 1, type: "job.result", scanner: "eu", at: new Date().toISOString(), jobId: P.jobIdFor(scan.runId, scan.siteId), runId: scan.runId, siteId: scan.siteId, attempt: 2, outcome: "scanned",
    scan: { bucket: "hub-bucket", key: anyResult, sha256: P.sha256(body), bytes: body.length, status: "compliant", findings: 0 }, image: { version: "t", ruleSetVersion: RULE_SET_VERSION, protocol: [1] }, finishedAt: new Date().toISOString() };
  assert.equal((await applyReportText(w.deps, JSON.stringify(dup))).note, "Duplicate result ignored");
  assert.match((await applyReportText(w.deps, JSON.stringify({ ...dup, scanner: "us" }))).note, /belongs to scanner eu/);
  // A checksum that doesn't match is an error (the queue retries it), never stored.
  await assert.rejects(applyReportText(w.deps, JSON.stringify({ ...dup, runId: runs[1].id, scanner: "us", scan: { ...dup.scan, sha256: "0".repeat(64) } })), /checksum/);
  // The sender check: a report must come from that scanner's role.
  const out = await applyReportText(w.deps, JSON.stringify(dup), "AROAOTHER:x", (id, sender) => id === "eu" && sender?.startsWith("AROATEST:") === true);
  assert.match(out.note, /unexpected sender/);
});

test("ad hoc scans use the priority queue and include dead sites", async () => {
  const w = world();
  const [run] = await startCloudRuns(w.deps, { passIds: ["eu"], sites: [sites[1]], origin: "manual", adhoc: true });
  assert.equal(w.q.eu.now.size, 1);
  assert.equal(w.q.eu.jobs.size, 0);
  assert.deepEqual(w.q.eu.started, [1]);
  w.q.eu.running = 1;
  await startCloudRuns(w.deps, { passIds: ["eu"], sites: [sites[2]], origin: "manual", adhoc: true });
  assert.deepEqual(w.q.eu.started, [1], "no new task while one is running");
  assert.equal(loadRun(run.id)!.cloud!.adhoc, true);
});

test("cancel: queued jobs are reported cancelled, not scanned", async () => {
  const w = world();
  const [run] = await startCloudRuns(w.deps, { passIds: ["eu"], sites, origin: "manual" });
  await cancelRun(w.deps, run.id);
  let scanned = 0;
  const r = await runWorker({ now: w.q.eu.now, jobs: w.q.eu.jobs, reports: w.reports, blobs: w.blobs, checkEgress: async () => egressAt("DE"), scan: async (j, c) => { scanned++; return fakeScan()(j, c); }, log: () => {} }, cfg()).done;
  assert.equal(scanned, 0);
  assert.equal(r.outcomes.cancelled, 4);
  await w.ingestAll();
  const after = loadRun(run.id)!;
  assert.equal(after.state, "cancelled");
  assert.equal(after.skipped!.length, 4);
});

test("a failing scan is retried, then reported failed on the last try", async () => {
  const w = world();
  const [run] = await startCloudRuns(w.deps, { passIds: ["eu"], sites: [sites[1]], origin: "manual" });
  let tries = 0;
  const r = await runWorker({ now: w.q.eu.now, jobs: w.q.eu.jobs, reports: w.reports, blobs: w.blobs, checkEgress: async () => egressAt("DE"), scan: async (j, c) => { tries++; return fakeScan({ fail: true })(j, c); }, log: () => {} }, cfg()).done;
  assert.equal(tries, 3);
  assert.equal(r.outcomes.failed, 1);
  const notes = await w.ingestAll();
  assert.ok(notes.some((n) => /failed: browser crashed/.test(n)), notes.join("\n"));
  assert.ok(notes.some((n) => /retrying/.test(n)), "progress shows the retry");
  const after = loadRun(run.id)!;
  assert.deepEqual(after.failed, [sites[1].id]);
  assert.equal(after.state, "done");
});

test("jobs for other rules, other scanners or past their expiry are not scanned", async () => {
  const w = world();
  const [run] = await startCloudRuns(w.deps, { passIds: ["eu"], sites: sites.slice(0, 3), origin: "manual" });
  // Rewrite the queued jobs: one with newer rules, one sent to the wrong scanner, one expired.
  const bodies = w.q.eu.jobs.bodies().map((b) => JSON.parse(b));
  const q = new MemoryQueue("eu-jobs", { maxReceives: 3 });
  bodies[0].ruleSetVersion = "2099-01-r1";
  bodies[1].scanner = "us"; bodies[1].passId = "us";
  bodies[2].expiresAt = "2000-01-01T00:00:00Z";
  await q.send(bodies.map((b) => ({ body: JSON.stringify(b), groupId: b.site.host, dedupId: b.jobId })));
  await q.send([{ body: "not json at all" }]);
  const r = await runWorker({ now: w.q.eu.now, jobs: q, reports: w.reports, blobs: w.blobs, checkEgress: async () => egressAt("DE"), scan: fakeScan(), log: () => {} }, cfg()).done;
  assert.equal(r.outcomes.refused, 3);
  assert.equal(r.outcomes.expired, 1);
  assert.equal(q.size, 0);
  await w.ingestAll();
  const after = loadRun(run.id)!;
  assert.deepEqual(after.skipped!.map((x) => x.outcome).sort(), ["expired", "refused", "refused"]);
  assert.equal(after.state, "done");
});

test("wrong location: the scanner stops, the hub pauses the run; resume starts tasks again", async () => {
  const w = world();
  const [run] = await startCloudRuns(w.deps, { passIds: ["eu"], sites: sites.slice(0, 2), origin: "manual" });
  const lines: string[] = [];
  const r = await runWorker({ now: w.q.eu.now, jobs: w.q.eu.jobs, reports: w.reports, blobs: w.blobs, checkEgress: async () => egressAt("US", "VA"), scan: fakeScan(), log: (l) => lines.push(l) }, cfg()).done;
  assert.equal(r.exit, "egress-mismatch");
  assert.ok(lines.some((l) => l.startsWith("Location check FAILED: ")), "the phrase the location alarm looks for");
  assert.equal(r.jobsDone, 0);
  assert.equal(w.q.eu.jobs.size, 2, "jobs stay on the queue");
  const notes = await w.ingestAll();
  assert.ok(notes.some((n) => /paused \d+ run/.test(n)), notes.join("\n"));
  const paused = loadRun(run.id)!;
  assert.equal(paused.state, "paused");
  assert.match(paused.pauseReason!, /location check failed/);
  assert.equal(JSON.parse(w.blobs.objects.get(P.controlKey(run.id))!.body.toString()).state, "paused");

  // While paused, a scanner drops the run's jobs without scanning (looking at them again and
  // again would use up their tries); resume sends what is left again.
  const idle = await runWorker({ now: w.q.eu.now, jobs: w.q.eu.jobs, reports: w.reports, blobs: w.blobs, checkEgress: async () => egressAt("DE"), scan: fakeScan(), log: () => {} }, cfg()).done;
  assert.equal(idle.jobsDone, 0);
  assert.equal(idle.outcomes.held, 2);
  assert.equal(w.q.eu.jobs.size, 0);

  const before = w.q.eu.started.length;
  await resumeRun(w.deps, run.id);
  assert.equal(w.q.eu.started.length, before + 1);
  assert.equal(w.q.eu.jobs.size, 2, "the unfinished jobs are sent again");
  const ok = await runWorker({ now: w.q.eu.now, jobs: w.q.eu.jobs, reports: w.reports, blobs: w.blobs, checkEgress: async () => egressAt("DE"), scan: fakeScan(), log: () => {} }, cfg()).done;
  assert.equal(ok.jobsDone, 2);
  await w.ingestAll();
  assert.equal(loadRun(run.id)!.state, "done");
});

test("interrupt (Spot notice): in-flight jobs go back on the queue at once", async () => {
  const w = world();
  await startCloudRuns(w.deps, { passIds: ["eu"], sites: sites.slice(1, 3), origin: "manual" });
  const h = runWorker({ now: w.q.eu.now, jobs: w.q.eu.jobs, reports: w.reports, blobs: w.blobs, checkEgress: async () => egressAt("DE"), scan: fakeScan({ delayMs: 400 }), log: () => {} }, cfg());
  await new Promise((r) => setTimeout(r, 100));
  await h.interrupt();
  const visible = await w.q.eu.jobs.receive({ max: 10, waitSeconds: 0 });
  assert.equal(visible.length, 2, "both jobs can be taken by another task now");
  const res = await h.done;
  assert.equal(res.exit, "interrupted");
  const statuses = (await w.reports.drain()).map((m) => JSON.parse(m.body)).filter((x) => x.type === "scanner.status").map((x) => x.state);
  assert.ok(statuses.includes("interrupted"), statuses.join());
});
