import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-conf-"));

const { classifyCookie } = await import("../scanner/kb");
const { runChecks, statusFor, finishScoring } = await import("../scanner/checks");
const { jurisdiction, RULE_SET_VERSION } = await import("../scanner/config");
const { rescoreAll, rescoreScan } = await import("../scanner/rescore");
const { saveScan, loadLatest } = await import("../scanner/store");

const site = ".example.com";

test("cookie lookup: generic names need the vendor's domain", () => {
  const c = (n: string, d = site) => classifyCookie(n, d);
  // Distinctive vendor names still classify by name.
  assert.deepEqual([c("_ga").category, c("_ga").match], ["analytics", "name"]);
  assert.deepEqual([c("_fbp").category, c("_fbp").match], ["marketing", "name"]);
  // Generic names on the site's own domain are left unclassified, with a hint.
  for (const n of ["sessionid", "token", "uid", "locale"]) {
    assert.equal(c(n).category, "unknown", n);
    assert.equal(c(n).match, "generic", n);
    assert.match(c(n).hint!, /too generic/);
  }
  // ...but classify when set on the vendor's domain.
  assert.deepEqual([c("token", ".adform.net").category, c("token", ".adform.net").match], ["marketing", "domain"]);
  assert.equal(c("sessionid", ".instagram.com").match, "domain");
  // Short prefixes no longer swallow unrelated names.
  assert.equal(c("_session_id").category, "unknown");
  assert.equal(c("captcha_token").category, "unknown");
  assert.match(c("_session_id").hint!, /too short a match/);
  // Weak matches that say "no consent needed" are kept.
  assert.equal(c("XSRF-TOKEN").category, "necessary");
  // Reviewed overrides win.
  assert.equal(c("OptanonConsent").match, "reviewed");
});

const cookie = (name: string, extra: any = {}) => {
  const k = classifyCookie(name, extra.domain ?? site);
  return { name, domain: site, path: "/", expiresDays: 30, secure: true, httpOnly: false, sameSite: "Lax", party: "first",
    firstSeenPage: "https://example.com/", valueShape: "", valueHash: "", kbCategory: k.category, kbPlatform: k.platform, kbMatch: k.match, ...extra };
};
const scen = (scenario: any, over: any = {}) => ({
  scenario, geoMethod: "egress", pages: ["https://example.com/"], pageErrors: [], cookies: [], requests: [], storageKeys: [],
  cmp: { vendor: "generic", bannerShown: true, rejectFound: true, acceptFound: true, rejectMethod: "first-layer: x", clicked: scenario === "S1" ? "reject" : scenario === "S2" ? "accept" : undefined },
  links: { dnss: [], privacy: ["Privacy"] }, screenshots: [], startedAt: "", durationMs: 0, ...over,
});
const EU = jurisdiction("EU");
const scanOf = (S: any): any => ({ live: { live: true }, scenarios: Object.values(S), findings: runChecks({ jurisdiction: EU, scenarios: S }) });

test("confidence: name-only cookie findings are likely, tracker requests confirmed", () => {
  const ga = { url: "https://www.google-analytics.com/g/collect", host: "www.google-analytics.com", resourceType: "image", page: "", party: "third", tracker: { vendor: "Google Analytics", category: "analytics" } };
  const f = runChecks({ jurisdiction: EU, scenarios: {
    S0: scen("S0", { cookies: [cookie("_ga"), cookie("IDE", { domain: ".doubleclick.net" })], requests: [ga] }) as any,
    S1: scen("S1") as any, S2: scen("S2") as any } });
  const by = (id: string, subj: string) => f.find((x) => x.checkId === id && x.subject === subj)!;
  assert.equal(by("PRECONSENT_NONESSENTIAL_COOKIE", "_ga").confidence, "likely");
  assert.equal(by("PRECONSENT_NONESSENTIAL_COOKIE", "IDE").confidence, "confirmed");
  assert.equal(by("PRECONSENT_TRACKER_REQUEST", "Google Analytics").confidence, "confirmed");
});

test("status: confirmed-only counting", () => {
  // Only a name-inferred analytics cookie before consent: at risk counting everything, needs review otherwise.
  const a = scanOf({ S0: scen("S0", { cookies: [cookie("_ga")] }), S1: scen("S1"), S2: scen("S2") });
  assert.equal(statusFor(a, EU, "all"), "at-risk");
  assert.equal(statusFor(a, EU, "confirmed"), "needs-review");
  // Scanner limitation only (no reject control found): at risk vs needs review.
  const b = scanOf({ S0: scen("S0"), S1: scen("S1", { cmp: { vendor: "generic", bannerShown: true, rejectFound: false, acceptFound: true } }), S2: scen("S2") });
  assert.ok(b.findings.some((f: any) => f.checkId === "REJECT_PATH_UNKNOWN"));
  assert.equal(statusFor(b, EU, "all"), "at-risk");
  assert.equal(statusFor(b, EU, "confirmed"), "needs-review");
  // A confirmed tracker request still counts.
  const t = { url: "https://www.facebook.com/tr", host: "www.facebook.com", resourceType: "image", page: "", party: "third", tracker: { vendor: "Meta Pixel", category: "marketing" } };
  const c = scanOf({ S0: scen("S0", { requests: [t] }), S1: scen("S1"), S2: scen("S2") });
  assert.equal(statusFor(c, EU, "confirmed"), "non-compliant");
  // Nothing at all: compliant either way.
  const d = scanOf({ S0: scen("S0"), S1: scen("S1"), S2: scen("S2") });
  assert.equal(statusFor(d, EU, "confirmed"), "compliant");
});

test("rescore: old scans get the new lookup without rescanning", () => {
  // A scan stored by the old rules: "token" on the site's own domain classified as Adform marketing.
  const old = cookie("token");
  Object.assign(old, { kbCategory: "marketing", kbPlatform: "Adform", kbMatch: undefined });
  const S = { S0: scen("S0", { cookies: [old] }), S1: scen("S1"), S2: scen("S2") };
  const scan: any = {
    runId: "20261201T000000Z-eu", siteId: "example-com", siteUrl: "https://example.com/", jurisdiction: "EU", passId: "eu", geoMethod: "egress",
    live: { live: true }, scenarios: Object.values(S), findings: runChecks({ jurisdiction: EU, scenarios: S as any }).map(({ confidence, ...f }) => f),
    status: "unknown", cmpVendor: "generic", startedAt: "", finishedAt: "", ruleSetVersion: "initial-2026-12",
  };
  scan.status = statusFor(scan, EU);
  assert.equal(scan.status, "non-compliant");
  saveScan(scan);
  const r = rescoreAll();
  assert.equal(r.files, 2);
  const [after] = loadLatest();
  assert.equal(after.ruleSetVersion, RULE_SET_VERSION);
  assert.equal(after.scenarios[0].cookies[0].kbCategory, "unknown");
  assert.ok(!after.findings.some((f) => f.checkId === "PRECONSENT_NONESSENTIAL_COOKIE"));
  assert.ok(after.findings.every((f) => f.confidence));
  assert.equal(after.status, "compliant");
  assert.equal(after.statusConfirmed, "compliant");
});

test("finishScoring fills confidence on status findings", () => {
  const scan: any = { live: { live: false, reason: "dns" }, scenarios: [], findings: [{ checkId: "SITE_NOT_LIVE", severity: "info", subject: "dns", message: "", evidence: {}, source: "rule" }] };
  finishScoring(scan, EU);
  assert.equal(scan.findings[0].confidence, "likely");
  assert.equal(scan.status, "not-live");
  assert.equal(scan.statusConfirmed, "not-live");
});

test("rescore: an old scan of a site that only redirects becomes Redirected, without the target's findings", () => {
  const S = { S0: scen("S0", { cookies: [cookie("_ga")] }), S1: scen("S1"), S2: scen("S2") };
  const scan: any = {
    runId: "20261201T000000Z-eu", siteId: "old-example-com", siteUrl: "https://old.example.com/", jurisdiction: "EU", passId: "eu", geoMethod: "egress",
    live: { live: true, redirects: [{ url: "https://old.example.com/", status: 301 }, { url: "https://www.example.com/", status: 200 }] }, scenarios: Object.values(S),
    findings: [...runChecks({ jurisdiction: EU, scenarios: S as any }),
      { checkId: "REDIRECTS_OFF_SITE", severity: "info", subject: "-", message: "Start page redirects to https://www.example.com/.", evidence: { finalUrl: "https://www.example.com/" }, source: "rule" }],
    status: "non-compliant", cmpVendor: "none", startedAt: "", finishedAt: "", ruleSetVersion: "2026-12-r3",
  };
  assert.ok(scan.findings.some((f: any) => f.severity !== "info"), "the target's cookie made a finding");
  rescoreScan(scan);
  assert.equal(scan.status, "redirected");
  assert.equal(scan.statusConfirmed, "redirected");
  assert.deepEqual(scan.redirect, { to: "https://www.example.com/", from: "old.example.com", ownStart: undefined, sameDomain: true });
  assert.deepEqual(scan.findings.map((f: any) => [f.checkId, f.subject]), [["REDIRECTS_OFF_SITE", "www.example.com"], ["HOST_SWITCH", "old.example.com → www.example.com"]]);
  assert.equal(scan.findings[1].severity, "info", "a host switch is a note, not a failure");

  // Redirect to a site that blocked the scanner: older scans had no finding, only the chain.
  const blocked: any = { ...scan, findings: [{ checkId: "SCAN_BLOCKED", severity: "info", subject: "challenge", message: "", evidence: {}, source: "rule" }], redirect: undefined,
    scenarios: [scen("S0", { blocked: { kind: "challenge", detail: "Bot challenge page" } })], status: "not-testable" };
  rescoreScan(blocked);
  assert.equal(blocked.status, "redirected");
  assert.deepEqual(blocked.findings.map((f: any) => f.checkId), ["REDIRECTS_OFF_SITE", "HOST_SWITCH"]);
});
