// Joining sites to OneTrust websites (docs/MERGE-PLAN.md §3.5), new sites from OneTrust (§3.6),
// whether a site is live, and the model's suggestions (docs/COOKIE-CATEGORIZER.md §11).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-join-"));
const { joinSites } = await import("../../onetrust/join");
const { dueForNewCheck, newState, awaitingCheck, afterScan, untagDead } = await import("../../scanner/newsites");
const { liveness } = await import("../../scanner/liveness");
const { itemsToAsk, setModelCall, suggestAll, loadSuggestions, modelSettings, promptFor, DEFAULT_MODEL } = await import("../../onetrust/model");
const { buildGroups } = await import("../../onetrust/decisions");
const { saveSites, loadSites } = await import("../../scanner/sites");

const site = (host: string, extra: Record<string, unknown> = {}) => ({
  id: host.replace(/[^a-z0-9]+/g, "-"), url: `https://${host}/`, host, pathPrefix: "/", name: host, businessUnit: "", ownerNames: [], environment: "production",
  archivedOrg: false, trimbleOwned: true, seedPaths: [], excludePaths: [], ...extra,
}) as any;
const web = (domainId: string, domainName: string) => ({ domainId, domainName, status: "", lastScannedDate: null, scheduledDateOfNextScan: null, intervalType: null, timeInterval: null, orgName: "Org", externalOrgId: "org" }) as any;

test("join: by hand, by the script the page loads, by host, by the www twin, then by domain (a guess)", () => {
  const sites = [site("a.example.org"), site("www.b.example.org"), site("shop.example.com"), site("d.example.org"), site("e.example.org"), site("f.example.org")];
  const websites = [web("W-A", "a.example.org"), web("W-B", "b.example.org"), web("W-C", "example.com"), web("W-D", "other.example.org"), web("W-X", "x.example.org")];
  const scripts = new Map([["d-example-org", "w-d"]]);
  const manual = { "e-example-org": { domainId: "W-X", by: "admin", at: "2026-12-01T00:00:00Z" }, "f-example-org": { domainId: null, by: "admin", at: "2026-12-01T00:00:00Z" } };
  const j = joinSites(sites, websites, scripts, manual);
  assert.equal(j.bySite["a-example-org"].by, "host");
  assert.equal(j.bySite["www-b-example-org"].by, "www");
  assert.equal(j.bySite["shop-example-com"].by, "domain");
  assert.equal(j.bySite["d-example-org"].by, "script");
  assert.equal(j.bySite["e-example-org"].by, "manual");
  assert.equal(j.bySite["f-example-org"], undefined, "no OneTrust website, set by hand");
  assert.deepEqual(j.unmatched.map((w) => w.domainId), ["W-C"], "a domain-only guess doesn't count as matched");
});

test("join: several sites to one website, a page with another website's script, and removed websites", () => {
  const sites = [site("a.example.org"), site("www.a.example.org"), site("g.example.org", { addedFrom: { source: "onetrust", domainId: "GONE", at: "2026-12-01T00:00:00Z" } }), site("h.example.org")];
  const websites = [web("W-A", "a.example.org"), web("W-H", "h.example.org"), web("W-Z", "z.example.org")];
  const j = joinSites(sites, websites, new Map([["h-example-org", "w-z"]]), { "i-example-org": { domainId: "GONE2", by: "x", at: "" } });
  assert.deepEqual(j.byWebsite["W-A"].sort(), ["a-example-org", "www-a-example-org"]);
  assert.equal(j.bySite["h-example-org"].domainId, "W-Z", "the script the page loads wins over the host");
  assert.deepEqual(j.removed.map((r) => r.siteId), ["g-example-org"]);
  // Onboarding created a website after the list was loaded: still linked.
  const k = joinSites([site("n.example.org")], websites, new Map(), { "n-example-org": { domainId: "NEW", by: "x", at: "2026-12-10T00:00:00Z", kind: "onboarding" } }, { websitesAt: "2026-12-09T00:00:00Z" });
  assert.equal(k.bySite["n-example-org"].by, "onboarding");
  assert.deepEqual(k.removed, []);
  const later = joinSites([site("n.example.org")], websites, new Map(), { "n-example-org": { domainId: "NEW", by: "x", at: "2026-12-10T00:00:00Z", kind: "onboarding" } }, { websitesAt: "2026-12-11T00:00:00Z" });
  assert.deepEqual(later.removed.map((r) => r.domainId), ["NEW"], "loaded since and not there: removed");
});

test("new sites: checked every other day until online, no scans before, the tag comes off after a scan or when dead", () => {
  const now = Date.parse("2026-12-20T12:00:00Z");
  const s1 = site("n1.example.org", { tags: ["new"] }), s2 = site("n2.example.org", { tags: ["new"] }), s3 = site("n3.example.org", { tags: ["new"] }), s4 = site("n4.example.org");
  const ev = (at: string, outcome: "ok" | "fail") => ({ at, source: "check", outcome, tags: [] });
  const health: any = {
    "n2-example-org": { state: "failing", failures: 1, events: [ev("2026-12-19T12:00:00Z", "fail")] },
    "n3-example-org": { state: "failing", failures: 1, events: [ev("2026-12-18T11:30:00Z", "fail")] },
  };
  assert.deepEqual(dueForNewCheck([s1, s2, s3, s4], health, now).map((s) => s.id), ["n1-example-org", "n3-example-org"], "never checked, or two days ago");
  assert.equal(newState(s1, undefined), "checking");
  assert.equal(newState(s1, { state: "active", lastOkAt: "2026-12-20T00:00:00Z" } as any), "ready");
  assert.equal(newState(s1, { state: "dead" } as any), null);
  assert.equal(newState(s4, undefined), null);
  assert.deepEqual([...awaitingCheck([s1, s2, s4], health)].sort(), ["n1-example-org", "n2-example-org"]);
  saveSites([s1, s2, s3]);
  afterScan({ siteId: "n1-example-org", status: "redirected" } as any);
  assert.deepEqual(loadSites().find((s) => s.id === "n1-example-org")!.tags, ["new"], "a redirect-only scan is not a real scan");
  afterScan({ siteId: "n1-example-org", status: "compliant" } as any);
  assert.equal(loadSites().find((s) => s.id === "n1-example-org")!.tags, undefined);
  assert.equal(untagDead({ "n2-example-org": { state: "dead" } } as any), 1);
  assert.equal(loadSites().find((s) => s.id === "n2-example-org")!.tags, undefined);
});

test("liveness: the newer of the latest scan and the latest check decides", () => {
  const scan = (status: string, at: string) => ({ status, finishedAt: at });
  const ev = (at: string, outcome: "ok" | "fail" | "neutral", tags: string[] = [], source = "check") => ({ at, outcome, tags, source }) as any;
  assert.equal(liveness([], undefined), "unknown");
  assert.equal(liveness([scan("compliant", "2026-12-01")], undefined), "live");
  assert.equal(liveness([scan("not-testable", "2026-12-01")], undefined), "live", "a bot wall answered: the site is there");
  assert.equal(liveness([scan("redirected", "2026-12-01")], undefined), "redirected");
  assert.equal(liveness([scan("not-live", "2026-12-01")], undefined), "down");
  assert.equal(liveness([scan("compliant", "2026-12-01")], { state: "failing", failures: 1, events: [ev("2026-12-05", "fail", ["redirects-away"])] }), "redirected");
  assert.equal(liveness([scan("not-live", "2026-12-01")], { state: "active", failures: 0, events: [ev("2026-12-05", "ok")] }), "live");
  assert.equal(liveness([scan("compliant", "2026-12-10")], { state: "failing", failures: 1, events: [ev("2026-12-05", "fail")] }), "live", "the scan is newer");
  assert.equal(liveness([scan("compliant", "2026-12-01")], { state: "active", failures: 0, events: [ev("2026-12-05", "neutral"), ev("2026-12-06", "fail", [], "manual")] }), "live", "neutral and manual events don't decide");
  assert.equal(liveness([scan("compliant", "2026-12-10")], { state: "dead", failures: 3 }), "down");
});

test("model: off by default; only open cookies at low or no confidence are asked; answers are stored", async () => {
  assert.equal(modelSettings({}).enabled, false);
  assert.equal(modelSettings({ COOKIE_MODEL: "bedrock" }).model, DEFAULT_MODEL);
  assert.equal(modelSettings({ COOKIE_MODEL: "bedrock", COOKIE_MODEL_ID: "m", AWS_REGION: "eu-central-1" }).region, "eu-central-1");
  const r = (cookieName: string, host: string) => ({ cookieId: "x", cookieName, host, domainName: "a.example.org", domainId: "d", description: null, currentCategory: "Unknown", discoveredAt: null, suggestedCategoryId: null, suggestedCategoryName: null, suggestionConfidence: null, suggestionReason: "", suggestionSource: null }) as any;
  const groups = buildGroups([r("_ga", ".a.example.org"), r("zq81x", "a.example.org"), r("qq_pref", "a.example.org")], { decisions: {} });
  const items = itemsToAsk(groups, {});
  assert.deepEqual(items.map((i) => i.name).sort(), ["qq_pref", "zq81x"], "a high-confidence cookie isn't asked about");
  assert.doesNotMatch(promptFor(items[0]), /value"?:\s*"[^"]/i, "no cookie values in the prompt");
  const seen: string[] = [];
  setModelCall(async (item) => { seen.push(item.name); if (item.name === "qq_pref") throw new Error("throttled"); return { categoryId: "C0003", confidence: "medium", reason: "a preference" }; });
  const out = await suggestAll(items, { model: "test-model" });
  assert.equal(out.asked, 2);
  assert.equal(out.answered, 1);
  assert.equal(out.failed[0].key, "qq_pref|first");
  const stored = loadSuggestions();
  assert.equal(stored["zq81x|first"].categoryId, "C0003");
  assert.equal(stored["zq81x|first"].model, "test-model");
  assert.deepEqual(itemsToAsk(groups).map((i) => i.name), ["qq_pref"], "not asked twice");
  const after = buildGroups([r("zq81x", "a.example.org")], { decisions: {}, models: { "zq81x|first": stored["zq81x|first"] } });
  assert.equal(after[0].categorization.categoryId, "C0003");
  assert.equal(after[0].categorization.needsReview, true);
});
