// Site health (dead-site lifecycle) and the reachability check.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-health-"));
const h = await import("../scanner/health");
const { probeUrl, resolverRules } = await import("../scanner/probe");
const rc = await import("../scanner/reachcheck");
const { buildUnreachable } = await import("../scanner/reachability");
import type { SiteScan } from "../scanner/types";
import type { HealthEvent, HealthSource } from "../scanner/health";

const rules = { failures: 3 };
const fail = (at: string, tags = ["dns"] as HealthEvent["tags"]): HealthEvent => ({ at, source: "scan", outcome: "fail", tags, detail: "name does not resolve" });
const ok = (at: string, source: HealthSource = "scan"): HealthEvent => ({ at, source, outcome: "ok", tags: [] });
const run = (events: HealthEvent[], start = h.newHealth("s")) => events.reduce((x, e) => h.applyEvent(x, e, rules), start);

test("two failures: failing; the third in a row marks it dead, even on the same day", () => {
  const two = run([fail("2026-12-01T08:00:00Z"), fail("2026-12-01T09:00:00Z")]);
  assert.equal(two.state, "failing");
  assert.equal(two.failures, 2);
  const x = h.applyEvent(two, fail("2026-12-01T10:00:00Z"), rules);
  assert.equal(x.state, "dead");
  assert.equal(x.failures, 3);
  assert.equal(x.deadBy, "auto");
  assert.equal(x.deadSince, "2026-12-01T10:00:00Z");
  assert.match(x.deadReason!, /3 failed scans\/checks in a row since 2026-12-01/);
  const more = h.applyEvent(x, fail("2026-12-02T10:00:00Z"), rules);
  assert.equal(more.state, "dead");
  assert.equal(more.deadSince, "2026-12-01T10:00:00Z", "more failures keep it dead, from the first time");
  const y = h.applyEvent(more, ok("2026-12-04T08:00:00Z", "check"), rules);
  assert.equal(y.state, "active");
  assert.equal(y.failures, 0);
  assert.equal(y.restoredAt, "2026-12-04T08:00:00Z");
});

test("records over the limit from before the rule changed are dead when read", () => {
  // Stored by the old rule (3 failures over 2+ days): 5 failures in a row, still "failing".
  const old = { ...run([fail("2026-12-01T08:00:00Z"), fail("2026-12-01T09:00:00Z")]), state: "failing" as const, failures: 5, lastFailureAt: "2026-12-01T12:00:00Z" };
  const x = h.applyRules(old, rules);
  assert.equal(x.state, "dead");
  assert.equal(x.deadSince, "2026-12-01T12:00:00Z");
  assert.match(x.deadReason!, /5 failed scans\/checks in a row/);
  assert.equal(h.applyRules({ ...old, failures: 2 }, rules).state, "failing");
  const manual = h.applyManual(h.newHealth("s"), "mark-dead", "retired");
  assert.equal(h.applyRules(manual, rules), manual, "dead records are left alone");
});

test("a success in between resets the count (reachable from another location means not dead)", () => {
  const x = run([fail("2026-12-01T08:00:00Z"), fail("2026-12-02T08:00:00Z"), ok("2026-12-02T09:00:00Z"), fail("2026-12-04T08:00:00Z")]);
  assert.equal(x.state, "failing");
  assert.equal(x.failures, 1);
  assert.equal(x.firstFailureAt, "2026-12-04T08:00:00Z");
});

test("neutral events change nothing; marked dead by hand stays dead until brought back", () => {
  const n: HealthEvent = { at: "2026-12-01T08:00:00Z", source: "scan", outcome: "neutral", tags: ["scan-error"] };
  assert.equal(run([fail("2026-12-01T07:00:00Z"), n]).failures, 1);
  const m = h.applyManual(h.newHealth("s"), "mark-dead", "retired", "2026-12-01T08:00:00Z");
  assert.equal(m.state, "dead");
  assert.equal(m.deadBy, "manual");
  assert.equal(h.applyEvent(m, ok("2026-12-02T08:00:00Z", "check"), rules).state, "dead");
  const back = h.applyManual(m, "restore", undefined, "2026-12-03T08:00:00Z");
  assert.equal(back.state, "active");
  assert.equal(back.deadReason, undefined);
});

const scan = (live: SiteScan["live"], extra: Partial<SiteScan> = {}): SiteScan => ({
  runId: "r", siteId: "s", siteUrl: "https://a.example.com/", jurisdiction: "EU", passId: "eu", geoMethod: "vpn", live,
  scenarios: [], findings: [], status: "unknown", cmpVendor: "none", startedAt: "2026-12-01T00:00:00Z", finishedAt: "2026-12-01T00:01:00Z", ruleSetVersion: "x", ...extra,
});

test("what a scan counts as: dead/offline fail, bot walls and sign-in answer, scanner errors are neutral", () => {
  assert.equal(h.eventForScan(scan({ live: false, reason: "ERR_NAME_NOT_RESOLVED" })).outcome, "fail");
  assert.equal(h.eventForScan(scan({ live: false, reason: "Parked domain" })).outcome, "fail");
  assert.equal(h.eventForScan(scan({ live: true })).outcome, "ok");
  const blocked = (kind: string, detail: string) => scan({ live: true }, { scenarios: [{ scenario: "S0", blocked: { kind, detail } } as any] });
  assert.equal(h.eventForScan(blocked("challenge", "Cloudflare challenge")).outcome, "ok");
  assert.equal(h.eventForScan(blocked("denied", "Sign-in required (401)")).outcome, "ok");
  assert.equal(h.eventForScan(blocked("error", "HTTP 503")).outcome, "fail");
  assert.equal(h.eventForScan(scan({ live: true }, { error: "page.evaluate: Target closed" })).outcome, "neutral");
  assert.equal(h.eventForScan(scan({ live: false, reason: "Quick check: connection refused" }, { quickCheck: { detail: "x", failure: "refused" } })).source, "check");
  // A start page that redirects to another site: a failure when the host has no pages of its own,
  // an answer when it does (they were scanned instead).
  const hops = [{ url: "https://a.example.com/", status: 301 }, { url: "https://other.example.org/" }];
  const away = scan({ live: true, redirects: hops }, { redirect: { to: "https://other.example.org/", from: "a.example.com", sameDomain: false } });
  assert.equal(h.eventForScan(away).outcome, "fail");
  assert.deepEqual(h.eventForScan(away).tags, ["redirects-away"]);
  const own = scan({ live: true, redirects: hops }, { redirect: { to: "https://other.example.org/", from: "a.example.com", sameDomain: false, ownStart: "https://a.example.com/login" } });
  assert.equal(h.eventForScan(own).outcome, "ok");
});

test("health is stored per site and dead sites show in the Unreachable report even with clean scans", () => {
  h.setManual("site-x", "mark-dead", "retired");
  assert.equal(h.getHealth("site-x").state, "dead");
  assert.ok(h.deadSiteIds().has("site-x"));
  const site = { id: "site-x", url: "https://x.example.com/", host: "x.example.com", name: "X", businessUnit: "", ownerNames: [] } as any;
  const rep = buildUnreachable([site], [scan({ live: true }, { siteId: "site-x" })], [], h.loadHealth());
  assert.equal(rep.rows.length, 1);
  assert.deepEqual(rep.rows[0].tags, ["marked-dead"]);
  assert.match(rep.rows[0].reason, /Marked dead by hand: retired/);
  h.setManual("site-x", "restore");
  assert.equal(buildUnreachable([site], [scan({ live: true }, { siteId: "site-x" })], [], h.loadHealth()).rows.length, 0);
});

// Fake network for the probe.
type Route = { status: number; location?: string; type?: string } | "dns" | "refused" | "reset";
const fake = (routes: Record<string, Route>) => async (url: string) => {
  const r = routes[url] ?? "refused";
  if (r === "dns") throw Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } });
  if (r === "refused") throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  if (r === "reset") throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } });
  return { status: r.status, headers: { get: (n: string) => (n === "location" ? r.location ?? null : n === "content-type" ? r.type ?? "text/html" : null) } };
};

test("reachability check without a browser: no DNS and refused are confirmed down, the rest is left unconfirmed", async () => {
  const site = (url: string) => ({ id: new URL(url).host, url, host: new URL(url).host, name: "", businessUnit: "", ownerNames: [], trimbleOwned: true }) as any;
  const check = (url: string, routes: Record<string, Route>) => rc.checkSite(site(url), { browser: false, fetch: fake(routes) });

  const dns = await check("https://gone.example.com/", { "https://gone.example.com/": "dns" });
  assert.equal(dns.probe.failure, "dns");
  assert.equal(dns.verdict, "down");
  assert.equal(dns.confirmed, true);
  assert.deepEqual(dns.tags, ["dns"]);
  assert.equal(rc.healthEventFor(dns).outcome, "fail");

  const refused = await check("https://off.example.com/", {});
  assert.equal(refused.verdict, "down");
  assert.equal(refused.confirmed, true);
  assert.match(refused.detail, /HTTPS: connection refused; HTTP: connection refused/);

  const httpOnly = await check("https://old.example.com/shop/", { "http://old.example.com/shop/": { status: 200 } });
  assert.equal(httpOnly.verdict, "live");
  assert.equal(httpOnly.confirmed, false);
  assert.equal(rc.healthEventFor(httpOnly).outcome, "neutral", "an answer to a plain request alone does not bring a site back");

  const reset = await check("https://waf.example.com/", { "https://waf.example.com/": "reset", "http://waf.example.com/": "refused" });
  assert.equal(reset.verdict, "down");
  assert.equal(reset.confirmed, false);
  assert.equal(rc.healthEventFor(reset).outcome, "neutral", "a reset may be a firewall turning away plain requests: it counts nothing");

  const notFound = await check("https://a.example.com/", { "https://a.example.com/": { status: 404 } });
  assert.equal(notFound.verdict, "down");
  assert.deepEqual(notFound.tags, ["not-found"]);

  const wall = await check("https://w.example.com/", { "https://w.example.com/": { status: 403 } });
  assert.equal(wall.verdict, "blocked");
  const signIn = await check("https://s.example.com/", { "https://s.example.com/": { status: 401 } });
  assert.deepEqual(signIn.tags, ["sign-in"]);

  const away = await check("https://moved.example.com/", { "https://moved.example.com/": { status: 301, location: "https://other.test/" }, "https://other.test/": { status: 200 } });
  assert.equal(away.verdict, "redirected");
  assert.equal(away.finalUrl, "https://other.test/");
});

test("resolver rules from the browser args apply to the probe", () => {
  const r = resolverRules(["--host-resolver-rules=MAP *.test 127.0.0.1", "--no-proxy-server"]);
  assert.equal(r.length, 1);
  assert.ok(r[0].pattern.test("site-a.test"));
  assert.ok(!r[0].pattern.test("site-a.test.example.com"));
  assert.equal(r[0].target, "127.0.0.1");
  assert.deepEqual(resolverRules([]), []);
});

test("offline: 3 failed scans or checks in a row (the default), or dead; one success brings it back", () => {
  assert.equal(h.isOffline(undefined), false);
  assert.equal(h.isOffline({ state: "failing", failures: 2 }), false);
  assert.equal(h.isOffline({ state: "failing", failures: 3 }), true);
  assert.equal(h.isOffline({ state: "dead", failures: 0 }), true, "dead by hand is offline too");
  assert.equal(h.isOffline({ state: "active", failures: 0 }), false);
  assert.equal(h.isOffline({ state: "failing", failures: 2 }, 2), true);
  assert.equal(h.healthRules().offline, 3);
});

test("stored records over the limit read as dead, and start-up saves them that way", () => {
  const f = path.join(process.env.DATA_DIR!, "sites", "health.json");
  const all = h.loadHealth();
  all["old-five"] = { siteId: "old-five", state: "failing", failures: 5, firstFailureAt: "2026-12-01T08:00:00Z", lastFailureAt: "2026-12-01T12:00:00Z", events: [fail("2026-12-01T12:00:00Z")] };
  all["old-one"] = { siteId: "old-one", state: "failing", failures: 1, events: [] };
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(all));
  assert.equal(h.getHealth("old-five").state, "dead", "read through the current rule");
  assert.ok(h.deadSiteIds().has("old-five"));
  assert.deepEqual(h.reapplyRules(), [{ siteId: "old-five", failures: 5 }]);
  assert.equal(JSON.parse(fs.readFileSync(f, "utf8"))["old-five"].state, "dead", "saved");
  assert.equal(h.getHealth("old-one").state, "failing");
  assert.deepEqual(h.reapplyRules(), [], "nothing left to change");
});

test("the Unreachable report shows failed scans: in a row and among the recent ones; sortable", async () => {
  const { queryUnreachable } = await import("../scanner/lists");
  const mk = (id: string) => ({ id, url: `https://${id}.example.com/`, host: `${id}.example.com`, name: id, businessUnit: "", ownerNames: [], trimbleOwned: true }) as any;
  const two = run([fail("2026-12-01T08:00:00Z"), ok("2026-12-01T09:00:00Z"), fail("2026-12-02T08:00:00Z"), fail("2026-12-03T08:00:00Z")]);
  const one = run([fail("2026-12-03T08:00:00Z")]);
  const down = (siteId: string) => scan({ live: false, reason: "name does not resolve" }, { siteId });
  const rep = buildUnreachable([mk("two"), mk("one")], [down("two"), down("one")], [], { two, one });
  const row = rep.rows.find((r) => r.siteId === "two")!;
  assert.equal(row.health!.failures, 2);
  assert.equal(row.health!.failedTotal, 3);
  assert.equal(row.health!.recorded, 4);
  const sorted = queryUnreachable(rep.rows, { sort: "failures", dir: "1" } as any).filtered.map((r) => r.siteId);
  assert.deepEqual(sorted, ["two", "one"], "most failures in a row first");
});
