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
process.env.IP_ECHO_URL = ""; // offline: no public IP echo in tests
process.env.SETTLE_MS = "1200";
process.env.MAX_PAGES = "4";
// Dead after 2 failures, with no minimum span, so the test needn't wait days.
process.env.DEAD_AFTER_FAILURES = "2";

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

test("site-d (OneTrust) EU via geo override check, US baseline real geo", async () => {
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

  // US baseline: real geo says a US state other than California → the default GENERIC rule. It is a reference jurisdiction.
  fx.geo.country = "US"; fx.geo.state = "TX";
  const tx = await scanSite(site("site-d"), pass("us"), { runId: "t-us" });
  assert.equal(tx.jurisdiction, "US");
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

  // The structured log has the whole story: the failed and passed location checks with each
  // service's answer, each site's start and result with timings, and the pause and the end.
  const { readLogs } = await import("../../scanner/log");
  const ev = readLogs({ runId: r.id });
  const checks = ev.filter((e) => e.event === "location.check");
  assert.equal(checks[0].level, "warn");
  assert.deepEqual((checks[0].data!.services as any[]).map((x) => x.country), ["US", "US"]);
  assert.ok((checks[0].data!.services as any[]).every((x) => typeof x.ms === "number" && x.attempts === 1));
  assert.ok(checks.some((e) => e.level === "info" && e.data!.ok === true));
  assert.ok(ev.some((e) => e.event === "run.pause" && e.data!.why === "location"));
  assert.ok(ev.some((e) => e.event === "run.start") && ev.some((e) => e.event === "run.resume"));
  const done = ev.filter((e) => e.event === "site.done");
  assert.deepEqual(done.map((e) => e.siteId).sort(), [site("site-a").id, site("site-b").id].sort());
  assert.ok(done.every((e) => typeof e.ms === "number" && Array.isArray(e.data!.scenarios)));
  assert.ok(ev.some((e) => e.event === "run.done"));
  assert.ok(r2.log.some((l) => /WARN Location check: .*needs one of/.test(l)), "the run's own log marks the warning");
});

test("reachability: a site that only redirects counts as a failure and becomes dead; one with pages of its own is live", async () => {
  const health = await import("../../scanner/health");
  const { checkReachability } = await import("../../scanner/reachcheck");
  fx.geo.country = "DE"; fx.geo.state = "";
  const [m, n] = await checkReachability([site("site-m"), site("site-n")]);
  assert.equal(m.verdict, "redirected", m.detail);
  assert.match(m.detail, /no pages of its own/);
  assert.equal(m.failures, 1, "counted as a failure");
  assert.equal(n.verdict, "live", n.detail);
  assert.match(n.detail, /own pages load .*site-n\.test:\d+\/login/);
  assert.equal(health.getHealth(site("site-n").id).failures, 0);

  // A pass with the check first stores it as Redirected without scanning; the second failure makes it dead.
  const r = await startPass({ passId: "eu", sites: [site("site-m"), site("site-n")] }).done;
  assert.equal(r.state, "done", r.log.join("\n"));
  assert.ok(r.log.some((l) => /\[reachability\] .*site-m\.test.* skipped, redirected/.test(l)), r.log.join("\n"));
  const stored = loadLatest().find((x) => x.siteId === site("site-m").id && x.jurisdiction === "EU")!;
  assert.equal(stored.runId, r.id);
  assert.equal(stored.status, "redirected");
  assert.equal(stored.scenarios.length, 0, "no browser scan");
  assert.ok(stored.findings.some((f) => f.checkId === "REDIRECTS_OFF_SITE"));
  assert.equal(health.getHealth(site("site-m").id).state, "dead");
  const nScan = loadLatest().find((x) => x.siteId === site("site-n").id && x.jurisdiction === "EU" && x.runId === r.id)!;
  assert.ok(nScan.scenarios.length >= 3, "the site with pages of its own is scanned");
  assert.equal(health.getHealth(site("site-n").id).state, "active");

  const { buildUnreachable } = await import("../../scanner/reachability");
  const row = buildUnreachable([site("site-m")], loadLatest(), [], health.loadHealth()).rows[0];
  assert.ok(row.tags.includes("redirects-away") && row.tags.includes("marked-dead"), row.tags.join());
  const r2 = await startPass({ passId: "eu", sites: [site("site-m")] }).done;
  assert.deepEqual(r2.siteIds, [], "passes skip it now");
  health.setManual(site("site-m").id, "restore");
});

test("dead sites: the reachability check skips a site that refuses connections, it is marked dead, then a check brings it back", async () => {
  const health = await import("../../scanner/health");
  const { checkReachability } = await import("../../scanner/reachcheck");
  const flaky = site("flaky");
  fx.geo.country = "DE"; fx.geo.state = "";
  await fx.flaky.set("down");

  const r1 = await startPass({ passId: "eu", sites: [flaky, site("site-b")] }).done;
  assert.equal(r1.state, "done", r1.log.join("\n"));
  assert.ok(r1.log.some((l) => /\[reachability\] .*flaky\.test.* skipped, down: .*connection refused/.test(l)), r1.log.join("\n"));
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

  // Still down: the check says so and the site stays dead.
  const [still] = await checkReachability([flaky]);
  assert.equal(still.verdict, "down");
  assert.equal(still.state, "dead");

  // Answers, but with a parked page: the browser load catches it.
  await fx.flaky.set("parked");
  const [parked] = await checkReachability([flaky]);
  assert.equal(parked.verdict, "down", parked.detail);
  assert.match(parked.detail, /Parked/);
  assert.ok(parked.tags.includes("parked"));
  assert.equal(parked.confirmed, true);
  assert.equal(parked.state, "dead");

  // Back for real: checking the dead list restores it.
  await fx.flaky.set("up");
  const { selectSites } = await import("../../scanner/reachcheck");
  const sel = selectSites({ filter: "dead" }, [flaky, site("site-b")], health.loadHealth());
  assert.deepEqual(sel.sites.map((x) => x.id), [flaky.id]);
  const [back] = await checkReachability(sel.sites);
  assert.equal(back.verdict, "live", back.detail);
  assert.match(back.change ?? "", /^back: restored/);
  assert.equal(health.getHealth(flaky.id).state, "active");
  assert.equal(health.getHealth(flaky.id).events.at(-1)!.source, "check");

  // Marked dead by hand: a check that finds it working leaves it dead; Bring back restores it.
  health.setManual(flaky.id, "mark-dead", "retired");
  const [manual] = await checkReachability([flaky]);
  assert.equal(manual.verdict, "live");
  assert.equal(manual.state, "dead");
  assert.match(manual.change ?? "", /Bring back/);
  assert.equal(health.setManual(flaky.id, "restore").state, "active");

  // A compliance scan can skip the check: the site is scanned in full.
  // (site-b, so flaky.test keeps its not-live result for the next test.)
  const r4 = await startPass({ passId: "eu", sites: [site("site-b")], reachabilityCheck: false }).done;
  assert.ok(!r4.log.some((l) => /\[reachability\]|reach\./.test(l)), "no check when it is turned off");
  const scanned = loadLatest().find((x) => x.siteId === site("site-b").id && x.jurisdiction === "EU")!;
  assert.equal(scanned.runId, r4.id);
  assert.equal(scanned.quickCheck, undefined);
  assert.ok(scanned.scenarios.length > 0, "a full scan");

  // The check on its own counts down as a failure (the next test relies on one failure).
  await fx.flaky.set("down");
  const both = await checkReachability([flaky, site("site-b")]);
  assert.deepEqual(both.map((r) => [r.siteId === flaky.id ? "flaky" : "b", r.verdict]).sort(), [["b", "live"], ["flaky", "down"]]);
  assert.equal(health.getHealth(flaky.id).state, "failing");
  assert.equal(health.getHealth(flaky.id).failures, 1);
  await fx.flaky.set("up");
});

test("the API pages long lists and hides offline sites by default (Sites, Site list, Unreachable, Cookies, Issues, Scans, history)", async () => {
  const { spawn } = await import("node:child_process");
  const net = await import("node:net");
  const { importSites } = await import("../../scanner/importer");
  // The scans above used the sites directly; save them as the site list so the API sees them.
  importSites(csv, { mode: "replace", dryRun: false });
  const flaky = site("flaky");
  const health = await import("../../scanner/health");
  assert.ok(health.getHealth(flaky.id).failures >= 1, "the dead-site test leaves flaky.test failing once");

  const port = await new Promise<number>((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); }); });
  // One failure is enough to be offline here, so flaky.test is offline.
  const server = spawn(process.execPath, ["--import", "tsx", "server.ts"], { env: { ...process.env, PORT: String(port), NODE_ENV: "production", OFFLINE_AFTER_FAILURES: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const base = await new Promise<string>((resolve, reject) => {
      let out = "";
      const t = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 30_000);
      const read = (b: Buffer) => { out += b; const m = out.match(/(http:\/\/[^\s]+)/); if (m && /Cookie Compliance: http/.test(out)) { clearTimeout(t); resolve(m[1].replace("localhost", "127.0.0.1")); } };
      server.stdout.on("data", read); server.stderr.on("data", read);
      server.on("exit", (c) => reject(new Error(`server exited (${c}):\n${out}`)));
    });
    const get = async (p: string) => { const r = await fetch(base + p); assert.equal(r.status, 200, `${p}: ${r.status}`); return r.json() as Promise<any>; };
    const idsOf = (page: { rows: any[] }) => page.rows.map((r) => r.site?.id ?? r.id ?? r.siteId);

    // Sites tab: one page, live sites only by default, counts for the filter.
    const live = await get("/api/results?page=0&size=25");
    assert.ok(live.rows.length <= 25 && live.size === 25 && live.page === 0, JSON.stringify({ ...live, rows: live.rows.length }));
    assert.ok(!idsOf(live).includes(flaky.id), "offline flaky.test is hidden by default");
    assert.ok(live.rows.every((r: any) => r.liveness === "live"), "the default view is live sites");
    assert.equal(live.facets.live, live.total);
    const online = await get("/api/results?page=0&size=25&online=online");
    assert.ok(online.total >= live.total);
    assert.ok(!idsOf(online).includes(flaky.id), "offline flaky.test is not in Not offline");
    const offline = await get("/api/results?page=0&size=25&online=offline");
    assert.ok(idsOf(offline).includes(flaky.id));
    const all = await get("/api/results?page=0&size=25&online=all");
    assert.equal(online.total + offline.total, all.total);
    assert.equal(all.facets.all, all.total);
    assert.equal(all.facets.offline, offline.total);
    assert.equal((await get("/api/results?page=9&size=25&online=all")).page, all.pages - 1, "a page past the end is the last page");
    const sorted = (await get("/api/results?page=0&size=0&online=all&sort=site")).rows.map((r: any) => r.site.name);
    assert.deepEqual(sorted, [...sorted].sort(new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare));
    assert.equal((await get(`/api/results?site=${flaky.id}`)).site.id, flaky.id);

    // Site list: the same filter, with the Offline flag on each row; without ?page the full list as before.
    const list = await get("/api/sites?page=0&size=25");
    assert.ok(!idsOf(list).includes(flaky.id));
    const listOff = await get("/api/sites?page=0&size=25&online=offline");
    assert.deepEqual(listOff.rows.map((r: any) => [r.id, r.offline]).find((x: any[]) => x[0] === flaky.id), [flaky.id, true]);
    assert.equal(listOff.facets.offline, listOff.total);
    assert.equal(list.total + listOff.total, list.all);
    assert.ok(Array.isArray(await get("/api/sites")), "no ?page: the whole list, for scripts");
    assert.equal((await get("/api/sites?page=0&size=25&q=site-b")).total, 1);

    // Unreachable: filters run on the server; counts cover every row.
    const unr = await get("/api/unreachable?page=0&size=25&hs=failing");
    assert.ok(unr.rows.some((r: any) => r.siteId === flaky.id));
    assert.ok(unr.facets.all >= unr.total && unr.facets.tagCounts && unr.facets.groupCounts);

    // Cookies: one page, and a focused cookie comes back on its own page.
    const ck = await get("/api/cookies?page=0&size=25");
    assert.ok(ck.rows.length > 0 && ck.rows.length <= 25 && ck.facets.all === ck.total);
    const last = (await get("/api/cookies?page=0&size=0")).rows.at(-1).key;
    const focused = await get(`/api/cookies?size=25&focus=${encodeURIComponent(last)}`);
    assert.ok(focused.rows.some((r: any) => r.key === last), "the page holding the focused cookie");
    assert.equal(focused.page, focused.pages - 1);

    // Issues: one line per check, then a page of one check's subjects.
    const iss = await get("/api/issues");
    assert.ok(iss.rows.length > 0);
    const sub = await get(`/api/issues/${iss.rows[0].id}?page=0&size=25`);
    assert.ok(sub.total > 0 && sub.rows[0].where.length > 0);

    // Scans and a site's history.
    const runs = await get("/api/runs?page=0&size=25");
    assert.ok(runs.total >= 3 && runs.rows.length <= 25);
    const hist = await get(`/api/sites/${site("site-a").id}/history?page=0&size=25`);
    assert.ok(hist.total >= 1 && hist.rows[0].runId);

    // Reachability check on its own: preset counts, a pasted list (one listed site, one not), one site.
    const post = async (p: string, body: unknown) => { const r = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
    const before = await get("/api/reachability/check");
    assert.equal(before.counts.offline, 1, JSON.stringify(before.counts));
    assert.ok(before.counts.all >= 2 && before.counts.online === before.counts.all - 1);
    const started = await post("/api/reachability/check", { list: `${site("site-b").url}\nnot-listed.invalid` });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(started.body.job.total, 2);
    let job = started.body.job;
    for (let i = 0; i < 120 && job.state === "running"; i++) { await new Promise((r) => setTimeout(r, 500)); job = (await get("/api/reachability/check")).job; }
    assert.equal(job.state, "done", JSON.stringify(job));
    const byUrl = Object.fromEntries(job.rows.map((r: any) => [r.inList ? r.siteId : "adhoc", r]));
    assert.equal(byUrl[site("site-b").id].verdict, "live", JSON.stringify(job.rows));
    assert.equal(byUrl.adhoc.verdict, "down");
    assert.equal(byUrl.adhoc.inList, false);
    assert.equal((await post("/api/reachability/check", { list: "not a host" })).status, 400);
    const one = await post(`/api/sites/${site("site-b").id}/check`, {});
    assert.equal(one.status, 200, JSON.stringify(one.body));
    assert.equal(one.body.check.verdict, "live");
    assert.equal(one.body.health.events.at(-1).source, "check");
  } finally {
    server.kill();
  }
});
