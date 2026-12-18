import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-unit-"));

const { parseSitesCsv, normalizeUrl } = await import("../scanner/sites");
const { selectPages, inScope } = await import("../scanner/crawl");
const { classifyCookie, classifyRequest, categoryForOneTrustGroup } = await import("../scanner/kb");
const { parseOptanonConsent, cookieGroupsFromDomainData } = await import("../scanner/onetrust");
const { verifyEgress, parseJsonish } = await import("../scanner/egress");
const { runChecks, statusFor } = await import("../scanner/checks");
const { jurisdiction } = await import("../scanner/config");
const { valueShape } = await import("../scanner/capture");

test("normalizeUrl", () => {
  assert.equal(normalizeUrl("Example.com")!.url, "https://example.com/");
  assert.equal(normalizeUrl("https://example.com/docs")!.url, "https://example.com/docs/");
  assert.equal(normalizeUrl("example.com/docs/index.html")!.pathPrefix, "/docs/");
  assert.equal(normalizeUrl("http://site-a.test:8080/")!.url, "http://site-a.test:8080/");
  assert.equal(normalizeUrl("not a url"), null);
});

test("CSV import: OneTrust export headers, dedup, pairs, paths, tags", () => {
  const csv = [
    "Domain,Organization,Owners",
    "example.com,Group A,Owner One",
    "www.example.com,Group B,",
    "example.com,Group A,Owner One",
    "example.com/support,Group C (Archived),Owner Two; Owner Three",
    "dev.example.com,Group A,",
    "app.netlify.app,Group D,",
    "removed.example.org,Group E,",
    ",,",
    "???,X,",
  ].join("\n");
  const { sites, report } = parseSitesCsv(csv, new Set(["https://removed.example.org/"]));
  const ids = sites.map((s) => s.url);
  assert.deepEqual(ids, ["https://example.com/", "https://www.example.com/", "https://example.com/support/", "https://dev.example.com/", "https://app.netlify.app/"]);
  assert.equal(report.duplicates.length, 1);
  assert.equal(report.removed.length, 1);
  assert.equal(report.invalid.length, 1);
  assert.equal(report.skippedEmpty, 1);
  const apex = sites[0], www = sites[1], sup = sites[2];
  assert.equal(apex.pairedWith, www.id);
  assert.equal(www.pairedWith, apex.id);
  assert.match(report.wwwPairs[0].conflict!, /Different organizations/);
  assert.deepEqual(apex.excludePaths, ["/support/"]);
  assert.equal(sup.archivedOrg, true);
  assert.deepEqual(sup.ownerNames, ["Owner Two", "Owner Three"]);
  assert.equal(sites[3].environment, "non-production");
  assert.equal(sites[4].environment, "non-production");
  assert.equal(apex.environment, "production");
  assert.ok(sites.every((s) => s.trimbleOwned));
});

test("CSV import: trimble_owned=no is held", () => {
  const { sites, report } = parseSitesCsv("url,trimble_owned\nexample.com,no\n");
  assert.equal(sites[0].trimbleOwned, false);
  assert.equal(report.held.length, 1);
});

test("crawl scope and page selection", () => {
  const { sites } = parseSitesCsv("Domain\nexample.com\nexample.com/support\n");
  const root = sites[0];
  assert.equal(inScope(root, "https://example.com/about#x"), "https://example.com/about");
  assert.equal(inScope(root, "https://www.example.com/about"), null); // strict host
  assert.equal(inScope(root, "https://example.com/support/faq"), null); // owned by another site
  assert.equal(inScope(root, "https://example.com/file.pdf"), null);
  const cands = ["/about", "/privacy", "/blog/2026/a", "/blog/2026/b", "/blog/2026/c", "/products/x", "/products/y", "/z/1/2/3/4/5"].map((p) => "https://example.com" + p);
  const picked = selectPages(root, cands, 5);
  assert.equal(picked[0], "https://example.com/");
  assert.equal(picked.length, 5);
  assert.ok(picked.includes("https://example.com/privacy"));
  assert.equal(picked.filter((p) => p.includes("/blog/")).length, 1, "one page per template first");
  assert.deepEqual(selectPages(root, cands, 5), picked, "deterministic");
});

test("cookie and tracker knowledge base", () => {
  assert.equal(classifyCookie("_ga").category, "analytics");
  assert.equal(classifyCookie("_ga_ABC123").category, "analytics");
  assert.equal(classifyCookie("_fbp").category, "marketing");
  assert.equal(classifyCookie("OptanonConsent").category, "necessary"); // override
  assert.equal(classifyCookie("totally_unknown_cookie_xyz").category, "unknown");
  assert.equal(classifyRequest("https://www.google-analytics.com/g/collect?v=2")!.vendor, "Google Analytics");
  assert.equal(classifyRequest("https://connect.facebook.net/en_US/fbevents.js")!.category, "marketing");
  assert.equal(classifyRequest("https://www.googletagmanager.com/gtm.js")!.loader, true);
  assert.equal(classifyRequest("https://example.com/app.js"), undefined);
  assert.equal(categoryForOneTrustGroup("C0099", "Targeting Cookies"), "marketing");
  assert.equal(categoryForOneTrustGroup("C0002"), "analytics");
});

test("OneTrust parsers", () => {
  const v = "isGpcEnabled=0&datestamp=Mon+Dec+14+2026&version=202512.1.0&groups=C0001%3A1%2CC0002%3A0%2CC0004%3A0";
  assert.deepEqual(parseOptanonConsent(v), { C0001: "1", C0002: "0", C0004: "0" });
  const { cookieGroups, groupNames } = cookieGroupsFromDomainData({ Groups: [
    { OptanonGroupId: "C0002", GroupName: "Performance", Cookies: [{ Name: "_ga" }] },
    { OptanonGroupId: "C0004", GroupName: "Targeting", Hosts: [{ Cookies: [{ Name: "_fbp" }] }], SubGroups: [{ OptanonGroupId: "C0005", Cookies: [{ Name: "li" }] }] },
  ] });
  assert.deepEqual(cookieGroups, { _ga: "C0002", _fbp: "C0004", li: "C0005" });
  assert.equal(groupNames.C0002, "Performance");
  assert.deepEqual(parseJsonish('jsonFeed({"country":"US"});'), { country: "US" });
});

test("egress verification", () => {
  const mk = (country: string, region?: string) => ({ sources: [{ name: "a", ok: true, country, region }, { name: "b", ok: false, error: "x" }], checkedAt: "" });
  assert.equal(verifyEgress(mk("US", "TX"), jurisdiction("US")).ok, true);
  assert.equal(verifyEgress(mk("US", "VA"), jurisdiction("US")).ok, true);
  assert.equal(verifyEgress(mk("US", "CA"), jurisdiction("US")).ok, false, "the US baseline must not be California");
  assert.match(verifyEgress(mk("US", "California"), jurisdiction("US")).reason, /not CA/);
  assert.equal(verifyEgress(mk("US", "CA"), jurisdiction("US-CA")).ok, true);
  assert.equal(jurisdiction("US-TX").id, "US", "the old Texas id still resolves");
  assert.equal(verifyEgress(mk("US", "TX"), jurisdiction("US-CA")).ok, false);
  assert.equal(verifyEgress(mk("DE", "HE"), jurisdiction("EU")).ok, true);
  assert.equal(verifyEgress(mk("NL"), jurisdiction("EU")).ok, true);
  assert.equal(verifyEgress(mk("GB"), jurisdiction("EU")).ok, false);
  assert.equal(verifyEgress({ sources: [{ name: "a", ok: false, error: "down" }], checkedAt: "" }, jurisdiction("EU")).ok, false);
});

test("cookie value shape never contains the value", () => {
  const s = valueShape("GA1.1.123456.789");
  assert.ok(!s.includes("123456"));
  assert.match(s, /^len=16/);
});

const cookie = (name: string, kbCategory: any, extra: any = {}) => ({ name, domain: ".example.com", path: "/", expiresDays: 30, secure: true, httpOnly: false, sameSite: "Lax", party: "first", firstSeenPage: "https://example.com/", valueShape: "", valueHash: "", kbCategory, ...extra });
const scen = (scenario: any, over: any = {}) => ({
  scenario, geoMethod: "egress", pages: ["https://example.com/"], pageErrors: [], cookies: [], requests: [], storageKeys: [],
  cmp: { vendor: "generic", bannerShown: true, rejectFound: true, acceptFound: true, rejectMethod: "first-layer: x", clicked: scenario === "S1" ? "reject" : scenario === "S2" ? "accept" : undefined },
  links: { dnss: [], privacy: ["Privacy"] }, screenshots: [], startedAt: "", durationMs: 0, ...over,
});

test("checks: EU pre-consent, after-reject, consent mode", () => {
  const ga = { url: "https://www.google-analytics.com/g/collect", host: "www.google-analytics.com", resourceType: "image", page: "", party: "third", tracker: { vendor: "Google Analytics", category: "analytics" }, consentMode: { gcs: "G111" } };
  const fb = { url: "https://www.facebook.com/tr", host: "www.facebook.com", resourceType: "image", page: "", party: "third", tracker: { vendor: "Meta Pixel", category: "marketing" }, afterAction: true };
  const f = runChecks({
    jurisdiction: jurisdiction("EU"),
    scenarios: {
      S0: scen("S0", { cookies: [cookie("_ga", "analytics"), cookie("OptanonConsent", "necessary")], requests: [ga] }) as any,
      S1: scen("S1", { cookies: [cookie("_fbp", "marketing", { setAfterAction: true }), cookie("_ga", "analytics")], requests: [fb], cmp: { vendor: "generic", bannerShown: true, rejectFound: true, rejectMethod: "preference-center: settings → x", clicked: "reject", bannerReappearedAfterReload: true } }) as any,
      S2: scen("S2", { cookies: [cookie("_ga", "analytics", { expiresDays: 730 })] }) as any,
    },
  });
  const ids = f.map((x) => `${x.checkId}:${x.subject}`);
  assert.ok(ids.includes("PRECONSENT_NONESSENTIAL_COOKIE:_ga"));
  assert.ok(ids.includes("PRECONSENT_TRACKER_REQUEST:Google Analytics"));
  assert.ok(ids.includes("CONSENT_MODE_DEFAULT_GRANTED:Google"));
  assert.ok(ids.includes("COOKIE_AFTER_REJECT:_fbp"));
  assert.ok(!ids.includes("COOKIE_AFTER_REJECT:_ga"), "_ga was set before reject, not after");
  assert.ok(ids.includes("TRACKER_AFTER_REJECT:Meta Pixel"));
  assert.ok(ids.includes("NO_REJECT_FIRST_LAYER:-"));
  assert.ok(ids.includes("REJECT_NOT_PERSISTED:-"));
  assert.ok(ids.includes("EXCESSIVE_COOKIE_LIFETIME:_ga"));
  assert.equal(statusFor({ live: { live: true }, findings: f, scenarios: [scen("S0") as any, scen("S1") as any, scen("S2") as any] }, jurisdiction("EU")), "non-compliant");
});

test("checks: no banner + nothing non-essential = compliant", () => {
  const f = runChecks({ jurisdiction: jurisdiction("EU"), scenarios: { S0: scen("S0", { cmp: { vendor: "none", bannerShown: false, rejectFound: false, acceptFound: false }, cookies: [cookie("JSESSIONID", "necessary")] }) as any } });
  assert.deepEqual(f.filter((x) => x.severity !== "low" && x.severity !== "info"), []);
});

test("checks: California opt-out, DNSS and GPC", () => {
  const ads = { url: "https://ads.example.net/px", host: "ads.example.net", resourceType: "image", page: "", party: "third", tracker: { vendor: "Ads Co", category: "marketing" } };
  const none = { vendor: "none", bannerShown: false, rejectFound: false, acceptFound: false };
  const f = runChecks({
    jurisdiction: jurisdiction("US-CA"),
    scenarios: {
      S0: scen("S0", { cmp: none, cookies: [cookie("_ga", "analytics"), cookie("_fbp", "marketing")], requests: [ads] }) as any,
      S1: scen("S1", { cmp: { ...none, clickResult: "no reject or opt-out control found" } }) as any,
      S3: scen("S3", { cmp: none, cookies: [cookie("_fbp", "marketing")], requests: [ads] }) as any,
    },
  });
  const ids = f.map((x) => x.checkId);
  assert.ok(ids.includes("DNSS_LINK_MISSING"));
  assert.ok(ids.includes("GPC_NOT_HONORED"));
  assert.ok(!ids.includes("PRECONSENT_NONESSENTIAL_COOKIE"), "opt-out regime allows cookies before a choice");
  assert.ok(!ids.includes("BANNER_MISSING"));
});

test("checks: OneTrust group enforcement and miscategorisation", () => {
  const ot = { configUrls: [], ruleId: "r1", ruleName: "Global", ruleType: "GENERIC", activeGroups: ["C0001"], cookieGroups: { _ga: "C0001", lang: "C0003" }, groupNames: { C0001: "Strictly Necessary", C0003: "Functional" } };
  const f = runChecks({
    jurisdiction: jurisdiction("EU"),
    scenarios: { S0: scen("S0", { cmp: { vendor: "onetrust", bannerShown: true, rejectFound: false, acceptFound: false, onetrust: ot }, cookies: [cookie("_ga", "analytics", { otCategory: "C0001" }), cookie("lang", "unknown", { otCategory: "C0003" }), cookie("zzz", "functional")] }) as any },
    overrideRuleId: "r2",
  });
  const ids = f.map((x) => `${x.checkId}:${x.subject}`);
  assert.ok(ids.includes("GEO_RULE_MISMATCH:Global"));
  assert.ok(ids.includes("GEO_METHOD_DISAGREE:-"));
  assert.ok(ids.includes("MISCATEGORIZED_COOKIE:_ga"));
  assert.ok(ids.includes("PRECONSENT_NONESSENTIAL_COOKIE:_ga"), "KB category still applies when OneTrust says necessary");
  assert.ok(ids.includes("ONETRUST_GROUP_NOT_ENFORCED:lang"));
  assert.ok(ids.includes("COOKIE_NOT_IN_ONETRUST:zzz"));
});
