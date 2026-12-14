// End-to-end: real Chromium against local fixture sites (no internet needed).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startFixtures, OT_RULES, type Fixture } from "../fixtures/server";

const fx: Fixture = await startFixtures();
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-e2e-"));
process.env.CHROMIUM_EXTRA_ARGS = "--host-resolver-rules=MAP *.test 127.0.0.1 --no-proxy-server";
process.env.OT_CDN_HOSTS = "cdn.cookielaw.test";
process.env.OT_GEO_HOSTS = "geolocation.onetrust.test";
process.env.TRACKER_HOSTS_EXTRA = "tracker.test/fbq.js=Test Ads:marketing,tracker.test=Test Analytics:analytics,ads.test=Test Ads:marketing";
process.env.EGRESS_SERVICES = `onetrust=http://127.0.0.1:${fx.port}/egress/otgeo,ipinfo=http://127.0.0.1:${fx.port}/egress/ipinfo`;
process.env.SETTLE_MS = "1200";
process.env.MAX_PAGES = "4";

const { parseSitesCsv } = await import("../../scanner/sites");
const { scanSite } = await import("../../scanner/scan");
const { startPass } = await import("../../scanner/pass");
const { closeBrowser } = await import("../../scanner/browser");
const { pass } = await import("../../scanner/config");
const { loadLatest } = await import("../../scanner/store");

const csv = ["url,business_unit", ...["site-a", "site-b", "site-c", "site-d", "site-e", "site-f"].map((h) => `${fx.url(`${h}.test`)},Test`), "http://does-not-exist.invalid/,Test"].join("\n");
const { sites } = parseSitesCsv(csv);
const site = (h: string) => sites.find((s) => s.host.startsWith(h))!;
const ids = (scan: { findings: { checkId: string; subject: string }[] }) => scan.findings.map((f) => `${f.checkId}:${f.subject}`);

before(() => { /* fixtures started above */ });
after(async () => { await closeBrowser(); await fx.close(); });

test("site-a (no banner, trackers) in the EU is non-compliant", async () => {
  const s = await scanSite(site("site-a"), pass("eu"), { runId: "t-eu" });
  const f = ids(s);
  assert.equal(s.status, "non-compliant", JSON.stringify(s.findings, null, 1));
  assert.ok(f.includes("BANNER_MISSING:-"));
  assert.ok(f.includes("PRECONSENT_NONESSENTIAL_COOKIE:_ga"));
  assert.ok(f.includes("PRECONSENT_NONESSENTIAL_COOKIE:_fbp"));
  assert.ok(f.includes("PRECONSENT_TRACKER_REQUEST:Test Ads"));
  assert.ok(f.includes("CONSENT_MODE_DEFAULT_GRANTED:Google"));
  const s0 = s.scenarios[0];
  assert.ok(s0.pages.length >= 3 && s0.pages.length <= 4, `pages: ${s0.pages}`);
  assert.ok(s0.pages.every((p) => p.includes("site-a.test")), "stays on host");
  assert.ok(s0.cookies.every((c) => !("value" in c)), "no raw cookie values");
  assert.ok(s0.storageKeys.some((k) => k.local.includes("ab_bucket")), "in-page helpers run (storage keys captured)");
  assert.ok(s0.links.privacy.length > 0, "privacy link found");
  assert.ok(s0.screenshots.length >= 1);
  assert.ok(fs.existsSync(path.join(process.env.DATA_DIR!, "evidence", s0.screenshots[0])));
});

test("site-b (good banner) in the EU is compliant", async () => {
  const s = await scanSite(site("site-b"), pass("eu"), { runId: "t-eu" });
  assert.equal(s.cmpVendor, "generic");
  const s1 = s.scenarios.find((x) => x.scenario === "S1")!;
  assert.equal(s1.cmp.clicked, "reject", JSON.stringify(s1.cmp));
  assert.match(s1.cmp.rejectMethod!, /^first-layer/);
  assert.equal(s1.cmp.bannerReappearedAfterReload, false);
  const s2 = s.scenarios.find((x) => x.scenario === "S2")!;
  assert.equal(s2.cmp.clicked, "accept");
  assert.ok(s2.cookies.some((c) => c.name === "_ga"), "accept loads trackers");
  const bad = s.findings.filter((f) => ["high", "medium", "critical"].includes(f.severity));
  assert.deepEqual(bad, [], JSON.stringify(bad, null, 1));
  assert.equal(s.status, "compliant");
});

test("site-c (reject ignored) in the EU: after-reject findings", async () => {
  const s = await scanSite(site("site-c"), pass("eu"), { runId: "t-eu" });
  const f = ids(s);
  assert.ok(f.includes("COOKIE_AFTER_REJECT:_ga"), f.join("\n"));
  assert.ok(f.includes("TRACKER_AFTER_REJECT:Test Ads"));
  assert.ok(f.includes("REJECT_NOT_PERSISTED:-"));
  assert.ok(!f.includes("PRECONSENT_NONESSENTIAL_COOKIE:_ga"));
  assert.equal(s.status, "non-compliant");
});

test("site-d (OneTrust) EU via geo override check, Texas real geo", async () => {
  fx.geo.country = "DE"; fx.geo.state = "";
  const eu = await scanSite(site("site-d"), pass("eu"), { runId: "t-eu" });
  const s0 = eu.scenarios[0];
  assert.equal(eu.cmpVendor, "onetrust");
  assert.equal(s0.cmp.onetrust?.ruleId, OT_RULES.EU);
  assert.equal(s0.cmp.onetrust?.ruleType, "GDPR");
  assert.equal(eu.overrideCheck?.ruleId, OT_RULES.EU, "override for EU picks the EU rule");
  const f = ids(eu);
  assert.ok(f.includes("ONETRUST_GROUP_NOT_ENFORCED:lang_pref"), f.join("\n"));
  assert.ok(f.includes("COOKIE_NOT_IN_ONETRUST:mystery_id"));
  assert.ok(!f.includes("GEO_RULE_MISMATCH:EU GDPR"));
  assert.ok(!f.some((x) => x.startsWith("PRECONSENT_NONESSENTIAL_COOKIE")), "OneTrust blocks _ga before consent");
  const s1 = eu.scenarios.find((x) => x.scenario === "S1")!;
  assert.match(s1.cmp.rejectMethod!, /onetrust-reject-all-handler/);
  assert.deepEqual(s1.cmp.onetrust?.consentGroups, { C0001: "1", C0002: "0", C0003: "0", C0004: "0" });
  assert.ok(!s1.cookies.some((c) => c.name === "_ga"));
  const s2 = eu.scenarios.find((x) => x.scenario === "S2")!;
  assert.equal(s2.cookies.find((c) => c.name === "_ga")?.otCategory, "C0002");
  assert.equal(s2.cookies.find((c) => c.name === "_fbp")?.otCategory, "C0004");

  // Texas: real geo says US-TX → the default GENERIC rule. Texas is a reference jurisdiction.
  fx.geo.country = "US"; fx.geo.state = "TX";
  const tx = await scanSite(site("site-d"), pass("texas"), { runId: "t-tx" });
  assert.equal(tx.scenarios[0].cmp.onetrust?.ruleId, OT_RULES.DEFAULT);
  assert.equal(tx.status, "reference");
  assert.ok(tx.scenarios.some((x) => x.scenario === "S3"));
});

test("site-d California: GPC turns off targeting", async () => {
  fx.geo.country = "US"; fx.geo.state = "CA";
  const ca = await scanSite(site("site-d"), pass("california"), { runId: "t-ca" });
  assert.equal(ca.scenarios[0].cmp.onetrust?.ruleId, OT_RULES.US);
  const s3 = ca.scenarios.find((x) => x.scenario === "S3")!;
  assert.ok(!s3.cookies.some((c) => c.name === "_fbp"), "GPC stops the ads cookie");
  assert.ok(s3.cookies.some((c) => c.name === "_ga"), "analytics may run under opt-out");
  assert.ok(!ids(ca).some((x) => x.startsWith("GPC_NOT_HONORED")), ids(ca).join("\n"));
  // lang_pref is re-set with the same value after opt-out: caught by its refreshed expiry.
  assert.ok(ca.findings.some((f) => f.checkId === "ONETRUST_GROUP_NOT_ENFORCED" && f.subject === "lang_pref" && f.scenario === "S1"), ids(ca).join("\n"));
});

test("blocked and not-live sites", async () => {
  const e = await scanSite(site("site-e"), pass("eu"), { runId: "t-eu" });
  assert.equal(e.status, "not-testable");
  assert.ok(ids(e).some((x) => x.startsWith("SCAN_BLOCKED")));
  assert.equal(e.scenarios.length, 1, "stops after the blocked start page");
  const f = await scanSite(site("site-f"), pass("eu"), { runId: "t-eu" });
  assert.equal(f.status, "not-live");
  const nx = await scanSite(site("does-not-exist"), pass("eu"), { runId: "t-eu" });
  assert.equal(nx.status, "not-live");
  assert.match(nx.live.reason!, /ERR_NAME_NOT_RESOLVED/);
});

test("a pass pauses when the location is wrong, then resumes", async () => {
  fx.geo.country = "US"; fx.geo.state = "TX";
  const h = startPass({ passId: "eu", sites: [site("site-a"), site("site-b")] });
  const r = await h.done;
  assert.equal(r.state, "paused");
  assert.match(r.pauseReason!, /needs one of/);
  fx.geo.country = "DE"; fx.geo.state = "";
  const h2 = startPass({ passId: "eu", sites: [site("site-a"), site("site-b")], resumeRunId: r.id, concurrency: 2 });
  const r2 = await h2.done;
  assert.equal(r2.state, "done", r2.log.join("\n"));
  assert.equal(r2.completed.length, 2);
  assert.ok(loadLatest().some((s) => s.runId === r.id && s.jurisdiction === "EU"));
});
