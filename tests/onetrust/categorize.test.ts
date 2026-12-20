// The cookie categorizer (docs/COOKIE-CATEGORIZER.md): votes from each source, the safe-side
// rule for Strictly Necessary, conflicts, decisions, model suggestions, grouping, and the eval.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-categorize-"));
const { categorize, evaluate, formatEval, oneTrustCategoryFor } = await import("../../onetrust/categorize");
const { buildGroups, groupKey, parseDecisionInputs, promotions, recordDecisions, loadDecisions, decisionsCsv } = await import("../../onetrust/decisions");
const { buildCookieUpdates } = await import("../../onetrust/jobs");
const { needsScriptPublish } = await import("../../onetrust/scripts");
const { classifyCookie } = await import("../../scanner/kb");

const row = (cookieName: string, host: string, domainName: string, extra: Record<string, unknown> = {}) => ({
  cookieId: `id-${cookieName}-${domainName}`, cookieName, host, domainName, domainId: `d-${domainName.split(".")[0]}`, description: null, currentCategory: "Unknown",
  discoveredAt: "2026-12-01T00:00:00", suggestedCategoryId: null, suggestedCategoryName: null, suggestionConfidence: null, suggestionReason: "", suggestionSource: null, ...extra,
}) as any;

test("a well-known cookie is high confidence from the cookie lists", () => {
  const c = categorize({ name: "_ga", host: ".one.example.com", websiteDomain: "one.example.com" });
  assert.equal(c.categoryId, "C0002");
  assert.equal(c.confidence, "high");
  assert.ok(c.votes.length >= 1);
});

test("the same cookie categorized on other OneTrust websites is a strong vote; disagreement there is a conflict", () => {
  const same = categorize({ name: "acme_pref", host: "a.example.org", websiteDomain: "a.example.org", elsewhere: [{ categoryId: "C0003", domainName: "b.example.org" }, { categoryId: "C0003", domainName: "c.example.org" }] });
  assert.equal(same.categoryId, "C0003");
  assert.equal(same.source, "onetrust");
  assert.notEqual(same.confidence, "low");
  const split = categorize({ name: "acme_pref", host: "a.example.org", websiteDomain: "a.example.org", elsewhere: [{ categoryId: "C0003", domainName: "b.example.org" }, { categoryId: "C0004", domainName: "c.example.org" }] });
  assert.match(split.conflict ?? "", /disagrees/);
  assert.notEqual(split.confidence, "high");
});

test("Strictly Necessary is never suggested on weak evidence, and only-after-Accept argues against it", () => {
  const weak = categorize({ name: "sessionid_x", host: "a.example.org", websiteDomain: "a.example.org", observed: { sites: 1, expiresDays: null, httpOnly: true, secure: true, party: "first", beforeChoice: true, onlyAfterAccept: false } });
  if (weak.categoryId === "C0001") assert.equal(weak.confidence, "low", "weak behaviour alone stays low");
  const afterAccept = categorize({ name: "acme_session", host: "a.example.org", websiteDomain: "a.example.org", description: "Strictly necessary session cookie",
    observed: { sites: 2, expiresDays: 365, httpOnly: false, secure: true, party: "first", beforeChoice: false, onlyAfterAccept: true } });
  assert.ok(afterAccept.votes.some((v) => v.against && v.categoryId === "C0001"), "a vote against Strictly Necessary");
  assert.notEqual(afterAccept.confidence, "high");
});

test("nothing known: no suggestion, ask the owner", () => {
  const c = categorize({ name: "zq81x", host: "a.example.org", websiteDomain: "a.example.org" });
  assert.equal(c.categoryId, null);
  assert.equal(c.confidence, null);
  assert.match(c.reason, /owner/);
});

test("a model suggestion alone is low confidence and needs review", () => {
  const c = categorize({ name: "zq81x", host: "a.example.org", websiteDomain: "a.example.org", model: { categoryId: "C0004", confidence: "high", reason: "looks like an ad id" } });
  assert.equal(c.categoryId, "C0004");
  assert.equal(c.confidence, "low");
  assert.equal(c.needsReview, true);
  const nec = categorize({ name: "zq81x", host: "a.example.org", websiteDomain: "a.example.org", model: { categoryId: "C0001", confidence: "high", reason: "x" } });
  assert.notEqual(nec.confidence, "high", "never enough on its own for Strictly Necessary");
});

test("a decision decides, and says so when strong sources disagree", () => {
  const c = categorize({ name: "_ga", host: ".a.example.org", websiteDomain: "a.example.org", decision: { categoryId: "C0003", by: "admin", at: "2026-12-01T00:00:00Z" } });
  assert.equal(c.categoryId, "C0003");
  assert.equal(c.decided, true);
  assert.match(c.conflict ?? "", /decision says Functional/);
});

test("social platforms map to Social Media", () => {
  assert.equal(oneTrustCategoryFor("marketing", "LinkedIn"), "C0005");
  assert.equal(oneTrustCategoryFor("marketing", "Facebook"), "C0004", "the Meta pixel is advertising");
  assert.equal(oneTrustCategoryFor("marketing", "Google Ads"), "C0004");
  assert.equal(oneTrustCategoryFor("necessary"), "C0001");
});

test("cookies are grouped by name and vendor across websites; first-party cookies by name", () => {
  assert.deepEqual(groupKey("_ga", ".one.example.com", "one.example.com"), { key: "_ga|first", domain: "first" });
  assert.equal(groupKey("IDE", ".doubleclick.net", "one.example.com").key, "IDE|doubleclick.net");
  const groups = buildGroups([
    row("_ga", ".one.example.com", "one.example.com"), row("_ga", ".two.example.com", "two.example.com"),
    row("IDE", ".doubleclick.net", "one.example.com"), row("zq81x", "one.example.com", "one.example.com"),
  ], { decisions: {} });
  assert.equal(groups.length, 3);
  assert.equal(groups.find((g) => g.name === "_ga")!.websites.length, 2);
  assert.equal(groups.find((g) => g.name === "zq81x")!.status, "open");
});

test("decisions: recorded once for every website, with an override; buildCookieUpdates groups by cookie id", () => {
  const rows = [row("_ga", ".one.example.com", "one.example.com"), row("_ga", ".two.example.com", "two.example.com"), row("nohash", "three.example.com", "three.example.com", { cookieId: null })];
  const groups = buildGroups(rows, { decisions: {} });
  const ga = groups.find((g) => g.name === "_ga")!;
  const p = parseDecisionInputs({ items: [{ key: ga.key, categoryId: "C0002", overrides: { "d-two": "C0003", "bad id!": "C0004" } }, { key: "nohash|first", categoryId: "C0003" }] });
  assert.ok(p.ok);
  assert.deepEqual(p.value[0].overrides, { "d-two": "C0003" }, "bad ids dropped");
  assert.equal(parseDecisionInputs({ items: [{ key: ga.key, categoryId: "C0009" }] }).ok, false);
  assert.equal(parseDecisionInputs({ items: [{ key: ga.key, status: "ask-owner" }] }).ok, true, "ask the owner needs no category");
  const { updates, unwritable } = buildCookieUpdates(p.value, groups);
  assert.deepEqual(updates.map((u) => [u.cookieId, u.domains.map((d) => [d.domainId, d.categoryId])]).sort(), [
    ["id-_ga-one.example.com", [["d-one", "C0002"]]],
    ["id-_ga-two.example.com", [["d-two", "C0003"]]],
  ]);
  assert.equal(unwritable.length, 1, "no cookie id: decided in the app only");
  recordDecisions(p.value, groups, "admin");
  const d = loadDecisions()[ga.key];
  assert.equal(d.categoryId, "C0002");
  assert.equal(d.by, "admin");
  const after = buildGroups(rows);
  assert.equal(after.find((g) => g.name === "_ga")!.status, "decided");
  assert.equal(after.find((g) => g.name === "_ga")!.websites.find((w) => w.domainName === "two.example.com")!.override, "C0003");
  assert.match(decisionsCsv(after), /_ga.*two\.example\.com.*Functional/);
});

test("a decided vendor cookie classifies in the Monitor too, and can be promoted to the reviewed list", () => {
  const rows = [row("acme_vendor_id", ".acmevendor.example", "one.example.com")];
  const groups = buildGroups(rows, { decisions: {} });
  recordDecisions([{ key: groups[0].key, status: "decided", categoryId: "C0004" }], groups, "admin");
  const k = classifyCookie("acme_vendor_id", ".acmevendor.example");
  assert.equal(k.category, "marketing");
  assert.equal(k.match, "reviewed");
  assert.notEqual(classifyCookie("acme_vendor_id", ".acmevendor.example", { decisions: false }).match, "reviewed");
  const pr = promotions().find((x) => x.n === "acme_vendor_id")!;
  assert.equal(pr.c, "marketing");
  assert.equal(pr.d, "acmevendor.example");
  assert.equal(promotions(undefined, [{ n: "acme_vendor_id" }]).length, promotions().length - 1, "names already in the list are left out");
});

test("a script needs a publish after a category change", () => {
  const r = { domainId: "d", domainName: "a.example.org", test: { publishStatus: "PUBLISHED", publishDate: "2026-12-01T00:00:00", publishVersion: "1", publishBy: "x" }, production: { publishStatus: "PUBLISHED", publishDate: "2026-12-01T00:00:00", publishVersion: "1", publishBy: "x" }, lastScannedDate: "2026-11-30T00:00:00" } as any;
  assert.equal(needsScriptPublish(r), false);
  assert.equal(needsScriptPublish({ ...r, categoryChangedAt: "2026-12-05T00:00:00Z" }), true);
});

test("the eval compares with OneTrust's own categories, without OneTrust's answer", () => {
  const r = evaluate([
    { name: "_ga", host: ".a.example.org", websiteDomain: "a.example.org", categoryId: "C0002" },
    { name: "_gid", host: ".a.example.org", websiteDomain: "a.example.org", categoryId: "C0002" },
    { name: "_fbp", host: ".a.example.org", websiteDomain: "a.example.org", categoryId: "C0004" },
    { name: "zq81x", host: "a.example.org", websiteDomain: "a.example.org", categoryId: "C0003" },
  ]);
  assert.equal(r.total, 4);
  assert.ok(r.suggested >= 2);
  assert.ok(r.agree >= 2);
  assert.match(formatEval(r), /Categorized cookies tested: 4/);
});
