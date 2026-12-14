import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-imp-"));

const { importSites } = await import("../scanner/importer");
const { loadSites, parseSitesCsv, sitesToCsv, TEMPLATE_CSV } = await import("../scanner/sites");

const FIRST = [
  "url,organization,owners,max_pages",
  "https://www.example.com/,Marketing,Jane Doe,10",
  "https://help.example.com/,Support,,5",
].join("\n");

test("add and update: blank cells keep current values, nothing is removed", () => {
  importSites(FIRST, { mode: "replace", dryRun: false });
  const r = importSites(["url,organization,owners", "https://www.example.com/,Corporate Marketing,", "https://shop.example.com/,,"].join("\n"), { mode: "merge", dryRun: true });
  assert.equal(r.saved, false);
  assert.deepEqual(r.plan.added, ["https://shop.example.com/"]);
  assert.equal(r.plan.updated.length, 1);
  assert.deepEqual(r.plan.updated[0].fields, ["businessUnit"]);
  assert.deepEqual(r.plan.removed, []);
  assert.equal(r.plan.sites.length, 3);
  const www = r.plan.sites.find((s) => s.url === "https://www.example.com/")!;
  assert.deepEqual(www.ownerNames, ["Jane Doe"], "blank owners cell keeps the owner");
  assert.equal(www.maxPages, 10, "column not in the file keeps its value");
  assert.equal(loadSites().length, 2, "a preview saves nothing");
});

test("replace: sites not in the file are listed as removed", () => {
  const r = importSites("url\nhttps://www.example.com/\n", { mode: "replace", dryRun: false });
  assert.deepEqual(r.plan.removed, ["https://help.example.com/"]);
  assert.equal(r.plan.unchanged, 0, "replace takes the file's values, so www loses its organization");
  assert.equal(loadSites().length, 1);
});

test("re-importing the same file changes nothing", () => {
  importSites(FIRST, { mode: "replace", dryRun: false });
  const r = importSites(FIRST, { mode: "merge", dryRun: true });
  assert.equal(r.plan.added.length + r.plan.updated.length + r.plan.removed.length, 0);
  assert.equal(r.plan.unchanged, 2);
});

test("a domain inventory export is recognised and converted", () => {
  const dns = ["Record Name,Type,Value", "www.example.com,CNAME,example.edgekey.net", "example.com,MX,mail.example.com", "_dmarc.example.com,TXT,v=DMARC1"].join("\n");
  const r = importSites(dns, { mode: "merge", dryRun: true });
  assert.equal(r.converted?.kind, "dns");
  assert.ok(r.converted!.skippedRecords >= 1);
});

test("the current list and the template read back in", () => {
  const back = parseSitesCsv(sitesToCsv(loadSites()));
  assert.equal(back.sites.length, loadSites().length);
  assert.equal(back.report.invalid.length, 0);
  const tpl = parseSitesCsv(TEMPLATE_CSV);
  assert.ok(tpl.sites.length >= 2);
  assert.equal(tpl.report.invalid.length, 0);
});
