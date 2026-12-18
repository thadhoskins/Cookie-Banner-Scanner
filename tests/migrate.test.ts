// Stored data from the Texas pass becomes the US baseline.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-migrate-"));
process.env.DATA_DIR = dataDir;
const { migrateData } = await import("../scanner/migrate");
const { loadLatest, loadRun } = await import("../scanner/store");

const w = (rel: string, o: unknown) => { const f = path.join(dataDir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); };

test("US-TX scans, runs and health events are renamed once", () => {
  const scan = { runId: "r1-texas", siteId: "a", jurisdiction: "US-TX", passId: "texas", finishedAt: "2026-12-01T00:00:00Z", findings: [] };
  w("latest/US-TX/a.json", scan);
  w("latest/US-TX/b.json", { ...scan, siteId: "b" });
  w("latest/US/b.json", { ...scan, siteId: "b", jurisdiction: "US", passId: "us", finishedAt: "2026-12-05T00:00:00Z" });
  w("latest/EU/a.json", { ...scan, jurisdiction: "EU", passId: "eu" });
  w("scans/r1-texas/a.json", scan);
  w("runs/r1-texas.json", { id: "r1-texas", passId: "texas", jurisdiction: "US-TX", startedAt: "x", state: "done", siteIds: [], completed: [], failed: [], progress: [], log: [] });
  w("sites/health.json", { a: { siteId: "a", state: "active", failures: 0, events: [{ at: "x", source: "scan", outcome: "ok", tags: [], jurisdiction: "US-TX" }] } });

  const m = migrateData(dataDir);
  assert.deepEqual(m, { scans: 1, latest: 1, runs: 1, health: 1 });
  assert.ok(!fs.existsSync(path.join(dataDir, "latest/US-TX")));
  const latest = loadLatest();
  const us = latest.filter((s) => s.jurisdiction === "US").map((s) => [s.siteId, s.passId, s.finishedAt]).sort();
  assert.deepEqual(us, [["a", "us", "2026-12-01T00:00:00Z"], ["b", "us", "2026-12-05T00:00:00Z"]], "a newer US copy is kept");
  assert.equal(loadRun("r1-texas")!.jurisdiction, "US");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "scans/r1-texas/a.json"), "utf8")).passId, "us");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "sites/health.json"), "utf8")).a.events[0].jurisdiction, "US");
  assert.deepEqual(migrateData(dataDir), { scans: 0, latest: 0, runs: 0, health: 0 }, "runs once");
});

test("the latest cache reloads after a write", async () => {
  const { saveScan } = await import("../scanner/store");
  const before = loadLatest().length;
  saveScan({ runId: "r2-eu", siteId: "c", jurisdiction: "EU", passId: "eu", finishedAt: "2026-12-06T00:00:00Z", findings: [] } as any);
  assert.equal(loadLatest().length, before + 1);
  assert.equal(loadLatest(), loadLatest(), "unchanged data comes from the cache");
});
