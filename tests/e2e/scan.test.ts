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
// Dead after 2 failures, with no minimum span, so the test needn't wait days.
process.env.DEAD_AFTER_FAILURES = "2";
process.env.DEAD_AFTER_DAYS = "0";

const { parseSitesCsv } = await import("../../scanner/sites");
const { scanSite } = await import("../../scanner/scan");
const { startPass } = await import("../../scanner/pass");
const { closeBrowser } = await import("../../scanner/browser");
const { pass } = await import("../../scanner/config");
const { loadLatest } = await import("../../scanner/store");

const csv = ["url,business_unit", `${fx.flaky.url("flaky.test")},Test`, ...["site-a", "site-b", "site-c", "site-d", "site-e", "site-f", "site-g", "site-h", "site-i", "site-k", "site-l", "site-m", "site-n", "site-o"].map((h) => `${fx.url(`${h}.test`)},Test`), "http://does-not-exist.invalid/,Test"].join("\n");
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

test("site-b: links work, banner is fair, choice can be changed", async () => {
  fx.geo.country = "DE"; fx.geo.state = "";
  const s = await scanSite(site("site-b"), pass("eu"), { runId: "t-eu-links" });
  const lc = s.scenarios[0].linkChecks ?? [];
  assert.ok(lc.some((l) => l.kind === "privacy" && l.ok && !l.unexpectedTarget), JSON.stringify(lc));
  assert.ok(lc.some((l) => l.kind === "dnss" && l.ok), JSON.stringify(lc));
  assert.ok(s.design?.accept && s.design.reject, JSON.stringify(s.design));
  assert.ok((s.scenarios.find((x) => x.scenario === "S2")!.links.withdraw ?? []).length > 0);
  const dark = ["ASYMMETRIC_CHOICE", "PRETICKED_CATEGORIES", "IMPLIED_CONSENT", "CLOSE_MEANS_ACCEPT", "COOKIE_WALL", "WITHDRAW_LINK_MISSING", "LINK_BROKEN", "LINK_TARGET_UNEXPECTED"];
  assert.deepEqual(s.findings.filter((f) => dark.includes(f.checkId)), []);
});

test("site-g: dark patterns and broken links", async () => {
  fx.geo.country = "DE"; fx.geo.state = "";
  const s = await scanSite(site("site-g"), pass("eu"), { runId: "t-eu-dark" });
  const f = ids(s);
  const all = f.join("\n") + "\n" + JSON.stringify(s.design, null, 1);
  assert.ok(f.includes("ASYMMETRIC_CHOICE:-"), all);
  const asym = s.findings.find((x) => x.checkId === "ASYMMETRIC_CHOICE")!;
  assert.ok((asym.evidence.reasons as string[]).length >= 2, JSON.stringify(asym.evidence));
  assert.ok(f.includes("PRETICKED_CATEGORIES:-"), all);
  assert.match(s.findings.find((x) => x.checkId === "PRETICKED_CATEGORIES")!.message, /Analytics.*Marketing/);
  const implied = s.findings.find((x) => x.checkId === "IMPLIED_CONSENT");
  assert.equal(implied?.subject, "-", all);
  assert.equal(implied?.confidence, "confirmed");
  assert.ok(f.includes("CLOSE_MEANS_ACCEPT:-"), all);
  assert.ok(f.includes("WITHDRAW_LINK_MISSING:-"), all);
  const broken = s.findings.filter((x) => x.checkId === "LINK_BROKEN");
  const privacy = broken.find((x) => x.subject.endsWith("/privacy-gone"));
  assert.equal(privacy?.severity, "medium", all);
  assert.equal(privacy?.confidence, "confirmed");
  const vendors = broken.find((x) => x.subject.endsWith("/vendors"));
  assert.equal(vendors?.severity, "low", all);
  assert.match(vendors!.message, /soft 404/);
  assert.ok(!broken.some((x) => x.subject.endsWith("/cookie-policy")), "working cookie policy link is fine");
  assert.ok(!f.includes("COOKIE_WALL:-"), "banner at the bottom doesn't block the page");
  assert.equal(s.status, "non-compliant");
});

test("site-h: cookie wall, soft-404 privacy link, unrelated cookie notice", async () => {
  fx.geo.country = "DE"; fx.geo.state = "";
  const s = await scanSite(site("site-h"), pass("eu"), { runId: "t-eu-dark" });
  const f = ids(s);
  const all = f.join("\n") + "\n" + JSON.stringify(s.design, null, 1);
  assert.ok(f.includes("COOKIE_WALL:-"), all);
  assert.equal(s.design?.scrollLocked, true);
  assert.ok(f.includes("NO_REJECT_FIRST_LAYER:-"), all);
  assert.ok(s.findings.some((x) => x.checkId === "LINK_BROKEN" && x.subject.endsWith("/privacy") && /soft 404/.test(x.message)), all);
  assert.ok(s.findings.some((x) => x.checkId === "LINK_TARGET_UNEXPECTED" && x.subject.endsWith("/info")), all);
  assert.ok(!f.includes("WITHDRAW_LINK_MISSING:-"), "footer has a cookie settings link");
  assert.ok(!f.includes("CLOSE_MEANS_ACCEPT:-") && !f.includes("IMPLIED_CONSENT:-"), all);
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

test("redirects: the chain is recorded, and a redirect to a dead page shows both", async () => {
  const { classifyScan } = await import("../../scanner/reachability");
  const i = await scanSite(site("site-i"), pass("eu"), { runId: "t-eu" });
  assert.equal(i.status, "not-live");
  assert.deepEqual(i.live.redirects?.map((h) => [new URL(h.url).hostname, h.status]), [["site-i.test", 301], ["product-i.test", 404]]);
  assert.match(i.live.reason!, /HTTP 404 on start page \(after redirect to http:\/\/product-i\.test:\d+\/en\/products-and-solutions\/product-i\)/);
  assert.deepEqual(classifyScan(i).tags.sort(), ["broken-redirect", "not-found", "redirects-away"]);

  const k = await scanSite(site("site-k"), pass("eu"), { runId: "t-eu" });
  assert.equal(k.status, "not-live");
  assert.equal(k.live.redirects?.length, 2, JSON.stringify(k.live));
  assert.equal(k.live.redirects![0].status, 302);
  assert.match(k.live.redirects![1].error!, /ERR_NAME_NOT_RESOLVED/);
  assert.deepEqual(classifyScan(k).tags.sort(), ["broken-redirect", "dns", "redirects-away"]);

  const l = await scanSite(site("site-l"), pass("eu"), { runId: "t-eu" });
  assert.notEqual(l.status, "not-live");
  assert.deepEqual(l.live.redirects?.map((h) => [new URL(h.url).pathname, h.status]), [["/", 301], ["/en/", 302], ["/en/home", 200]]);
  assert.equal(classifyScan(l).reachable, true, "a same-host redirect to a working page is fine");
});

test("a site that only redirects to another site is Redirected, not assessed; one with pages of its own is assessed on those", async () => {
  const { classifyScan } = await import("../../scanner/reachability");
  const m = await scanSite(site("site-m"), pass("eu"), { runId: "t-eu" });
  assert.equal(m.status, "redirected", JSON.stringify(m.findings, null, 1));
  assert.match(m.redirect!.to, /site-a\.test/);
  assert.equal(m.redirect!.ownStart, undefined);
  assert.deepEqual(m.findings.map((f) => f.checkId), ["REDIRECTS_OFF_SITE"], "the target's trackers don't count here");
  assert.equal(m.scenarios.length, 1, "no further scenarios on the target");
  assert.ok(classifyScan(m).tags.includes("redirects-away"));

  const n = await scanSite(site("site-n"), pass("eu"), { runId: "t-eu" });
  assert.match(n.redirect!.ownStart!, /site-n\.test:\d+\/login$/);
  assert.notEqual(n.status, "redirected");
  assert.ok(n.scenarios.length >= 3, "all scenarios ran");
  for (const sc of n.scenarios) assert.ok(sc.pages.every((p) => new URL(p).hostname === "site-n.test"), `${sc.scenario}: ${sc.pages}`);
  assert.ok(!n.findings.some((f) => f.subject === "_ga" || f.subject === "Test Ads"), "site-a's trackers aren't counted");
  assert.ok(n.findings.some((f) => f.checkId === "REDIRECTS_OFF_SITE" && /own pages/.test(f.message)));
  assert.equal(classifyScan(n).reachable, true, "assessed on its own pages");

  // Apex → www: Redirected, with a host-switch note (not a failure).
  const o = await scanSite(sites.find((s) => s.host.startsWith("site-o"))!, pass("eu"), { runId: "t-eu" });
  assert.equal(o.status, "redirected");
  assert.equal(o.redirect?.sameDomain, true);
  const sw = o.findings.find((f) => f.checkId === "HOST_SWITCH");
  assert.ok(sw && sw.severity === "info", JSON.stringify(o.findings));
  assert.match(sw!.message, /banner set up for site-o\.test.* may not show/);
  assert.ok(!m.findings.some((f) => f.checkId === "HOST_SWITCH"), "a different domain is a plain redirect");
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

test("dead sites: the quick check skips a site that refuses connections, it is marked dead, then a recheck brings it back", async () => {
  const health = await import("../../scanner/health");
  const { checkSites, recheckSite } = await import("../../scanner/quickcheck");
  const flaky = site("flaky");
  fx.geo.country = "DE"; fx.geo.state = "";
  await fx.flaky.set("down");

  const r1 = await startPass({ passId: "eu", sites: [flaky, site("site-b")] }).done;
  assert.equal(r1.state, "done", r1.log.join("\n"));
  assert.ok(r1.log.some((l) => /\[quick check\] .*flaky\.test.* skipped: .*connection refused/.test(l)), r1.log.join("\n"));
  const skipped = loadLatest().find((s) => s.siteId === flaky.id && s.jurisdiction === "EU")!;
  assert.equal(skipped.runId, r1.id);
  assert.equal(skipped.status, "not-live");
  assert.equal(skipped.quickCheck?.failure, "refused");
  assert.equal(skipped.scenarios.length, 0, "no browser scan");
  assert.equal(health.getHealth(flaky.id).state, "failing");
  assert.equal(health.getHealth(site("site-b").id).state, "active");

  const r2 = await startPass({ passId: "eu", sites: [flaky] }).done;
  assert.ok(r2.log.some((l) => /marked dead/.test(l)), r2.log.join("\n"));
  assert.equal(health.getHealth(flaky.id).state, "dead");
  const { buildUnreachable } = await import("../../scanner/reachability");
  const row = buildUnreachable([flaky], loadLatest(), [], health.loadHealth()).rows[0];
  assert.ok(row.tags.includes("marked-dead") && row.tags.includes("quick-check") && row.tags.includes("connection"), row.tags.join());
  assert.equal(row.health?.state, "dead");

  const r3 = await startPass({ passId: "eu", sites: [flaky] }).done;
  assert.deepEqual(r3.siteIds, [], "passes skip dead sites");
  assert.ok(r3.log.some((l) => /Skipped 1 site\(s\) marked dead/.test(l)));

  // Still down: the recheck says so and the site stays dead.
  const still = await recheckSite(flaky);
  assert.equal(still.back, false);
  assert.equal(still.health.state, "dead");

  // Answers, but with a parked page: the browser load catches it.
  await fx.flaky.set("parked");
  const parked = await recheckSite(flaky);
  assert.equal(parked.back, false, parked.detail);
  assert.match(parked.detail, /Parked/);
  assert.equal(parked.health.state, "dead");

  // Back for real: "Recheck dead sites" restores it.
  await fx.flaky.set("up");
  const rows = await checkSites([flaky], "dead");
  assert.equal(rows[0].result, "back", rows[0].detail);
  assert.equal(health.getHealth(flaky.id).state, "active");

  // Marked dead by hand: a recheck that finds it working leaves it dead; Bring back restores it.
  health.setManual(flaky.id, "mark-dead", "retired");
  const manual = await recheckSite(flaky);
  assert.equal(manual.back, true);
  assert.equal(manual.restored, false);
  assert.equal(manual.health.state, "dead");
  assert.equal(health.setManual(flaky.id, "restore").state, "active");

  // The quick check on its own (the "Check reachability" button) counts refused as a failure.
  await fx.flaky.set("down");
  const quick = await checkSites([flaky, site("site-b")], "active");
  assert.deepEqual(quick.map((r) => [r.siteId === flaky.id ? "flaky" : "b", r.result]).sort(), [["b", "answers"], ["flaky", "down"]]);
  assert.equal(health.getHealth(flaky.id).state, "failing");
  await fx.flaky.set("up");
});
