import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-reach-"));

const R = await import("../scanner/reachability");
const { importSites } = await import("../scanner/importer");
const { parseSitesCsv } = await import("../scanner/sites");
import type { SiteScan } from "../scanner/types";

const site = (host: string) => parseSitesCsv(`url,organization\nhttps://${host}/,Org\n`).sites[0];
function scan(siteId: string, j: string, over: Partial<SiteScan> = {}, blocked?: { kind: any; detail: string }): SiteScan {
  return {
    runId: "r1", siteId, siteUrl: "", jurisdiction: j, passId: "x", geoMethod: "vpn" as any, live: { live: true },
    scenarios: [{ scenario: "S0", blocked } as any], findings: [], status: "compliant", cmpVendor: "none",
    startedAt: "2026-12-01T00:00:00Z", finishedAt: "2026-12-01T00:00:00Z", ruleSetVersion: "t", ...over,
  };
}

test("reasons map to tags", () => {
  assert.deepEqual(R.tagsForReason("net::ERR_NAME_NOT_RESOLVED"), ["dns"]);
  assert.deepEqual(R.tagsForReason("HTTP 404 on start page", 404), ["not-found"]);
  assert.deepEqual(R.tagsForReason("Parked domain"), ["parked"]);
  assert.deepEqual(R.tagsForReason("ERR_CERT_DATE_INVALID"), ["tls"]);
  assert.deepEqual(R.tagsForReason("HTTPS: timed out; HTTP: connection refused").sort(), ["connection", "timeout"]);
  assert.deepEqual(R.tagsForReason("server error 503"), ["server-error"]);
});

test("each scan is classified; blocked and redirect count as unreachable", () => {
  assert.equal(R.classifyScan(scan("a", "EU")).reachable, true);
  const bot = R.classifyScan(scan("a", "EU", {}, { kind: "challenge", detail: "Cloudflare challenge" }));
  assert.deepEqual(bot.tags, ["bot-blocked"]);
  const red = R.classifyScan(scan("a", "EU", { findings: [{ checkId: "REDIRECTS_OFF_SITE", severity: "medium", subject: "-", message: "Start page redirects to https://other.example.com/", evidence: { finalUrl: "https://other.example.com/" }, source: "rule" }] }));
  assert.deepEqual(red.tags, ["redirects-away"]);
  assert.equal(red.finalUrl, "https://other.example.com/");
  const err = R.classifyScan(scan("a", "EU", { error: "something broke" }));
  assert.deepEqual(err.tags, ["scan-error"]);
});

test("a site with several problems gets every tag, and 'some locations only' when it worked elsewhere", () => {
  const a = site("a.example.com"), b = site("b.example.com"), c = site("c.example.com"), d = site("d.example.com");
  const latest = [
    scan(a.id, "EU", { live: { live: false, reason: "ERR_NAME_NOT_RESOLVED" } }),
    scan(a.id, "US-CA", { live: { live: false, reason: "HTTP 404 on start page", status: 404 } }),
    scan(b.id, "EU", {}, { kind: "http-403", detail: "Forbidden" }),
    scan(b.id, "US-CA"),
    scan(c.id, "EU"),
  ];
  const r = R.buildUnreachable([a, b, c, d], latest, []);
  assert.equal(r.rows.length, 2);
  assert.equal(r.notScanned, 1);
  const ra = r.rows.find((x) => x.siteId === a.id)!;
  assert.deepEqual(ra.tags, ["dns", "not-found"]);
  assert.deepEqual(ra.groups, ["dead"]);
  const rb = r.rows.find((x) => x.siteId === b.id)!;
  assert.deepEqual(rb.tags, ["bot-blocked", "some-locations"]);
  assert.deepEqual(rb.locations.map((l) => [l.jurisdiction, l.reachable]), [["EU", false], ["US-CA", true]]);
});

test("imports keep rows with no URL, bad URLs and hosts the inventory check found dead", () => {
  const csv = [
    "url,organization,owners,include,probe,reason",
    "https://www.example.com/,Org A,Pat,,,",
    ",Org B,Sam,,,",
    "not a url,Org C,,,,",
    "https://gone.example.com/,Org D,,no,not-live,name does not resolve",
    "https://moved.example.com/,Org D,,no,redirect,redirects to www.example.com (scanned there)",
    ",,,,,",
  ].join("\n");
  importSites(csv, { mode: "replace", dryRun: false });
  const p = R.loadListProblems();
  assert.deepEqual(p.map((x) => x.kind).sort(), ["empty-url", "invalid-url", "inventory-dead"]);
  const rep = R.buildUnreachable([], [], p);
  const empty = rep.rows.find((x) => x.tags.includes("empty-url"))!;
  assert.equal(empty.organization, "Org B");
  assert.deepEqual(empty.owners, ["Sam"]);
  assert.deepEqual(rep.rows.find((x) => x.source === "inventory")!.tags, ["dns", "inventory-check"]);
  // Add-and-update keeps earlier problems; a dry run saves nothing; replace starts over.
  importSites("url,organization\n,Org E\n", { mode: "merge", dryRun: true });
  assert.equal(R.loadListProblems().length, 3);
  importSites("url,organization\nhttps://www.example.com/,Org A\n,Org E\n", { mode: "merge", dryRun: false });
  assert.equal(R.loadListProblems().length, 4);
  importSites("url\nhttps://www.example.com/\n", { mode: "replace", dryRun: false });
  assert.equal(R.loadListProblems().length, 0);
});

test("an inventory-dead host drops off once it is in the list (its scans tell the story)", () => {
  const p = [{ kind: "inventory-dead" as const, row: 2, url: "https://gone.example.com/", reason: "name does not resolve", importedAt: "2026-12-01T00:00:00Z" }];
  assert.equal(R.buildUnreachable([site("gone.example.com")], [], p).rows.length, 0);
});

test("inventory check: a redirect to a page that returns 404 is reported with both", async () => {
  const inv = await import("../scanner/inventory");
  const routes: Record<string, { status: number; location?: string }> = {
    "https://access.example.com/": { status: 301, location: "https://products.example.com/en/access" },
    "https://products.example.com/en/access": { status: 404 },
  };
  const fakeFetch = async (url: string) => {
    const r = routes[url] ?? { status: 200 };
    return { status: r.status, headers: { get: (n: string) => (n === "location" ? r.location ?? null : n === "content-type" ? "text/html" : null) } };
  };
  const cands = [
    { host: "access.example.com", organization: "Org", source: "dns" as const, include: true, reason: "DNS CNAME record", trimbleOwned: true },
    { host: "products.example.com", organization: "Org", source: "dns" as const, include: true, reason: "DNS CNAME record", trimbleOwned: true },
  ];
  const out = await inv.probeCandidates(cands as any, { fetch: fakeFetch as any });
  const a = out.find((c) => c.host === "access.example.com")!;
  assert.equal(a.include, false);
  assert.equal(a.reason, "redirects to https://products.example.com/en/access, which returns 404");
  assert.equal(out.length, 2, "the broken target isn't added as a site to scan");
  importSites(inv.toSiteListCsv(out), { mode: "replace", dryRun: false });
  const row = R.buildUnreachable([], [], R.loadListProblems()).rows.find((r) => r.host === "access.example.com")!;
  assert.deepEqual(row.tags, ["not-found", "broken-redirect", "redirects-away", "inventory-check"]);
});

test("apex ↔ www redirects aren't 'redirects away'", () => {
  const a = site("example.org");
  const s = scan(a.id, "EU", { siteUrl: a.url, live: { live: true, redirects: [{ url: a.url, status: 301 }, { url: "https://www.example.org/", status: 200 }] } });
  assert.equal(R.classifyScan(s).reachable, true);
});
