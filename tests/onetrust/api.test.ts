// The OneTrust module's API in the hub (docs/MERGE-PLAN.md §3.3–3.4), against a fake OneTrust:
// the snapshot and refresh job, roles, the server-side review, the write switch, the audit trail,
// one job at a time, the Secrets Manager secret and the Lambda tasks.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { SignJWT } from "jose";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-onetrust-"));
process.env.SCANNER_MODE = "cloud";
process.env.ONETRUST_HOST = "app.onetrust.com";
process.env.ONETRUST_CLIENT_ID = "client-1";
process.env.ONETRUST_SECRET_ARN = "arn:aws:secretsmanager:us-east-1:123456789012:secret:ccm-dev/onetrust";
delete process.env.ONETRUST_CLIENT_SECRET;
delete process.env.ONETRUST_WRITES;

const { app, setAuth } = await import("../../app");
const { createAuth } = await import("../../scanner/cloud/auth");
const jobs = await import("../../onetrust/jobs");
const settings = await import("../../onetrust/settings");
const { clearTokenCache } = await import("../../onetrust/client");

// ---------------------------------------------------------------- a fake OneTrust
const ONE = "11111111-1111-4111-8111-111111111111";
const TWO = "22222222-2222-4222-8222-222222222222";
const calls: { method: string; path: string; query: string; body?: unknown }[] = [];
let scopes = "COOKIE";
let published: Record<string, string> = {};
const websites = () => [
  { domainId: ONE, domainName: "one.example.com", status: "Completed", lastScannedDate: "2026-12-01T10:00:00", scheduledDateOfNextScan: null, orgName: "Org A", externalOrgId: "o1" },
  { domainId: TWO, domainName: "two.example.com", status: "Completed", lastScannedDate: "2026-12-02T10:00:00", scheduledDateOfNextScan: "2027-01-02T09:00:00", intervalType: "MONTH", timeInterval: 1, orgName: "Org B", externalOrgId: "o2" },
];
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const fakeOneTrust: typeof fetch = async (input, init) => {
  const u = new URL(String(input));
  assert.equal(u.host, "app.onetrust.com");
  const method = init?.method ?? "GET";
  let body: unknown;
  if (typeof init?.body === "string") body = JSON.parse(init.body);
  if (u.pathname === "/api/access/v1/oauth/token") {
    const form = init!.body as FormData;
    assert.equal(form.get("client_secret"), "secret-from-aws", "the secret comes from Secrets Manager");
    return json({ access_token: "tok", expires_in: 3600, "ot-scopes": scopes });
  }
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer tok");
  calls.push({ method, path: u.pathname, query: u.search, body });
  if (u.pathname === "/api/cmp/v1/webscans") return json({ content: websites(), totalPages: 1 });
  const details = u.pathname.match(/^\/api\/cmp\/v1\/domains\/([\w-]+)\/script-details$/);
  if (details) {
    const type = u.searchParams.get("scriptType")!;
    const at = published[`${details[1]}:${type}`];
    return json({ publishStatus: at ? "PUBLISHED" : "NOT_PUBLISHED", publishDate: at ?? null, publishVersion: at ? "1" : "", publishBy: at ? "someone" : "" });
  }
  if (/\/webscans\/domains\/[\w-]+\/scans$/.test(u.pathname)) return json({ content: [{ scanId: "scan-1", crawlEndDt: "2026-12-01T10:00:00" }], totalPages: 1 });
  if (u.pathname.endsWith("/scandelta")) return json({ addedCookies: [{ cookieName: "mystery_id", host: "one.example.com", categoryName: "Unknown", status: "NEW" }], removedCookies: [] });
  if (u.pathname === "/api/cmp/v1/webscans/languages/en/cookies/filter") return json({ content: [], totalPages: 1 });
  if (u.pathname === "/api/cmp/v1/webscans/domains/schedule") return json((body as any[]).map((x) => ({ entityId: x.domainId, success: true, message: "Scheduled" })));
  if (u.pathname === "/api/cmp/v1/domains/publish" && method === "PUT") {
    published[`${u.searchParams.get("website")}:${u.searchParams.get("scriptType")}`] = "2026-12-19T12:00:00";
    return json({});
  }
  return json({ message: `fake OneTrust: no ${method} ${u.pathname}` }, 404);
};
jobs.setOneTrustFetch(fakeOneTrust);
settings.setSecretReader(async (arn) => { assert.match(arn, /ccm-dev\/onetrust/); return "secret-from-aws"; });
// The background part, held until the test lets it run.
const started: string[] = [];
jobs.setOneTrustRunner(async (id) => { started.push(id); });
const runLast = () => jobs.runJob(started[started.length - 1]);

// ---------------------------------------------------------------- the hub, with sign-in
const srv = http.createServer(app);
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
const SESSION_SECRET = "s".repeat(40);
setAuth(await createAuth({
  publicUrl: BASE, issuer: "http://127.0.0.1:1", clientId: "c", clientSecret: "x", sessionSecret: SESSION_SECRET, scopes: "openid", groupsClaim: "groups",
  viewerGroups: [], adminGroups: ["privacy-admins"], oneTrustGroups: ["onetrust-admins"], sessionHours: 1,
}));
after(() => srv.close());

/** A session cookie as sign-in would set it (scanner/cloud/auth.ts). */
async function as(sub: string, roles: string[]) {
  const jwt = await new SignJWT({ sub, name: `User ${sub}`, roles }).setProtectedHeader({ alg: "HS256" }).setSubject(sub).setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode(SESSION_SECRET));
  return `ccm_session=${jwt}`;
}
const viewer = await as("v1", ["viewer"]);
const admin = await as("a1", ["viewer", "admin"]);
const ot = await as("o1", ["viewer", "onetrust"]);
const ot2 = await as("o2", ["viewer", "onetrust"]);
const call = async (p: string, cookie: string, body?: unknown) => {
  const r = await fetch(`${BASE}/api/onetrust${p}`, { method: body === undefined ? "GET" : "POST", headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};
const scheduleBody = (extra: Record<string, unknown> = {}) => ({ domains: [{ domainId: ONE, domainName: "one.example.com" }, { domainId: TWO, domainName: "two.example.com" }], geoLocation: "eastus", stagger: true, emailRecipient: "", dryRun: true, confirm: false, ...extra });
const publishBody = (extra: Record<string, unknown> = {}) => ({ domains: [{ domainId: ONE, domainName: "one.example.com" }], scriptType: "production", publishTestFirst: true, dryRun: true, confirm: false, ...extra });

// ---------------------------------------------------------------- tests

test("sign-in is required, and status says what is set up and what this user may do", async () => {
  const r = await fetch(`${BASE}/api/onetrust/status`);
  assert.equal(r.status, 401);
  const v = await call("/status", viewer);
  assert.equal(v.status, 200);
  assert.equal(v.body.configured, true);
  assert.equal(v.body.host, "app.onetrust.com");
  assert.equal(v.body.writes, true, "writes are on unless switched off");
  assert.deepEqual([v.body.canWrite, v.body.canRefresh], [false, false]);
  assert.deepEqual([(await call("/status", admin)).body.canWrite, (await call("/status", admin)).body.canRefresh], [false, true], "scanning admins may refresh, not change OneTrust");
  assert.deepEqual([(await call("/status", ot)).body.canWrite, (await call("/status", ot)).body.canRefresh], [true, true]);
  assert.ok(!JSON.stringify(v.body).includes("secret-from-aws"), "the secret is never returned");
});

test("not configured: the missing settings are named, and refresh is refused", async () => {
  const id = process.env.ONETRUST_CLIENT_ID;
  delete process.env.ONETRUST_CLIENT_ID;
  try {
    const s = await call("/status", viewer);
    assert.equal(s.body.configured, false);
    assert.deepEqual(s.body.missing, ["ONETRUST_CLIENT_ID"]);
    assert.equal((await call("/refresh", admin, {})).status, 503);
  } finally { process.env.ONETRUST_CLIENT_ID = id; }
});

test("reads come from the snapshot; a refresh job fills it", async () => {
  const empty = await call("/websites", viewer);
  assert.deepEqual([empty.body.websites, empty.body.refreshedAt], [[], null]);
  assert.equal((await call("/refresh", viewer, {})).status, 403, "viewers can't start OneTrust calls");
  const r = await call("/refresh", admin, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.job.state, "running");
  assert.equal(r.body.job.by.name, "User a1");
  const job = await runLast();
  assert.equal(job!.state, "done", JSON.stringify(job));
  const w = await call("/websites", viewer);
  assert.equal(w.body.websites.length, 2);
  assert.ok(w.body.refreshedAt);
  const s = await call("/scripts", viewer);
  assert.deepEqual(s.body.scripts.map((x: any) => x.domainName), ["one.example.com", "two.example.com"]);
  const c = await call("/unknown-cookies", viewer);
  assert.ok(c.body.cookies.some((x: any) => x.cookieName === "mystery_id"), JSON.stringify(c.body));
  const st = await call("/status", viewer);
  assert.equal(st.body.snapshot.websites.count, 2);
  assert.equal(st.body.job.state, "done");
});

test("a refresh of one part keeps the others", async () => {
  const before = (await call("/scripts", viewer)).body.refreshedAt;
  await call("/refresh", admin, { parts: ["websites"] });
  const job = await runLast();
  assert.deepEqual(job!.parts, ["websites"]);
  assert.equal((await call("/scripts", viewer)).body.refreshedAt, before);
});

test("one job at a time", async () => {
  const first = await call("/refresh", admin, {});
  assert.equal(first.status, 200);
  const second = await call("/refresh", admin, {});
  assert.equal(second.status, 409);
  assert.equal(second.body.job.id, first.body.job.id);
  await runLast();
  assert.equal((await call("/refresh", admin, {})).status, 200, "free again once it has finished");
  await runLast();
});

test("changing OneTrust needs the OneTrust admin role, not the admin role", async () => {
  for (const who of [viewer, admin]) {
    const r = await call("/schedule", who, scheduleBody());
    assert.equal(r.status, 403);
    assert.match(r.body.error, /OneTrust admins/);
    assert.equal((await call("/scripts/publish", who, publishBody())).status, 403);
  }
});

test("schedule: review, then apply exactly what was reviewed, recorded in the audit log", async () => {
  calls.length = 0;
  const review = await call("/schedule", ot, scheduleBody());
  assert.equal(review.status, 200);
  assert.equal(review.body.dryRun, true);
  assert.match(review.body.reviewId, /^[0-9a-f-]{36}$/);
  assert.equal(review.body.requests.length, 2);
  assert.ok(review.body.requests.every((x: any) => x.intervalType === "MONTH" && x.timeInterval === 1 && x.nextScanDate));
  assert.equal(calls.length, 0, "a review sends nothing to OneTrust");

  const apply = (extra: Record<string, unknown>, who = ot) => call("/schedule", who, scheduleBody({ dryRun: false, confirm: true, ...extra }));
  assert.match((await apply({})).body.error, /Review the change first/);
  assert.match((await apply({ reviewId: review.body.reviewId, stagger: false })).body.error, /selection changed/);
  assert.match((await apply({ reviewId: review.body.reviewId }, ot2)).body.error, /someone else/);
  assert.equal((await call("/schedule", ot, scheduleBody({ dryRun: false, confirm: false, reviewId: review.body.reviewId }))).status, 400);

  const ok = await apply({ reviewId: review.body.reviewId });
  assert.equal(ok.status, 202, JSON.stringify(ok.body));
  assert.equal(ok.body.job.kind, "schedule");
  assert.equal(calls.filter((c) => c.path.endsWith("/schedule")).length, 0, "the job sends it, not the request");
  const job = await runLast();
  assert.equal(job!.state, "done");
  assert.deepEqual([job!.ok, job!.failed], [2, 0]);
  const sent = calls.filter((c) => c.path === "/api/cmp/v1/webscans/domains/schedule").flatMap((c) => c.body as any[]);
  assert.deepEqual(sent, review.body.requests, "the reviewed requests, dates included");
  assert.equal((await apply({ reviewId: review.body.reviewId })).status, 409, "a review is used once");

  const log = (await call("/audit", viewer)).body.entries;
  const mine = log.filter((e: any) => e.jobId === job!.id);
  assert.deepEqual(mine.map((e: any) => e.phase), ["finished", "started"], "newest first");
  assert.equal(mine[1].by.name, "User o1");
  assert.equal(mine[1].request.websites.length, 2);
  assert.equal(mine[0].outcomes.length, 2);
  assert.ok(mine[0].outcomes.every((o: any) => o.success));
});

test("publish: test first, then production, and the snapshot row is updated", async () => {
  published = {};
  calls.length = 0;
  const review = await call("/scripts/publish", ot, publishBody());
  assert.deepEqual(review.body.requests, [{ domainId: ONE, domainName: "one.example.com", scriptType: "production", publishTestFirst: true }]);
  const ok = await call("/scripts/publish", ot, publishBody({ dryRun: false, confirm: true, reviewId: review.body.reviewId }));
  assert.equal(ok.status, 202);
  const job = await runLast();
  assert.equal(job!.state, "done");
  assert.deepEqual(calls.filter((c) => c.method === "PUT").map((c) => new URLSearchParams(c.query).get("scriptType")), ["test", "production"]);
  const row = (await call("/scripts", viewer)).body.scripts.find((x: any) => x.domainId === ONE);
  assert.equal(row.production.publishStatus, "PUBLISHED");
  const other = (await call("/scripts", viewer)).body.scripts.find((x: any) => x.domainId === TWO);
  assert.notEqual(other.production.publishStatus, "PUBLISHED", "only the published website changed");
});

test("ONETRUST_WRITES=false: reviews still work, applying is refused, a read-only credential is enough", async () => {
  process.env.ONETRUST_WRITES = "false";
  scopes = "COOKIE_READ";
  clearTokenCache();
  try {
    assert.equal((await call("/status", viewer)).body.writes, false);
    const review = await call("/schedule", ot, scheduleBody());
    assert.equal(review.body.writes, false);
    const apply = await call("/schedule", ot, scheduleBody({ dryRun: false, confirm: true, reviewId: review.body.reviewId }));
    assert.equal(apply.status, 403);
    assert.match(apply.body.error, /switched off/);
    await call("/refresh", admin, { parts: ["websites"] });
    assert.equal((await runLast())!.state, "done", "reads work with COOKIE_READ");
  } finally { delete process.env.ONETRUST_WRITES; scopes = "COOKIE"; clearTokenCache(); }
});

test("a credential without the COOKIE scope fails the refresh, and the snapshot keeps its rows", async () => {
  scopes = "COOKIE_READ";
  clearTokenCache();
  try {
    await call("/refresh", admin, {});
    const job = await runLast();
    assert.equal(job!.state, "failed");
    assert.match(job!.error!, /COOKIE scope/);
    const w = await call("/websites", viewer);
    assert.equal(w.body.websites.length, 2, "last good rows kept");
    assert.match(w.body.error, /COOKIE scope/);
  } finally { scopes = "COOKIE"; clearTokenCache(); }
});

test("the Lambda tasks: a job's background part, and the daily refresh", async () => {
  process.env.ALLOW_NO_AUTH = "1"; // the handler module would install sign-in from the environment; this test has its own
  const { handler } = await import("../../scanner/cloud/lambda-api");
  try {
    await call("/refresh", admin, { parts: ["websites"] });
    const out = await handler({ task: "onetrust", id: started[started.length - 1] }, {});
    assert.equal(out.state, "done");
    const daily = await handler({ task: "onetrust-refresh" }, {});
    assert.equal(daily.state, "done");
    assert.equal(jobs.loadJob()!.by.name, "schedule");
  } finally { delete process.env.ALLOW_NO_AUTH; }
});
