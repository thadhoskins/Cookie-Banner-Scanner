// The distributed flow with the real scan engine: hub dispatcher → scanner queues → scanner
// worker (Chromium, fixture sites) → hub bucket + reports queue → ingest. In-memory queues and
// bucket stand in for SQS and S3.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startFixtures, type Fixture } from "../fixtures/server";

const fx: Fixture = await startFixtures();
const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-hub-"));
process.env.DATA_DIR = hubDir;
process.env.CHROMIUM_EXTRA_ARGS = "--host-resolver-rules=MAP *.test 127.0.0.1 --no-proxy-server";
process.env.OT_CDN_HOSTS = "cdn.cookielaw.test";
process.env.OT_GEO_HOSTS = "geolocation.onetrust.test";
process.env.TRACKER_HOSTS_EXTRA = "tracker.test/fbq.js=Test Ads:marketing,tracker.test=Test Analytics:analytics,ads.test=Test Ads:marketing";
process.env.EGRESS_SERVICES = `onetrust=http://127.0.0.1:${fx.port}/egress/otgeo,ipinfo=http://127.0.0.1:${fx.port}/egress/ipinfo`;
process.env.IP_ECHO_URL = ""; // offline: no public IP echo in tests
process.env.SETTLE_MS = "1000";
process.env.MAX_PAGES = "3";
process.env.DARK_PATTERN_CHECKS = "false";

const { MemoryBlobs, MemoryQueue } = await import("../../scanner/cloud/transport");
const { startCloudRuns } = await import("../../scanner/cloud/dispatcher");
const { applyReportText } = await import("../../scanner/cloud/ingest");
const { runWorker } = await import("../../scanner/cloud/worker");
const { parseSitesCsv, saveSites } = await import("../../scanner/sites");
const { loadLatest, loadRun } = await import("../../scanner/store");
const { getHealth } = await import("../../scanner/health");
const { closeBrowser } = await import("../../scanner/browser");
import type { HubDeps } from "../../scanner/cloud/dispatcher";

after(async () => { await closeBrowser(); await fx.close(); });

const csv = ["url,business_unit", `${fx.url("site-a.test")},Test`, `${fx.url("site-b.test")},Test`, "http://does-not-exist.invalid/,Test"].join("\n");
const { sites } = parseSitesCsv(csv);
saveSites(sites);

test("hub → EU and US scanners → hub, with the real engine", async () => {
  const q = { eu: { jobs: new MemoryQueue("eu", { maxReceives: 3 }), now: new MemoryQueue("eu-now") }, us: { jobs: new MemoryQueue("us", { maxReceives: 3 }), now: new MemoryQueue("us-now") } };
  const blobs = new MemoryBlobs();
  const reports = new MemoryQueue("reports");
  const deps: HubDeps = {
    scanners: [{ id: "eu", passId: "eu", region: "eu-central-1", maxTasks: 1, jobsPerTask: 30 }, { id: "us", passId: "us", region: "us-east-1", maxTasks: 1, jobsPerTask: 30 }],
    channels: (id) => ({ ...q[id as "eu" | "us"], tasks: { start: async (n) => n, running: async () => 0 } }), blobs, bucket: "hub",
  };
  const runs = await startCloudRuns(deps, { passIds: ["eu", "us"], sites, origin: "manual", quickCheck: true });

  // Each scanner runs with its own scratch directory, as a separate task would.
  const scanAs = async (id: "eu" | "us", country: string, state: string) => {
    fx.geo.country = country; fx.geo.state = state;
    process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), `ccm-scanner-${id}-`));
    const { SETTINGS } = await import("../../scanner/config");
    SETTINGS.dataDir = process.env.DATA_DIR;
    const r = await runWorker({ ...q[id], reports, blobs, log: () => {} }, {
      scannerId: id, passId: id, slots: 2, idleExitSeconds: 0.2, waitSeconds: 0, maxReceives: 3, visibilitySeconds: 600, extendEverySeconds: 60,
      retryAfterSeconds: 0, controlCacheSeconds: 0, imageVersion: "test",
    }).done;
    SETTINGS.dataDir = hubDir;
    return r;
  };
  const eu = await scanAs("eu", "DE", "");
  assert.equal(eu.exit, "idle");
  assert.deepEqual(eu.outcomes, { scanned: 2, skipped: 1 });
  const us = await scanAs("us", "US", "TX");
  assert.deepEqual(us.outcomes, { scanned: 2, skipped: 1 });

  for (const m of await reports.drain()) await applyReportText(deps, m.body);
  for (const r of runs) {
    const run = loadRun(r.id)!;
    assert.equal(run.state, "done", run.log.join("\n"));
    assert.equal(run.completed.length, 3);
  }
  const latest = loadLatest();
  const a = latest.find((s) => s.jurisdiction === "EU" && s.siteId === sites[0].id)!;
  assert.equal(a.status, "non-compliant");
  assert.equal(a.egress?.country, "DE");
  assert.ok(a.scenarios[0].screenshots.every((k) => blobs.objects.has(`evidence/${k}`)), "every screenshot is in the hub bucket");
  const b = latest.find((s) => s.jurisdiction === "US" && s.siteId === sites[1].id)!;
  assert.equal(b.status, "reference");
  const dead = latest.find((s) => s.siteId === sites[2].id && s.jurisdiction === "EU")!;
  assert.equal(dead.status, "not-live");
  assert.ok(dead.quickCheck, "skipped by the quick check in the scanner");
  assert.equal(getHealth(sites[2].id).failures, 2, "a failure from each location");
  assert.ok(fs.existsSync(path.join(hubDir, "crawl", `${sites[0].id}.json`)), "the hub keeps the crawl list");
  assert.ok(!fs.existsSync(path.join(hubDir, "evidence")), "nothing written to the hub's disk by the scanners");
});
