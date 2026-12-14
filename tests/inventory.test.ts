import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-inv-"));
process.env.INVENTORY_ALWAYS_INCLUDE = "always.example.com";

const inv = await import("../scanner/inventory");
const { parseSitesCsv } = await import("../scanner/sites");

// Shaped like a registrar export: a title row, then contact columns the tool must never copy.
const REGISTRAR = [
  "Domain inventory export,,,,,,",
  "Domain Name,Extension,Business Unit,Status,Forwarding,Reg First Name,Reg Email",
  "example.com,com,Corporate,Active,No,Pat,pat@example.com",
  "example.net,net,Outdoors,Active,Yes,Pat,pat@example.com",
  "old-example.org,org,Corporate,Expired,No,Pat,pat@example.com",
  "always.example.com,com,Corporate,Active,No,Pat,pat@example.com",
].join("\n");

const DNS = [
  "ZoneName,ZoneId,Type,RecordName,Values,AliasTarget,HealthCheck",
  "example.com.,Z1,A,example.com.,192.0.2.10,,",
  "example.com.,Z1,MX,example.com.,1 mx.example.net.,,",
  "example.com.,Z1,TXT,example.com.,\"v=spf1 -all\",,",
  "example.com.,Z1,CNAME,www.example.com.,lb.example.net.,,",
  "example.com.,Z1,CNAME,help.example.com.,docs-host.example.org,,",
  "example.com.,Z1,A,shop.example.com.,,d111.cloudfront.example.,",
  "example.com.,Z1,CNAME,12345.example.com.,sendgrid.net.,,",
  "example.com.,Z1,CNAME,_abc.example.com.,_def.acm-validations.aws.,,",
  "example.com.,Z1,CNAME,links.example.com.,sendgrid.net,,",
  "example.com.,Z1,A,mail.example.com.,192.0.2.20,,",
  "example.com.,Z1,A,erp.example.com.,10.4.1.2,,",
  "example.com.,Z1,CNAME,\\040bad.example.com.,x.example.net,,",
  "example.com.,Z1,A,*.example.com.,192.0.2.30,,",
  "example.com.,Z1,A,api.example.com.,192.0.2.40,,",
  "example.com.,Z1,A,gone.example.com.,192.0.2.50,,",
  "example.com.,Z1,A,old.example.com.,192.0.2.60,,",
].join("\n");

test("detects inventory tabs", () => {
  assert.equal(inv.detectInventoryKind(REGISTRAR), "registrar");
  assert.equal(inv.detectInventoryKind(DNS), "dns");
  assert.equal(inv.detectInventoryKind("url,organization\nhttps://example.com,X"), null);
});

test("registrar tab: active domains only, contact columns never read", () => {
  const { candidates, skipped } = inv.fromRegistrar(REGISTRAR);
  assert.deepEqual(candidates.map((c) => c.host), ["example.com", "example.net", "always.example.com"]);
  assert.equal(candidates.find((c) => c.host === "example.net")!.forwarding, true);
  assert.equal(candidates[0].organization, "Corporate");
  assert.deepEqual(skipped, [{ name: "old-example.org", type: "domain", reason: "status Expired" }]);
  const csv = inv.toSiteListCsv(candidates);
  assert.ok(!/pat@|Pat/.test(csv), "contact details must not reach the output");
});

test("DNS tab: keeps website-shaped records, explains the rest", () => {
  const org = new Map([["example.com", "Corporate"]]);
  const { candidates, skipped } = inv.fromDns(DNS, org);
  assert.deepEqual(candidates.map((c) => c.host).sort(),
    ["api.example.com", "example.com", "gone.example.com", "help.example.com", "old.example.com", "shop.example.com", "www.example.com"]);
  assert.ok(candidates.every((c) => c.organization === "Corporate"));
  const why = Object.fromEntries(skipped.map((s) => [s.name, s.reason]));
  assert.match(why["12345.example.com"], /email-sending/);
  assert.match(why["_abc.example.com"], /verification/);
  assert.match(why["links.example.com"], /email or validation service/);
  assert.match(why["mail.example.com"], /service name/);
  assert.match(why["erp.example.com"], /internal address/);
  assert.match(why["*.example.com"], /wildcard/);
  assert.ok(skipped.some((s) => s.reason === "malformed record name"));
  assert.ok(skipped.some((s) => s.type === "MX"));
});

test("probe decides what to scan; the importer honors include", async () => {
  const reg = inv.fromRegistrar(REGISTRAR).candidates;
  const dns = inv.fromDns(DNS, new Map([["example.com", "Corporate"]])).candidates;
  const held = inv.fromRegistrar("Domain Name\nexample.org\n", { notOwned: true }).candidates;
  const cands = inv.mergeCandidates(reg, dns, held);
  assert.equal(cands.find((c) => c.host === "example.org")!.include, false);

  // Fake network: one answer per URL.
  const routes: Record<string, { status: number; location?: string; type?: string } | "dns" | "refused"> = {
    "https://example.com/": { status: 301, location: "https://www.example.com/" },
    "https://www.example.com/": { status: 200, type: "text/html; charset=utf-8" },
    "https://example.net/": { status: 302, location: "https://new.example.com/landing" },
    "https://new.example.com/landing": { status: 200, type: "text/html" },
    "https://help.example.com/": { status: 302, location: "https://vendor.example.org/" },
    "https://vendor.example.org/": { status: 200, type: "text/html" },
    "https://shop.example.com/": { status: 200, type: "text/html" },
    "https://api.example.com/": { status: 200, type: "application/json" },
    "https://gone.example.com/": "dns",
    "https://old.example.com/": "refused",
    "http://old.example.com/": "refused",
    "https://always.example.com/": "dns",
  };
  const fakeFetch = async (url: string) => {
    const r = routes[url];
    if (!r) throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    if (r === "dns") throw Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } });
    if (r === "refused") throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    return { status: r.status, headers: { get: (n: string) => (n === "location" ? r.location ?? null : n === "content-type" ? r.type ?? null : null) } };
  };
  const out = await inv.probeCandidates(cands, { fetch: fakeFetch, concurrency: 3 });
  const by = Object.fromEntries(out.map((c) => [c.host, c]));
  assert.equal(by["www.example.com"].include, true);
  assert.equal(by["example.com"].include, false);
  assert.match(by["example.com"].reason, /redirects to www\.example\.com \(scanned there\)/);
  assert.equal(by["new.example.com"].source, "redirect-target");
  assert.equal(by["new.example.com"].include, true);
  assert.match(by["help.example.com"].reason, /not in the inventory/);
  assert.equal(by["help.example.com"].include, false);
  assert.equal(by["shop.example.com"].include, true);
  assert.match(by["api.example.com"].reason, /not a web page/);
  assert.match(by["gone.example.com"].reason, /does not resolve/);
  assert.equal(by["old.example.com"].include, false);
  assert.equal(by["always.example.com"].include, true, "INVENTORY_ALWAYS_INCLUDE keeps a host");

  const csv = inv.toSiteListCsv(out);
  const { sites, report } = parseSitesCsv(csv);
  assert.deepEqual(sites.map((s) => s.host).sort(), ["always.example.com", "new.example.com", "shop.example.com", "www.example.com"]);
  assert.equal(report.excluded, out.length - 4);
  assert.equal(sites.find((s) => s.host === "shop.example.com")!.businessUnit, "Corporate");
});
