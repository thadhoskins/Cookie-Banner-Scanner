// Structured logs: redaction, files, queries, error causes and the diagnostics file.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-log-"));
process.env.DATA_DIR = dataDir;
process.env.LOG_SINK = "file";
process.env.LOG_LEVEL = "info";
const L = await import("../scanner/log");
const { buildDiagnostics, FailureTally, stepTracker } = await import("../scanner/diagnostics");

test("secrets are redacted and IP addresses masked", () => {
  const r = L.redact({ clientSecret: "s3cret", headers: { authorization: "Bearer x", cookie: "a=b" }, ip: "203.0.113.7", echoIp: "2001:db8:1:2::5", note: "fine", n: 3 }) as any;
  assert.equal(r.clientSecret, "[redacted]");
  assert.equal(r.headers.authorization, "[redacted]");
  assert.equal(r.headers.cookie, "[redacted]");
  assert.equal(r.ip, "203.0.113.x");
  assert.equal(r.echoIp, "2001:db8:1:x");
  assert.equal(r.note, "fine");
  assert.equal(r.n, 3);
  assert.match(L.redact("x".repeat(3000)) as string, /… \(3000 chars\)$/);
});

test("errors keep their name, code, stack and cause; causes are grouped", () => {
  const e = Object.assign(new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at https://a.test/"), { code: "E1", cause: new Error("dns") });
  const i = L.errorInfo(e);
  assert.equal(i.name, "Error");
  assert.equal(i.code, "E1");
  assert.equal(i.cause, "dns");
  assert.ok(i.stack!.length > 0 && i.stack!.every((l) => l.startsWith("at ")));
  assert.equal(L.errorCause(e), "net::ERR_NAME_NOT_RESOLVED");
  assert.equal(L.errorCause(new Error("page.goto: Timeout 45000ms exceeded.")), "Timeout");
  assert.equal(L.errorCause(new Error("Target page, context or browser has been closed")), "Browser closed");
  assert.equal(L.errorCause(new Error("Bad thing at https://x.test/a on try 3")), "Bad thing at <url> on try N");
  const t = new FailureTally();
  t.add("Timeout", "a"); t.add("Timeout", "b"); t.add("HTTP 500", "c");
  assert.equal(t.text(), "Timeout ×2, HTTP 500 ×1");
});

test("events go to daily files and can be queried; debug is left out at info level", () => {
  const lines: string[] = [];
  const log = L.logger.child({ runId: "r1", passId: "eu" }, [L.textSink((l) => lines.push(l))]);
  log.info("run.start", "Starting", { data: { token: "t" } });
  log.debug("site.step", "a step", { siteId: "s1" });
  log.warn("location.check", "Location check: could not determine", { data: { ip: "198.51.100.4" } });
  log.error("site.failed", "a.test failed", { siteId: "s1", host: "a.test", err: L.errorInfo(new Error("boom")), data: { cause: "boom" } });
  L.logger.info("other", "Another run", { runId: "r2" });
  assert.deepEqual(lines, ["Starting", "WARN Location check: could not determine", "ERROR a.test failed"]);
  const all = L.readLogs({ runId: "r1" });
  assert.deepEqual(all.map((e) => e.event), ["run.start", "location.check", "site.failed"]);
  assert.equal(all[0].data!.token, "[redacted]");
  assert.equal(all[1].data!.ip, "198.51.100.x");
  assert.deepEqual(L.readLogs({ runId: "r1", level: "warn" }).map((e) => e.level), ["warn", "error"]);
  assert.equal(L.readLogs({ event: "location" }).length, 1, "an event prefix matches");
  assert.equal(L.readLogs({ siteId: "s1" }).length, 1);
  assert.equal(L.readLogs({ text: "A.TEST" }).length, 1);
  assert.match(L.formatEvent(all[2]), /ERROR site\.failed\s+\[eu s1\] a\.test failed\n {4}Error: boom/);
  const file = path.join(dataDir, "logs", `${new Date().toISOString().slice(0, 10)}.jsonl`);
  assert.ok(fs.existsSync(file));
  assert.ok(!fs.readFileSync(file, "utf8").includes("198.51.100.4"), "no full IP in the file");
});

test("old log files are deleted", () => {
  const dir = path.join(dataDir, "logs");
  fs.writeFileSync(path.join(dir, "2001-01-01.jsonl"), "{}\n");
  L.pruneLogs(30);
  assert.ok(!fs.existsSync(path.join(dir, "2001-01-01.jsonl")));
});

test("step timing: a failure says where it happened", async () => {
  const events: any[] = [];
  const log = L.createLogger({}, [(e) => events.push(e)]);
  const t = stepTracker(log);
  t.step("S0: loading start page");
  await new Promise((r) => setTimeout(r, 20));
  t.step("S1: reloading");
  assert.equal(t.last, "S1: reloading");
  assert.equal(t.slowest(1)[0].step, "S0: loading start page");
  assert.ok(t.slowest(1)[0].ms >= 15);
});

test("the diagnostics file has the run's events, location checks and failures by cause, and no secrets", () => {
  const log = L.logger.child({ runId: "r3", passId: "eu" });
  log.warn("location.check", "Location check: Could not determine location", { data: { ok: false, reason: "Could not determine location", ip: "203.0.113.9" } });
  log.error("site.failed", "x failed", { siteId: "a", data: { cause: "Timeout" } });
  log.error("site.failed", "y failed", { siteId: "b", data: { cause: "Timeout" } });
  const run = { id: "r3", passId: "eu", jurisdiction: "EU", startedAt: new Date().toISOString(), state: "paused", siteIds: ["a", "b", "c"], completed: [], failed: ["a", "b"], progress: [], log: ["line"], egress: { ip: "203.0.113.9", sources: [], checkedAt: "" } } as any;
  const d = buildDiagnostics(run);
  assert.deepEqual(d.summary.failuresByCause, [{ cause: "Timeout", count: 2, sites: ["a", "b"] }]);
  assert.equal(d.locationChecks.length, 1);
  assert.equal(d.summary.errors, 2);
  assert.deepEqual(d.runLog, ["line"]);
  assert.ok(d.environment.node.startsWith("v"));
  assert.ok(!JSON.stringify(d).includes("203.0.113.9"), "no full IP anywhere");
});

test("in AWS each event is one JSON line on stdout, and a failed location check keeps the alarm's phrase", () => {
  const out: string[] = [];
  const orig = { log: console.log, error: console.error };
  console.log = (l: string) => out.push(l); console.error = (l: string) => out.push(l);
  try {
    L.createLogger({ scanner: "eu" }, [L.stdoutSink]).error("location.check", "Location check FAILED: onetrust says US", { data: { ip: "203.0.113.7" } });
  } finally { Object.assign(console, orig); }
  assert.equal(out.length, 1);
  const e = JSON.parse(out[0]);
  assert.equal(e.level, "error");
  assert.equal(e.scanner, "eu");
  assert.equal(e.data.ip, "203.0.113.x");
  assert.ok(out[0].includes("Location check FAILED"), "the metric filter in infra/scanner-stack.ts matches this text");
});
