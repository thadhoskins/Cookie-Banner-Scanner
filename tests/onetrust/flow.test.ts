// The cookie categorizer, the join and onboarding through the app's API (docs/COOKIE-CATEGORIZER.md,
// docs/MERGE-PLAN.md §3.5–3.6), locally (no sign-in) against the fake OneTrust over HTTP:
// a refresh adds unmatched websites to the site list tagged new; unknown cookies come grouped
// with the evidence; confirmed categories are written back; "ask the owner" and the export;
// the coverage report; onboarding a live site to its script tag, held until its cookies are
// categorized; the Sites tab's Live default and OneTrust views; the Overview counts.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { ONE, startFakeOneTrust, THREE, TWO } from "../fixtures/onetrust";

const ot = await startFakeOneTrust();
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-otflow-"));
delete process.env.SCANNER_MODE;
process.env.ALLOW_LOCAL_ONETRUST = "1";
process.env.ONETRUST_HOST = ot.host;
process.env.ONETRUST_CLIENT_ID = "fake-client";
process.env.ONETRUST_CLIENT_SECRET = "fake-secret";
delete process.env.ONETRUST_SECRET_ARN;
delete process.env.ONETRUST_WRITES;
delete process.env.COOKIE_MODEL;

const { app } = await import("../../app");
const { recordEvent } = await import("../../scanner/health");
const { importSites } = await import("../../scanner/importer");
const { loadSites } = await import("../../scanner/sites");

let base = "";
let server: http.Server;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await ot.close();
  fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true });
});

async function call<T = any>(method: string, p: string, body?: unknown): Promise<{ status: number; body: T; text: string }> {
  const r = await fetch(base + p, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch { /* CSV */ }
  return { status: r.status, body: parsed, text };
}
const get = <T = any>(p: string) => call<T>("GET", p);
const postJson = <T = any>(p: string, b: unknown) => call<T>("POST", p, b);
async function waitJob(): Promise<any> {
  for (let i = 0; i < 200; i++) {
    const j = (await get("/api/onetrust/job")).body.job;
    if (j && j.state !== "running") return j;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("job did not finish");
}
const sent = (method: string, re: RegExp) => ot.calls.filter((c) => c.method === method && re.test(c.path));
const ok = (siteId: string) => recordEvent(siteId, { at: new Date().toISOString(), source: "check", outcome: "ok", tags: [] });
const reviewThenApply = async (p: string, input: object) => {
  const review = await postJson(p, { ...input, dryRun: true, confirm: false });
  assert.equal(review.status, 200, JSON.stringify(review.body));
  const applied = await postJson(p, { ...input, dryRun: false, confirm: true, reviewId: review.body.reviewId });
  assert.equal(applied.status, 202, JSON.stringify(applied.body));
  return { review: review.body, job: await waitJob() };
};

test("a refresh matches sites to websites and adds the unmatched websites to the site list, tagged new", async () => {
  importSites("url,name,organization\nhttps://one.example.com/,One,Org A\nhttps://four.example.org/,Four,Org A\nhttps://five.example.org/,Five,Org A\n", { mode: "merge", dryRun: false, by: "test" });
  for (const id of ["one-example-com", "four-example-org", "five-example-org"]) ok(id);
  assert.equal((await postJson("/api/onetrust/refresh", {})).status, 200);
  const job = await waitJob();
  assert.equal(job.state, "done", JSON.stringify(job));
  assert.deepEqual([...job.added].sort(), ["https://three.example.com/", "https://two.example.com/"]);
  const two = loadSites().find((s) => s.host === "two.example.com")!;
  assert.deepEqual(two.tags, ["new"]);
  assert.equal(two.addedFrom?.domainId, TWO);
  const history = (await get("/api/imports")).body.entries;
  assert.equal(history[0].source, "onetrust");
  assert.equal(history[0].added, 2);
  assert.equal(history[1].source, "file");
  assert.equal(history[1].by, "test");

  // Refreshing again adds nothing more.
  await postJson("/api/onetrust/refresh", {});
  assert.deepEqual((await waitJob()).added ?? [], []);
});

test("Sites: live sites by default, OneTrust views and the OneTrust column", async () => {
  const live = (await get("/api/results?page=0&size=0")).body;
  assert.deepEqual(live.rows.map((r: any) => r.site.host).sort(), ["five.example.org", "four.example.org", "one.example.com"], "new sites not checked yet aren't live");
  assert.equal(live.facets.live, 3);
  assert.equal(live.facets.all, 5);
  const one = live.rows.find((r: any) => r.site.host === "one.example.com");
  assert.equal(one.ot.link.domainId, ONE);
  assert.equal(one.ot.link.by, "host");
  assert.equal(one.ot.unknownCookies, 2);
  const checking = (await get("/api/results?page=0&size=0&online=all&ot=new-checking")).body.rows.map((r: any) => r.site.host).sort();
  assert.deepEqual(checking, ["three.example.com", "two.example.com"]);
  const notIn = (await get("/api/results?page=0&size=0&ot=not-in-onetrust")).body.rows.map((r: any) => r.site.host).sort();
  assert.deepEqual(notIn, ["five.example.org", "four.example.org"]);
  const att = (await get("/api/attention")).body;
  assert.equal(att.notInOneTrust, 2);
  assert.equal(att.newChecking, 2);
  assert.equal(att.unknownCookies >= 1, true);
});

test("unknown cookies come grouped with the evidence; the same cookie elsewhere in OneTrust is a vote", async () => {
  const r = (await get("/api/onetrust/unknown-cookies")).body;
  assert.equal(r.groups.length, 3);
  const ga = r.groups.find((g: any) => g.name === "_ga");
  assert.equal(ga.categorization.categoryId, "C0002");
  assert.ok(ga.categorization.votes.some((v: any) => v.source === "onetrust"), "categorized as Performance on two.example.com");
  assert.equal(ga.status, "open");
  assert.equal(r.perWebsite[ONE].unknown, 2);
  assert.equal(r.model.enabled, false);
  assert.equal((await postJson("/api/onetrust/cookies/suggest", {})).status, 400, "the model is off");
});

test("confirmed categories are reviewed, then written to OneTrust and recorded", async () => {
  const groups = (await get("/api/onetrust/unknown-cookies")).body.groups;
  const ga = groups.find((g: any) => g.name === "_ga");
  const { review, job } = await reviewThenApply("/api/onetrust/cookies/categorize", { items: [{ key: ga.key, categoryId: "C0002" }] });
  assert.equal(review.requests.updates.length, 1);
  assert.equal(review.requests.updates[0].request.path, "/api/cookiemanager/v1/cookies/ck-ga-1");
  assert.equal(job.state, "done", JSON.stringify(job));
  assert.equal(job.ok, 1);
  const put = sent("PUT", /\/api\/cookiemanager\/v1\/cookies\/ck-ga-1$/);
  assert.equal(put.length, 1);
  assert.deepEqual(put[0].body, { customCategoryName: "C0002", domainCookieCategoryList: [{ domainId: ONE, categoryId: "C0002" }] });
  const after = (await get("/api/onetrust/unknown-cookies")).body.groups.find((g: any) => g.name === "_ga");
  assert.equal(after.status, "written");
  // The website's script now needs a publish: its categories changed.
  const scripts = (await get("/api/onetrust/scripts")).body.scripts;
  assert.ok(scripts.find((s: any) => s.domainId === ONE).categoryChangedAt);
  const audit = (await get("/api/onetrust/audit")).body.entries;
  assert.ok(audit.some((e: any) => e.action === "categorize" && e.phase === "finished"));
});

test("a review applies only to what was reviewed", async () => {
  const groups = (await get("/api/onetrust/unknown-cookies")).body.groups;
  const zz = groups.find((g: any) => g.name === "zz_unknown_pref");
  const review = await postJson("/api/onetrust/cookies/categorize", { items: [{ key: zz.key, categoryId: "C0003" }], dryRun: true, confirm: false });
  const other = await postJson("/api/onetrust/cookies/categorize", { items: [{ key: zz.key, categoryId: "C0004" }], dryRun: false, confirm: true, reviewId: review.body.reviewId });
  assert.equal(other.status, 409);
  assert.equal((await postJson("/api/onetrust/cookies/categorize", { items: [{ key: "nope|first", categoryId: "C0004" }], dryRun: true, confirm: false })).status, 400);
});

test("ask the owner, save without OneTrust, reopen, and the export", async () => {
  const groups = (await get("/api/onetrust/unknown-cookies")).body.groups;
  const mystery = groups.find((g: any) => g.name === "mystery_id");
  const zz = groups.find((g: any) => g.name === "zz_unknown_pref");
  const before = ot.calls.length;
  assert.equal((await postJson("/api/onetrust/cookies/decisions", { items: [{ key: mystery.key, status: "ask-owner" }, { key: zz.key, categoryId: "C0003" }] })).status, 200);
  assert.equal(ot.calls.length, before, "nothing is sent to OneTrust");
  const now = (await get("/api/onetrust/unknown-cookies")).body.groups;
  assert.equal(now.find((g: any) => g.name === "mystery_id").status, "ask-owner");
  assert.equal(now.find((g: any) => g.name === "zz_unknown_pref").status, "decided");
  const csv = (await get("/api/onetrust/cookies/export.csv")).text;
  assert.match(csv, /zz_unknown_pref/);
  assert.match(csv, /mystery_id/);
  assert.equal((await postJson("/api/onetrust/cookies/reopen", { keys: [zz.key] })).status, 200);
  assert.equal((await get("/api/onetrust/unknown-cookies")).body.groups.find((g: any) => g.name === "zz_unknown_pref").status, "open");
});

test("coverage: live sites not in OneTrust, and a match corrected by hand", async () => {
  const c = (await get("/api/onetrust/coverage")).body;
  assert.deepEqual(c.notInOneTrust.map((r: any) => r.siteId).sort(), ["five-example-org", "four-example-org"]);
  assert.equal(c.websites, 3);
  assert.match((await get("/api/onetrust/coverage.csv")).text, /four\.example\.org/);
  // "No OneTrust website" for one.example.com, then back to the automatic match.
  assert.equal((await postJson("/api/onetrust/links", { siteId: "one-example-com", domainId: null })).status, 200);
  assert.equal((await get("/api/results?site=one-example-com")).body.ot.link, undefined);
  assert.equal((await postJson("/api/onetrust/links", { siteId: "one-example-com", domainId: "not-a-website" })).status, 400);
  assert.equal((await postJson("/api/onetrust/links", { siteId: "one-example-com", clear: true })).status, 200);
  assert.equal((await get("/api/results?site=one-example-com")).body.ot.link.domainId, ONE);
});

test("onboarding: reviewed, website created and scanned, published once its cookies are categorized, then the script tag", async () => {
  // five.example.org's first scan finds an unknown cookie; four.example.org's finds none.
  assert.equal((await postJson("/api/onetrust/onboard", { sites: [{ siteId: "one-example-com", externalOrgId: "org a" }], dryRun: true, confirm: false })).status, 400, "already in OneTrust");
  const four = await reviewThenApply("/api/onetrust/onboard", { sites: [{ siteId: "four-example-org", externalOrgId: "org a", orgName: "Org A", geoLocation: "eastus" }] });
  assert.equal(four.review.requests[0].steps[0].path, "/api/cookiemanager/v2/websites?externalOrgId=org%20a");
  assert.equal(four.job.state, "done", JSON.stringify(four.job));
  ot.newSiteCookies = [{ cookieId: "ck-new-5", cookieName: "five_pref", host: "five.example.org" }];
  await reviewThenApply("/api/onetrust/onboard", { sites: [{ siteId: "five-example-org", externalOrgId: "org a", orgName: "Org A", geoLocation: "northeurope" }] });
  ot.newSiteCookies = [];
  const state = async (id: string) => (await get("/api/onetrust/onboarding")).body.onboarding.find((o: any) => o.siteId === id);
  assert.equal((await state("four-example-org")).state, "scanning");
  assert.equal(sent("POST", /^\/api\/cookiemanager\/v2\/websites$/).length, 2);
  // The new website is linked to its site at once.
  const fourRow = (await get("/api/results?site=four-example-org")).body;
  assert.equal(fourRow.ot.link.by, "onboarding");

  assert.equal((await postJson("/api/onetrust/onboarding/advance", {})).status, 202);
  assert.equal((await waitJob()).state, "done");
  const f4 = await state("four-example-org");
  assert.equal(f4.state, "script-ready", JSON.stringify(f4.steps));
  assert.match(f4.scriptTag, /data-domain-script="44444444-4444-4444-8444-000000000001"/);
  const f5 = await state("five-example-org");
  assert.equal(f5.state, "cookies-to-review", "not published while a cookie is Unknown");
  assert.equal(f5.unknownLeft, 1);
  const publishes = sent("PUT", /\/api\/cmp\/v1\/domains\/publish$/).map((c) => new URLSearchParams(c.query).get("website"));
  assert.deepEqual(publishes, ["44444444-4444-4444-8444-000000000001", "44444444-4444-4444-8444-000000000001"], "test, then production, for four only");

  // Categorize five's cookie, then it moves on.
  const g = (await get("/api/onetrust/unknown-cookies")).body.groups.find((x: any) => x.name === "five_pref");
  assert.ok(g, "the first scan's unknown cookies are on the Unknown cookies page");
  await reviewThenApply("/api/onetrust/cookies/categorize", { items: [{ key: g.key, categoryId: "C0003" }] });
  await postJson("/api/onetrust/onboarding/advance", {});
  await waitJob();
  assert.equal((await state("five-example-org")).state, "script-ready");
  const c = (await get("/api/onetrust/coverage")).body;
  assert.deepEqual(c.notInOneTrust, [], "onboarded sites are covered");
  assert.equal((await get("/api/onetrust/status")).body.onboarding.ready, 2);
});

test("failed onboarding stops after five tries and can be retried", async () => {
  importSites("url,name\nhttps://six.example.org/,Six\n", { mode: "merge", dryRun: false });
  ok("six-example-org");
  // OneTrust answers every call with an error.
  const { advanceOnboarding, requestOnboarding, loadOnboarding } = await import("../../onetrust/onboarding");
  requestOnboarding({ sites: [{ siteId: "six-example-org", host: "six.example.org", externalOrgId: "org a", orgName: "Org A", geoLocation: "eastus" }], domains: [], dryRun: false, confirm: true }, "test");
  const failing: typeof fetch = async () => new Response(JSON.stringify({ message: "down" }), { status: 503 });
  const deps = { cfg: { host: ot.host, clientId: "x", clientSecret: "y" } as any, fetch: failing, groups: () => [], addCookies: () => undefined, link: () => undefined, audit: () => undefined };
  for (let i = 0; i < 5; i++) await advanceOnboarding(deps, { siteIds: ["six-example-org"] });
  const o = loadOnboarding()["six-example-org"];
  assert.equal(o.state, "failed");
  assert.equal(o.attempts, 5);
  assert.equal((await postJson("/api/onetrust/onboarding/six-example-org/retry", {})).status, 200);
  assert.equal(loadOnboarding()["six-example-org"].state, "requested");
  assert.equal((await postJson("/api/onetrust/onboarding/one-example-com/retry", {})).status, 400);
});
