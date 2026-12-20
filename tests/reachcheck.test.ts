// Reachability check: choosing sites, and what results do to site health.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-reach-"));
process.env.OFFLINE_AFTER_FAILURES = "3";
process.env.DEAD_AFTER_FAILURES = "5";
const h = await import("../scanner/health");
const rc = await import("../scanner/reachcheck");
import type { ReachCheck } from "../scanner/reachcheck";

const site = (n: string, owned = true) => ({ id: `s-${n}`, url: `https://${n}.test/`, host: `${n}.test`, name: n, businessUnit: "", ownerNames: [], trimbleOwned: owned }) as any;
const all = [site("a"), site("b"), site("c"), site("d"), site("ext", false)];
const health = {
  "s-b": { ...h.newHealth("s-b"), state: "failing", failures: 3 },
  "s-c": { ...h.newHealth("s-c"), state: "dead", failures: 5, deadBy: "rule" },
  "s-d": { ...h.newHealth("s-d"), state: "failing", failures: 1 },
} as any;

test("presets pick company-owned sites by health", () => {
  const ids = (f: any) => rc.selectSites({ filter: f }, all, health).sites.map((s) => s.id).sort();
  assert.deepEqual(ids("all"), ["s-a", "s-b", "s-c", "s-d"]);
  assert.deepEqual(ids("offline"), ["s-b", "s-c"], "offline: 3+ failures in a row, dead included");
  assert.deepEqual(ids("dead"), ["s-c"]);
  assert.deepEqual(ids("online"), ["s-a", "s-d"]);
  assert.deepEqual(rc.selectionCounts(all, health), { all: 4, online: 2, offline: 2, dead: 1, new: 0 });
});

test("one site, chosen ids, and a pasted list (matched to the list, or checked ad hoc)", () => {
  const one = rc.selectSites({ siteIds: ["s-a"] }, all, health);
  assert.deepEqual(one.sites.map((s) => s.id), ["s-a"]);
  assert.equal(one.label, "https://a.test/");
  const pasted = rc.selectSites({ list: ["b.test", "https://c.test/", "s-d", "new.test/path", "not a host", "typo"] }, all, health);
  assert.deepEqual(pasted.sites.map((s) => s.id), ["s-b", "s-c", "s-d", "adhoc-new-test"]);
  const adhoc = pasted.sites.at(-1)!;
  assert.equal(adhoc.inList, false);
  assert.equal(adhoc.url, "https://new.test/path");
  assert.deepEqual(pasted.unknown, ["not a host", "typo"]);
  const both = rc.selectSites({ filter: "dead", list: ["c.test", "a.test"] }, all, health);
  assert.deepEqual(both.sites.map((s) => s.id).sort(), ["s-a", "s-c"], "no duplicates");
  assert.match(both.label, /dead sites \+ 2 pasted/);
  assert.equal(rc.selectSites({ siteIds: ["nope"] }, all, health).unknown[0], "nope");
});

const result = (siteId: string, verdict: ReachCheck["verdict"], confirmed = true): ReachCheck => ({
  siteId, url: `https://${siteId}.test/`, host: `${siteId}.test`, inList: true, at: new Date().toISOString(), ms: 1,
  verdict, tags: verdict === "down" ? ["dns"] : verdict === "redirected" ? ["redirects-away"] : [], detail: verdict, confirmed, probe: { state: verdict === "down" ? "error" : "live", detail: "x" },
});

test("recording: down counts toward offline and dead, a confirmed answer brings a site back", () => {
  let r: ReachCheck | undefined;
  for (let i = 1; i <= 3; i++) r = rc.recordCheck(result("flaky", "down"));
  assert.equal(r!.failures, 3);
  assert.equal(r!.online, false);
  assert.match(r!.change!, /^now offline/);
  r = rc.recordCheck(result("flaky", "live", false));
  assert.equal(r.online, false, "an unconfirmed answer (plain request only) moves nothing");
  r = rc.recordCheck(result("flaky", "error"));
  assert.equal(r.failures, 3, "a checker error counts nothing");
  r = rc.recordCheck(result("flaky", "blocked"));
  assert.equal(r.online, true);
  assert.equal(r.change, "back online");
  assert.equal(h.getHealth("flaky").events.at(-1)!.source, "check");

  for (let i = 0; i < 5; i++) r = rc.recordCheck(result("gone", "down"));
  assert.equal(r!.state, "dead");
  assert.match(r!.change!, /^marked dead/);
  r = rc.recordCheck(result("gone", "live"));
  assert.equal(r.state, "active");
  assert.match(r.change!, /^back: restored/);

  // Redirected with no pages of its own: nothing to assess, so it counts like down.
  for (let i = 1; i <= 3; i++) r = rc.recordCheck(result("hop", "redirected"));
  assert.equal(r!.failures, 3);
  assert.equal(r!.online, false);
  for (let i = 4; i <= 5; i++) r = rc.recordCheck(result("hop", "redirected"));
  assert.equal(r!.state, "dead", "dead at the failure limit, so passes skip it");
  assert.equal(rc.healthEventFor(result("hop", "redirected")).outcome, "fail");
  assert.equal(rc.healthEventFor(result("hop", "redirected", false)).outcome, "neutral", "a plain request alone can't tell whether the host has pages of its own");

  h.setManual("retired", "mark-dead", "retired");
  r = rc.recordCheck(result("retired", "live"));
  assert.equal(r.state, "dead");
  assert.match(r.change!, /Bring back/);
});

test("checkReachability records only sites in the list, unless told not to record", async () => {
  const fetch = async () => { throw Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } }); };
  const sites = [site("x"), { ...site("y"), inList: false }];
  const seen: string[] = [];
  const out = await rc.checkReachability(sites, { fetch, onResult: (c, d, t) => seen.push(`${c.siteId} ${d}/${t}`) });
  assert.deepEqual(out.map((c) => c.verdict), ["down", "down"]);
  assert.equal(seen.length, 2);
  assert.equal(h.getHealth("s-x").failures, 1);
  assert.equal(h.getHealth("s-y").events.length, 0);
  assert.equal(out.find((c) => c.siteId === "s-y")!.inList, false);
  await rc.checkReachability([site("x")], { fetch, record: false });
  assert.equal(h.getHealth("s-x").failures, 1);
});
