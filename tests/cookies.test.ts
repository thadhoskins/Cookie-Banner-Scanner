import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-cookies-"));

const { cookieFamily, namePattern } = await import("../scanner/cookiefamily");
const { buildCookieInventory } = await import("../scanner/cookies");
const { cookieDetails } = await import("../scanner/kb");
const { parseSitesCsv } = await import("../scanner/sites");
import type { ObservedCookie, SiteScan } from "../scanner/types";

test("similar cookie names share a pattern", () => {
  const p = (n: string) => cookieFamily(n).pattern;
  assert.equal(p("_ga_ABC123XYZ"), "_ga_*");
  assert.equal(p("_ga_Q7W8E9R0T1"), "_ga_*");
  assert.equal(p("_ga"), "_ga", "the main GA cookie stays itself");
  assert.equal(p("_gat_UA-1234567-1"), "_gat*");
  assert.equal(p("_gat_pro"), "_gat_pro", "a different vendor's cookie with a similar prefix isn't merged");
  assert.equal(p("AMCV_0D15148954E6C5100A4C98BC%40AdobeOrg"), "AMCV_*");
  assert.equal(p("_hjSessionUser_3412345"), "_hjSessionUser_*");
  assert.equal(cookieFamily("_ga_ABC123XYZ").platform, "Google Analytics");
  // Not in the knowledge base: ID-like parts become "*", ordinary names stay.
  assert.equal(namePattern("myapp_pref_8f2a9c1e0b7d"), "myapp_pref_*");
  assert.equal(namePattern("widget-state-1234"), "widget-state-*");
  assert.equal(namePattern("visitor_G-ABCDEF1234"), "visitor_*");
  assert.equal(namePattern("session2"), "session2");
  assert.equal(namePattern("XSRF-TOKEN"), "XSRF-TOKEN");
  assert.equal(namePattern("8f2a9c1e0b7d"), "8f2a9c1e0b7d", "nothing left to recognise: keep the name");
});

test("descriptions, owner and retention come from the knowledge base", () => {
  const d = cookieDetails("_ga_ABC123XYZ")!;
  assert.equal(d.entry, "_ga_");
  assert.equal(d.wildcard, true);
  assert.equal(d.owner, "Google");
  assert.ok(d.description && d.retention);
  assert.equal(cookieDetails("token"), undefined, "too generic to describe from the name alone");
  assert.ok(cookieDetails("OptanonConsent")?.reviewNote, "Privacy team overrides carry their note");
});

const ck = (name: string, o: Partial<ObservedCookie> = {}): ObservedCookie => ({
  name, domain: ".example.com", path: "/", expiresDays: 730, secure: true, httpOnly: false, sameSite: "Lax", party: "first", firstSeenPage: "/",
  valueShape: "x", valueHash: "y", kbCategory: "analytics", kbPlatform: "Google Analytics", kbMatch: "name", ...o,
});
const scan = (siteId: string, siteUrl: string, s0: ObservedCookie[], s1: ObservedCookie[] = [], findings: SiteScan["findings"] = []): SiteScan => ({
  runId: "r", siteId, siteUrl, jurisdiction: "EU", passId: "eu", geoMethod: "vpn" as any, live: { live: true }, findings, status: "at-risk", cmpVendor: "onetrust",
  scenarios: [
    { scenario: "S0", cookies: s0, cmp: { onetrust: { cookieGroups: { "_ga_ABC123XYZ": "C0002" }, groupNames: { C0002: "Performance" }, cookieDescriptions: { "_ga_ABC123XYZ": "Our analytics" }, configUrls: [] } } } as any,
    { scenario: "S1", cookies: s1, cmp: {} } as any,
  ],
  startedAt: "", finishedAt: "", ruleSetVersion: "t",
});

test("the inventory groups GA4 cookies from many sites into one entry, with sites and findings", () => {
  const sites = parseSitesCsv("url,organization\nhttps://a.example.com/,Org A\nhttps://b.example.com/,Org B\n").sites;
  const [a, b] = sites;
  const f = (name: string) => ({ checkId: "PRECONSENT_NONESSENTIAL_COOKIE", severity: "medium" as const, subject: name, message: `${name} was set before any choice.`, evidence: { kbPlatform: "Google Analytics" }, source: "rule" as const });
  const latest = [
    scan(a.id, a.url, [ck("_ga"), ck("_ga_ABC123XYZ")], [ck("_ga_ABC123XYZ", { setAfterAction: true })], [f("_ga_ABC123XYZ")]),
    scan(b.id, b.url, [ck("_ga_Q7W8E9R0T1"), ck("sessionid", { kbCategory: "unknown", kbPlatform: undefined, kbMatch: "generic", expiresDays: null })], [], [f("_ga_Q7W8E9R0T1")]),
  ];
  const inv = buildCookieInventory(sites, latest);
  const ga4 = inv.entries.find((e) => e.key === "_ga_*")!;
  assert.deepEqual(ga4.names.map((n) => n.name).sort(), ["_ga_ABC123XYZ", "_ga_Q7W8E9R0T1"]);
  assert.equal(ga4.sites.length, 2);
  assert.equal(ga4.beforeChoice, 2);
  assert.equal(ga4.afterReject, 1);
  assert.equal(ga4.findings.length, 2);
  assert.equal(ga4.findingCounts.PRECONSENT_NONESSENTIAL_COOKIE, 2);
  assert.equal(ga4.kb?.owner, "Google");
  assert.deepEqual(ga4.oneTrustGroups, ["C0002 (Performance)"]);
  assert.deepEqual(ga4.oneTrustDescriptions, ["Our analytics"]);
  assert.equal(ga4.sites.find((s) => s.siteId === a.id)!.organization, "Org A");
  assert.ok(inv.entries.find((e) => e.key === "_ga"), "_ga stays its own entry");
  assert.equal(inv.entries.find((e) => e.key === "sessionid")!.expiresDays.session, true);
  assert.equal(inv.sitesScanned, 2);

  const byName = buildCookieInventory(sites, latest, "name");
  assert.ok(byName.entries.find((e) => e.key === "_ga_ABC123XYZ"));
  assert.equal(byName.entries.filter((e) => e.key.startsWith("_ga_")).length, 2);
});
