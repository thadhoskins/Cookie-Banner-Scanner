// Server-side paging, filtering and sorting for the dashboard's lists (scanner/lists.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { issueRows, issueSummary, paginate, queryCookies, querySiteList, querySites, queryUnreachable, wantsPage } from "../scanner/lists";
import type { CookieEntry } from "../scanner/cookies";
import type { UnreachableRow } from "../scanner/reachability";
import type { Site } from "../scanner/types";

const site = (n: number, extra: Partial<Site> = {}): Site => ({
  id: `site${n}`, url: `https://site${n}.test/`, host: `site${n}.test`, pathPrefix: "/", name: `site${n}.test`,
  businessUnit: n % 2 ? "Org A" : "Org B", ownerNames: [], environment: "production", archivedOrg: false, trimbleOwned: true,
  seedPaths: [], excludePaths: [], ...extra,
});
const J = [{ id: "EU", regime: "opt-in" }, { id: "US", regime: "reference" }];

test("paginate: page size, clamping, all rows, and the page holding a focused row", () => {
  const rows = Array.from({ length: 120 }, (_, i) => i);
  const p = paginate(rows, { page: "1", size: "50" });
  assert.deepEqual([p.rows[0], p.rows.length, p.total, p.page, p.pages, p.size], [50, 50, 120, 1, 3, 50]);
  assert.equal(paginate(rows, { page: "9", size: "50" }).page, 2, "past the end goes to the last page");
  assert.equal(paginate(rows, { page: "9", size: "50" }).rows.length, 20);
  assert.equal(paginate(rows, { size: "0" }).rows.length, 120, "size 0 is all rows");
  assert.equal(paginate(rows, { size: "37" }).size, 50, "sizes the dashboard doesn't offer fall back to the default");
  assert.equal(paginate(rows, { size: "37" }, undefined, 25).size, 25);
  assert.equal(paginate(rows, { page: "0", size: "25" }, (r) => r === 77).page, 3, "focus wins over ?page");
  assert.equal(paginate(rows, { page: "1", size: "25" }, (r) => r === 999).page, 1, "a focus that isn't there keeps ?page");
  assert.equal(paginate([], { page: "3" }).page, 0);
  assert.equal(wantsPage({}), false);
  assert.equal(wantsPage({ page: "0" }), true);
});

test("querySites: live sites by default, other views, filters, natural sort, confirmed-only status", () => {
  const rows = [3, 10, 2, 1].map((n) => ({
    site: site(n),
    results: n === 1 ? {} : { EU: { status: n === 10 ? "non-compliant" : "compliant", statusConfirmed: "compliant", counts: { high: n }, countsConfirmed: {}, finishedAt: "2026-12-01T00:00:00Z", cmpVendor: n === 3 ? "onetrust" : "none" } },
    // site2 is dead, site3 failed 3 times in a row (offline but still scanned), site10 failed twice (still online).
    health: n === 2 ? { state: "dead", failures: 0 } : n === 3 ? { state: "failing", failures: 3 } : n === 10 ? { state: "failing", failures: 2 } : undefined,
    // site1 has never been scanned or checked.
    liveness: n === 1 ? "unknown" : n === 2 ? "down" : "live",
  }));
  const names = (q: Record<string, string>) => querySites(rows, q, J).filtered.map((r) => r.site.id);
  assert.deepEqual(names({ sort: "site" }), ["site10"], "live only by default: site1 not checked yet, dead site2 and offline site3 hidden");
  assert.deepEqual(names({ sort: "site", online: "not-live" }), ["site1", "site2", "site3"]);
  assert.deepEqual(names({ sort: "site", online: "online" }), ["site1", "site10"], "online: not offline");
  assert.deepEqual(names({ sort: "site", online: "offline" }), ["site2", "site3"]);
  assert.deepEqual(names({ sort: "site", online: "all" }), ["site1", "site2", "site3", "site10"], "site3 before site10");
  assert.deepEqual(querySites(rows, { sort: "site", online: "all" }, J, 2).filtered.length, 4);
  assert.deepEqual(querySites(rows, { online: "offline" }, J, 2).filtered.length, 3, "the offline threshold is a setting");
  assert.deepEqual(querySites(rows, {}, J, 2).filtered.length, 0, "a live site that is offline is not shown as live");
  assert.deepEqual(names({ sort: "site", dir: "-1", online: "all" }), ["site10", "site3", "site2", "site1"]);
  assert.deepEqual(names({ st: "non-compliant" }), ["site10"]);
  assert.deepEqual(names({ st: "non-compliant", mode: "confirmed" }), [], "confirmed-only status");
  assert.deepEqual(names({ st: "not-scanned", stJ: "EU", online: "online" }), ["site1"]);
  assert.deepEqual(names({ cmp: "onetrust", online: "all" }), ["site3"]);
  assert.deepEqual(names({ q: "SITE1", online: "online" }), ["site10", "site1"], "worst first by default");
  assert.deepEqual(names({ sort: "high", online: "all" }).slice(0, 2), ["site10", "site3"], "most high findings first");
  const { facets } = querySites(rows, {}, J);
  assert.deepEqual({ ...facets, ot: undefined }, { all: 4, offline: 2, live: 1, ot: undefined, organizations: ["Org A", "Org B"], cmps: ["none", "onetrust"] });
});

test("querySites: OneTrust views", () => {
  const rows = [
    { site: site(1), results: {}, liveness: "live", ot: { link: { by: "host" }, script: { needsPublish: true }, unknownCookies: 2 } },
    { site: site(2), results: {}, liveness: "live", ot: { link: { by: "domain" }, newState: "ready" as const } },
    { site: site(3), results: {}, liveness: "live", ot: { onboarding: { state: "scanning" }, newState: "checking" as const } },
    { site: site(4), results: {}, liveness: "live", ot: { link: { by: "manual" }, onboarding: { state: "script-ready" } } },
  ];
  const ids = (ot: string) => querySites(rows, { ot, sort: "site" }, J).filtered.map((r) => r.site.id);
  assert.deepEqual(ids("linked"), ["site1", "site4"], "a website for the domain only is not the site's own");
  assert.deepEqual(ids("not-in-onetrust"), ["site2", "site3"]);
  assert.deepEqual(ids("needs-publish"), ["site1"]);
  assert.deepEqual(ids("unknown-cookies"), ["site1"]);
  assert.deepEqual(ids("onboarding"), ["site3"], "finished onboarding is not listed");
  assert.deepEqual(ids("new"), ["site2", "site3"]);
  assert.deepEqual(ids("new-checking"), ["site3"]);
  assert.deepEqual(ids("new-ready"), ["site2"]);
  assert.deepEqual(ids(""), ["site1", "site2", "site3", "site4"]);
  assert.equal(querySites(rows, {}, J).facets.ot["not-in-onetrust"], 2);
});

test("querySiteList searches the list, hides offline sites by default and keeps its order", () => {
  const sites = [site(2, { ownerNames: ["A. Owner"] }), site(1), site(3)];
  const health = { site3: { state: "failing", failures: 3 } };
  const ids = (q: Record<string, string>) => querySiteList(sites, q, health).filtered.map((s) => s.id);
  assert.deepEqual(ids({ q: "owner" }), ["site2"]);
  assert.deepEqual(ids({}), ["site2", "site1"]);
  assert.deepEqual(ids({ online: "offline" }), ["site3"]);
  assert.deepEqual(ids({ online: "all" }), ["site2", "site1", "site3"]);
  assert.deepEqual(querySiteList(sites, {}, health).facets, { all: 3, offline: 1 });
});

test("queryUnreachable: tags any/all, group and status filters, counts over every row", () => {
  const row = (n: number, tags: string[], groups: string[], state?: string): UnreachableRow => ({
    key: `k${n}`, source: "scan", siteId: `site${n}`, url: `https://site${n}.test/`, host: `site${n}.test`, name: `site${n}`, organization: "Org A",
    owners: [], tags: tags as never, groups: groups as never, reason: "", locations: [{ jurisdiction: "EU", reachable: false, tags: tags as never, finishedAt: "", runId: "r" } as never],
    health: state ? { state: state as never, failures: 3 } : undefined,
  });
  const rows = [row(1, ["dns"], ["dead"], "dead"), row(2, ["dns", "quick-check"], ["dead", "other"]), row(3, ["bot-blocked"], ["blocked"])];
  const ids = (q: Record<string, string>) => queryUnreachable(rows, q).filtered.map((r) => r.key);
  assert.deepEqual(ids({ tags: "dns,bot-blocked", sort: "site" }), ["k1", "k2", "k3"]);
  assert.deepEqual(ids({ tags: "dns,quick-check", match: "all" }), ["k2"]);
  assert.deepEqual(ids({ group: "blocked" }), ["k3"]);
  assert.deepEqual(ids({ hs: "dead" }), ["k1"]);
  assert.deepEqual(ids({ hs: "active", sort: "site" }), ["k2", "k3"]);
  const f = queryUnreachable(rows, { group: "blocked" }).facets;
  assert.equal(f.tagCounts.dns, 2, "tag counts ignore the other filters");
  assert.deepEqual([f.groupCounts.dead, f.groupCounts.blocked, f.dead, f.all], [2, 1, 1, 3]);
});

test("queryCookies filters and sorts; paginate finds the page with one cookie", () => {
  const entry = (key: string, sites: number, extra: Partial<CookieEntry> = {}): CookieEntry => ({
    key, pattern: key, names: [{ name: key, sites }], category: "analytics", otherCategories: [], kbMatch: [], domains: [], party: ["first"],
    expiresDays: { min: 1, max: 1, session: false }, sites: Array.from({ length: sites }, (_, i) => ({ siteId: `s${i}`, siteUrl: `https://s${i}.test/`, organization: "Org A", seen: { EU: ["S0"] }, names: [key] })),
    beforeChoice: 0, afterReject: 0, withGpc: 0, oneTrustGroups: [], oneTrustDescriptions: [], findings: [], findingCounts: {}, ...extra,
  });
  const entries = Array.from({ length: 60 }, (_, i) => entry(`c${i}`, i + 1, i === 5 ? { platform: "Test Analytics", beforeChoice: 2 } : {}));
  const { filtered, facets } = queryCookies(entries, {});
  assert.equal(filtered[0].key, "c59", "most sites first by default");
  assert.deepEqual(queryCookies(entries, { when: "before" }).filtered.map((e) => e.key), ["c5"]);
  assert.deepEqual(queryCookies(entries, { plat: "Test Analytics" }).filtered.map((e) => e.key), ["c5"]);
  assert.equal(queryCookies(entries, { plat: "-" }).filtered.length, 59);
  assert.equal(queryCookies(entries, { sort: "name" }).filtered[2].key, "c2", "natural order by name");
  assert.deepEqual([facets.all, facets.names, facets.platforms], [60, 60, ["Test Analytics"]]);
  const p = paginate(filtered, { size: "25" }, (e) => e.key === "c5");
  assert.equal(p.page, 2);
  assert.ok(p.rows.some((e) => e.key === "c5"));
});

test("issues: one line per check, and the subjects under a check with where each was found", () => {
  const f = (checkId: string, siteId: string, subject: string, extra: Record<string, unknown> = {}) => ({
    siteId, siteUrl: `https://${siteId}.test/`, businessUnit: "Org A", jurisdiction: "EU", checkId, severity: "high", subject, confidence: "confirmed", counted: true, ...extra,
  });
  const findings = [
    f("COOKIE_BEFORE_CONSENT", "a", "_ga_X1", { cookie: { pattern: "_ga_*", platform: "Google Analytics" } }),
    f("COOKIE_BEFORE_CONSENT", "a", "_ga_X2", { cookie: { pattern: "_ga_*", platform: "Google Analytics" } }),
    f("COOKIE_BEFORE_CONSENT", "b", "_ga_X3", { cookie: { pattern: "_ga_*", platform: "Google Analytics" } }),
    f("NO_REJECT_FIRST_LAYER", "c", "-", { severity: "critical" }),
    f("NO_REJECT_FIRST_LAYER", "d", "-", { severity: "critical", jurisdiction: "US" }),
    f("SCAN_BLOCKED", "e", "-", { severity: "info" }),
  ];
  const s = issueSummary(findings, {}, ["EU"]);
  assert.deepEqual(s.rows.map((r) => r.id), ["NO_REJECT_FIRST_LAYER", "COOKIE_BEFORE_CONSENT"], "worst severity first; info and unscored left out");
  assert.deepEqual([s.rows[1].sites, s.rows[1].findings, s.rows[1].subjects, s.rows[1].names], [2, 3, 1, 3]);
  assert.equal(issueSummary(findings, { info: "1" }, ["EU"]).rows.length, 3);
  assert.equal(issueSummary(findings, { jf: "" }, ["EU"]).rows[0].sites, 2, "all jurisdictions");
  const rows = issueRows(findings, "COOKIE_BEFORE_CONSENT", {}, ["EU"]);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].subject, rows[0].sites, rows[0].where.length, rows[0].where[0].names.length], ["_ga_*", 2, 2, 2]);
  assert.equal(issueRows(findings, "COOKIE_BEFORE_CONSENT", { cg: "name" }, ["EU"]).length, 3);
  assert.equal(issueRows(findings, "COOKIE_BEFORE_CONSENT", { cg: "platform" }, ["EU"])[0].subject, "Google Analytics");
});
