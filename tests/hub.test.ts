// The hub API in cloud mode: sign-in (against a fake OIDC provider), roles, cloud scans,
// rechecks, the reachability check, screenshots, and the Lambda handler's events.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-hub-"));
process.env.SCANNER_MODE = "cloud";
process.env.QUICK_CHECK_TIMEOUT_MS = "2000";
const { app, setAuth } = await import("../app");
const { createAuth, rolesFor } = await import("../scanner/cloud/auth");
const hub = await import("../scanner/cloud/hub");
const { MemoryBlobs, MemoryQueue } = await import("../scanner/cloud/transport");
const { parseSitesCsv, saveSites } = await import("../scanner/sites");
const { loadRun } = await import("../scanner/store");
import type { HubDeps } from "../scanner/cloud/dispatcher";

// ---------------------------------------------------------------- a fake IdP
const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
const codes = new Map<string, { nonce: string; groups: string[]; verifierHash: string }>();
let nextGroups: string[] = [];
let idpSecret = "s", storedSecret = "s";
const idp = http.createServer(async (req, res) => {
  const u = new URL(req.url!, `http://${req.headers.host}`);
  const json = (o: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (u.pathname === "/.well-known/openid-configuration") return json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks`, end_session_endpoint: `${ISSUER}/logout` });
  if (u.pathname === "/jwks") return json({ keys: [jwk] });
  if (u.pathname === "/authorize") {
    assert.equal(u.searchParams.get("code_challenge_method"), "S256");
    const code = `c${codes.size}`;
    codes.set(code, { nonce: u.searchParams.get("nonce")!, groups: nextGroups, verifierHash: u.searchParams.get("code_challenge")! });
    res.writeHead(302, { location: `${u.searchParams.get("redirect_uri")}?code=${code}&state=${u.searchParams.get("state")}` });
    return res.end();
  }
  if (u.pathname === "/token") {
    let body = ""; for await (const c of req) body += c;
    const p = new URLSearchParams(body);
    const c = codes.get(p.get("code")!);
    const [, pass] = Buffer.from(String(req.headers.authorization).replace(/^Basic /, ""), "base64").toString().split(":");
    if (decodeURIComponent(pass) !== idpSecret) return json({ error: "invalid_client" }, 401);
    const { createHash } = await import("node:crypto");
    if (!c || createHash("sha256").update(p.get("code_verifier")!).digest("base64url") !== c.verifierHash) return json({ error: "invalid_grant" }, 400);
    const id_token = await new SignJWT({ nonce: c.nonce, name: "Test User", email: "user@example.com", groups: c.groups })
      .setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(ISSUER).setAudience("client-1").setSubject("u1").setIssuedAt().setExpirationTime("5m").sign(privateKey);
    return json({ id_token, access_token: "x", token_type: "Bearer" });
  }
  res.writeHead(404); res.end();
});
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
const ISSUER = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;

// ---------------------------------------------------------------- the hub
const srv = http.createServer(app);
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
setAuth(await createAuth({ publicUrl: BASE, issuer: ISSUER, clientId: "client-1", clientSecret: "s", sessionSecret: "x".repeat(40), scopes: "openid", groupsClaim: "groups", viewerGroups: ["privacy-viewers", "privacy-admins"], adminGroups: ["privacy-admins"], sessionHours: 1 }, { reloadClientSecret: async () => storedSecret }));

const q = { us: { jobs: new MemoryQueue("us"), now: new MemoryQueue("us-now") }, eu: { jobs: new MemoryQueue("eu"), now: new MemoryQueue("eu-now") } };
const blobs = new MemoryBlobs();
const deps: HubDeps = {
  scanners: [{ id: "us", passId: "us", region: "us-east-1", maxTasks: 2, jobsPerTask: 30 }, { id: "eu", passId: "eu", region: "eu-central-1", maxTasks: 2, jobsPerTask: 30 }],
  channels: (id) => ({ ...q[id as "us" | "eu"], tasks: { start: async (n) => n, running: async () => 0 } }), blobs, bucket: "hub",
};
hub.setHubDeps(deps);
// The background invocation, held until the test lets it run.
let checks: string[] = [];
hub.setCheckRunner(async (id) => { checks.push(id); });
const { sites } = parseSitesCsv(["url,business_unit", "http://one.invalid/,Test", "http://two.invalid/,Test"].join("\n"));
saveSites(sites);

after(async () => { srv.close(); idp.close(); });

async function signIn(groups: string[]): Promise<string> {
  nextGroups = groups;
  const r1 = await fetch(`${BASE}/auth/login?next=/%23/runs`, { redirect: "manual" });
  assert.equal(r1.status, 302);
  const loginCookie = r1.headers.get("set-cookie")!.split(";")[0];
  assert.match(r1.headers.get("set-cookie")!, /HttpOnly; Secure; SameSite=Lax/);
  const r2 = await fetch(r1.headers.get("location")!, { redirect: "manual" });
  const r3 = await fetch(r2.headers.get("location")!, { redirect: "manual", headers: { cookie: loginCookie } });
  assert.equal(r3.status, 302, await r3.text());
  assert.equal(r3.headers.get("location"), "/#/runs");
  return r3.headers.getSetCookie().find((c) => c.startsWith("ccm_session="))!.split(";")[0];
}
const call = (p: string, cookie?: string, init: RequestInit = {}) => fetch(`${BASE}${p}`, { redirect: "manual", ...init, headers: { ...(cookie ? { cookie } : {}), "content-type": "application/json", ...(init.headers ?? {}) } });

test("roles from groups", () => {
  const cfg = { viewerGroups: ["v"], adminGroups: ["a"] };
  assert.deepEqual(rolesFor(["v"], cfg), ["viewer"]);
  assert.deepEqual(rolesFor(["a"], cfg), ["viewer", "admin"]);
  assert.deepEqual(rolesFor(["x"], cfg), []);
  assert.deepEqual(rolesFor([], { viewerGroups: [], adminGroups: [] }), ["viewer"], "no viewer groups: any signed-in user may read");
});

test("without a session: the API says 401 and screenshots go to sign-in", async () => {
  assert.equal((await call("/api/meta")).status, 401);
  const r = await call("/evidence/run/site/S0.jpg");
  assert.equal(r.status, 302);
  assert.match(r.headers.get("location")!, /^\/auth\/login\?next=/);
  assert.equal((await call("/api/meta", "ccm_session=forged.token.here")).status, 401);
});

test("a rotated client secret is read again when the sign-in service rejects the old one", async () => {
  idpSecret = storedSecret = "rotated-secret";
  try {
    assert.ok(await signIn(["privacy-viewers"]));
  } finally { idpSecret = storedSecret; }
});

test("someone outside the allowed groups can't sign in", async () => {
  nextGroups = ["other"];
  const r1 = await fetch(`${BASE}/auth/login`, { redirect: "manual" });
  const r2 = await fetch(r1.headers.get("location")!, { redirect: "manual" });
  const r3 = await fetch(r2.headers.get("location")!, { redirect: "manual", headers: { cookie: r1.headers.get("set-cookie")!.split(";")[0] } });
  assert.equal(r3.status, 403);
});

test("a viewer reads but can't start scans", async () => {
  const s = await signIn(["privacy-viewers"]);
  const meta = await (await call("/api/meta", s)).json();
  assert.equal(meta.localMode, false);
  assert.deepEqual(meta.user.roles, ["viewer"]);
  assert.deepEqual(meta.cloud.scanners.map((x: any) => [x.id, x.jurisdiction]), [["us", "US"], ["eu", "EU"]]);
  assert.equal((await call("/api/sites?page=1&size=25", s)).status, 200);
  const r = await call("/api/runs", s, { method: "POST", body: JSON.stringify({ passIds: ["eu"] }) });
  assert.equal(r.status, 403);
  assert.match((await r.json()).error, /Only admins/);
});

test("an admin starts, watches and cancels cloud scans; rechecks; screenshots link to the bucket", async () => {
  const s = await signIn(["privacy-admins"]);
  assert.equal((await call("/api/runs", s, { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" })).status, 403, "other origins refused");
  const r = await call("/api/runs", s, { method: "POST", headers: { origin: BASE }, body: JSON.stringify({ passIds: ["us", "eu"], maxPages: 5 }) });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.runs.length, 2);
  assert.equal(q.eu.jobs.size, 2);
  assert.equal(JSON.parse(q.eu.jobs.bodies()[0]).options.maxPages, 5);
  const meta = await (await call("/api/meta", s)).json();
  assert.ok(meta.activeRun, "a running cloud run shows as active");
  const c = await call(`/api/runs/${body.runs[1].id}/cancel`, s, { method: "POST" });
  assert.equal((await c.json()).state, "cancelled");
  assert.equal(loadRun(body.runs[1].id)!.state, "cancelled");

  // One site's reachability check (the old "recheck" address still works): a hub check of that site.
  checks = [];
  const rc = await (await call(`/api/sites/${sites[0].id}/recheck`, s, { method: "POST" })).json();
  assert.equal(rc.queued, true);
  assert.deepEqual(rc.job.siteIds, [sites[0].id]);
  await hub.runCheck(checks[0]);
  const one = (await (await call("/api/reachability/check", s)).json()).job;
  assert.deepEqual(one.rows.map((x: any) => [x.siteId, x.verdict]), [[sites[0].id, "down"]]);

  const ev = await call("/evidence/r1-us/site/S0-landing.jpg", s);
  assert.equal(ev.status, 302);
  assert.equal(ev.headers.get("location"), "memory://evidence/r1-us/site/S0-landing.jpg");
  assert.equal((await call("/evidence/..%2Fsecret", s)).status, 400);
  assert.equal((await call("/api/egress", s)).status, 404);
});

test("reachability check runs in the background on a chosen list and records health; offline sites it is not certain about get a confirming scan", async () => {
  const s = await signIn(["privacy-admins"]);
  checks = [];
  const health = await import("../scanner/health");
  const before = health.getHealth(sites[0].id).failures;
  const r = await (await call("/api/reachability/check", s, { method: "POST", body: JSON.stringify({ filter: "all" }) })).json();
  assert.equal(r.job.state, "running");
  assert.equal(r.job.total, 2);
  assert.equal((await call("/api/reachability/check", s, { method: "POST", body: JSON.stringify({ filter: "all" }) })).status, 409);
  assert.equal(checks.length, 1);
  await hub.runCheck(checks[0]);
  const got = await (await call("/api/reachability/check", s)).json();
  assert.equal(got.job.state, "done");
  assert.deepEqual(got.job.rows.map((x: any) => x.verdict), ["down", "down"]);
  assert.equal(got.job.rows.find((x: any) => x.siteId === sites[0].id).failures, before + 1);
  assert.equal(got.counts.all, 2);
  const h = await (await call(`/api/sites/${sites[0].id}/health`, s)).json();
  assert.equal(h.events.at(-1).source, "check");

  // An offline site the plain request can't settle: a scan from the home scanner confirms it.
  const { parseSitesCsv: parse } = await import("../scanner/sites");
  const up = parse(["url,business_unit", `${BASE}/,Test`].join("\n")).sites[0];
  saveSites([...sites, up]);
  try {
    for (let i = 0; i < 3; i++) health.recordEvent(up.id, { at: new Date().toISOString(), source: "scan", outcome: "fail", tags: ["timeout"] });
    checks = [];
    const nowBefore = q.us.now.size;
    const pasted = await (await call("/api/reachability/check", s, { method: "POST", body: JSON.stringify({ filter: "offline", list: "https://not-in-the-list.invalid/" }) })).json();
    assert.equal(pasted.job.total, 2, pasted.error);
    assert.deepEqual(pasted.job.adhoc, ["https://not-in-the-list.invalid/"]);
    await hub.runCheck(checks[0]);
    const job = (await (await call("/api/reachability/check", s)).json()).job;
    const row = job.rows.find((x: any) => x.siteId === up.id);
    assert.equal(row.verdict, "down", "the hub serves no page at / here (404)");
    assert.equal(row.confirmed, false, "a 404 to a plain request is not certain");
    assert.match(row.change, /confirming with a scan/);
    assert.equal(job.confirming, 1);
    assert.equal(q.us.now.size, nowBefore + 1, "the confirming scan is a priority job for the home scanner");
    assert.equal(health.getHealth(up.id).failures, 3, "the plain answer alone moves nothing");
    const adhoc = job.rows.find((x: any) => x.inList === false);
    assert.equal(adhoc.verdict, "down");
    assert.equal(health.getHealth(adhoc.siteId).events.length, 0, "pasted sites not in the list are not recorded");
  } finally { saveSites(sites); }
});

test("a self-registered scanner shows as pending; viewers can't approve it; an admin can", async () => {
  const env = { RESOURCE_PREFIX: "ccm-dev", ACCOUNT_ID: "123456789012" };
  const { applyRegistration } = await import("../scanner/cloud/registry");
  const r = await applyRegistration({
    v: 1, type: "scanner.register", scanner: "ca", passId: "california", region: "us-west-1", maxTasks: 2, jobsPerTask: 30, slots: 3,
    resources: {
      jobsQueueUrl: "https://sqs.us-west-1.amazonaws.com/123456789012/ccm-dev-ca-jobs.fifo", nowQueueUrl: "https://sqs.us-west-1.amazonaws.com/123456789012/ccm-dev-ca-now.fifo",
      cluster: "ccm-dev-ca", taskDefinition: "ccm-dev-scanner-ca", subnets: ["subnet-0a1b2c3d4e5f60718"], securityGroups: ["sg-0a1b2c3d4e5f60718"], spot: true,
    },
  } as any, env as any);
  assert.equal(r.state, "pending", r.note);
  const viewer = await signIn(["privacy-viewers"]);
  const list = await (await call("/api/scanners", viewer)).json();
  assert.equal(list.find((x: any) => x.id === "ca")?.state, "pending");
  assert.equal((await call("/api/scanners/ca/approve", viewer, { method: "POST" })).status, 403);
  const admin = await signIn(["privacy-admins"]);
  assert.equal((await call("/api/scanners/ca/approve", admin, { method: "POST", headers: { origin: "https://elsewhere.test" } })).status, 403);
  const ok = await call("/api/scanners/ca/approve", admin, { method: "POST" });
  assert.equal(ok.status, 200, await ok.clone().text());
  const body = await ok.json();
  assert.equal(body.scanner.state, "approved");
  assert.equal(body.scanner.decidedBy, "user@example.com");
  assert.equal((await call("/api/scanners/nobody/approve", admin, { method: "POST" })).status, 404);
  const off = await (await call("/api/scanners/ca/disable", admin, { method: "POST" })).json();
  assert.equal(off.scanner.state, "disabled");
});

test("the Lambda handler: scheduled sweeps and web requests", async () => {
  process.env.ALLOW_NO_AUTH = "1";
  const before = q.eu.jobs.size;
  const { handler } = await import("../scanner/cloud/lambda-api");
  setAuth(null); // the handler module would install sign-in from the environment; this test has none
  const out = await handler({ task: "sweep", passIds: ["eu"] }, {});
  assert.equal(out.runs.length, 1);
  assert.equal(q.eu.jobs.size, before + 2);
  const res = await handler({ version: "2.0", routeKey: "$default", rawPath: "/api/meta", rawQueryString: "", headers: { host: "x" },
    requestContext: { http: { method: "GET", path: "/api/meta", sourceIp: "127.0.0.1" }, stage: "$default" }, isBase64Encoded: false }, {});
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body).cloud.scanners.map((x: any) => `${x.id}:${x.state}`), ["us:approved", "eu:approved", "ca:disabled"]);
});
