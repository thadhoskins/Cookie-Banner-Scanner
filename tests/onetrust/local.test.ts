// The OneTrust module in the local app: no sign-in, the secret from .env, jobs run in the server
// process. Also the OneTrust admin role from Okta groups.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-onetrust-local-"));
delete process.env.SCANNER_MODE;
delete process.env.ONETRUST_SECRET_ARN;
delete process.env.ONETRUST_WRITES;
process.env.ONETRUST_HOST = "https://app.onetrust.com/";
process.env.ONETRUST_CLIENT_ID = "client-1";
process.env.ONETRUST_CLIENT_SECRET = "secret-from-env";

const { app } = await import("../../app");
const jobs = await import("../../onetrust/jobs");
const { rolesFor } = await import("../../scanner/cloud/auth");

const ID = "33333333-3333-4333-8333-333333333333";
const sent: unknown[] = [];
jobs.setOneTrustFetch(async (input, init) => {
  const u = new URL(String(input));
  const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
  if (u.pathname === "/api/access/v1/oauth/token") {
    assert.equal((init!.body as FormData).get("client_secret"), "secret-from-env");
    return json({ access_token: "tok", expires_in: 3600, "ot-scopes": "COOKIE" });
  }
  if (u.pathname === "/api/cmp/v1/webscans") return json({ content: [{ domainId: ID, domainName: "three.example.com", status: "Completed", lastScannedDate: null, scheduledDateOfNextScan: null, orgName: "Org", externalOrgId: "o" }], totalPages: 1 });
  if (u.pathname === "/api/cmp/v1/webscans/domains/schedule") { const b = JSON.parse(String(init!.body)); sent.push(...b); return json(b.map((x: any) => ({ entityId: x.domainId, success: true, message: "ok" }))); }
  return json({ content: [], totalPages: 1 });
});

const srv = http.createServer(app);
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/onetrust`;
after(() => srv.close());
const get = async (p: string) => (await fetch(`${BASE}${p}`)).json() as Promise<any>;
const post = async (p: string, body: unknown) => { const r = await fetch(`${BASE}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
async function finished() {
  for (let i = 0; i < 100; i++) {
    const { job } = await get("/job");
    if (job && job.state !== "running") return job;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("the job did not finish");
}

test("roles: the OneTrust admin group is separate from admin", () => {
  const cfg = { viewerGroups: ["v"], adminGroups: ["a"], oneTrustGroups: ["ot"] };
  assert.deepEqual(rolesFor(["ot"], cfg), ["viewer", "onetrust"], "OneTrust admins may read without being in a viewer group");
  assert.deepEqual(rolesFor(["a"], cfg), ["viewer", "admin"]);
  assert.deepEqual(rolesFor(["a", "ot"], cfg), ["viewer", "admin", "onetrust"]);
  assert.deepEqual(rolesFor(["a"], { viewerGroups: [], adminGroups: ["a"] }), ["viewer", "admin"], "no OneTrust groups set: nobody gets the role");
});

test("locally: no sign-in, the host is cleaned up, and the user may do everything", async () => {
  const s = await get("/status");
  assert.equal(s.configured, true);
  assert.equal(s.host, "app.onetrust.com");
  assert.deepEqual([s.canWrite, s.canRefresh, s.writes], [true, true, true]);
});

test("locally a refresh runs in the server process", async () => {
  const r = await post("/refresh", {});
  assert.equal(r.status, 200);
  const job = await finished();
  assert.equal(job.state, "done", JSON.stringify(job));
  assert.equal(job.by.name, "local");
  assert.equal((await get("/websites")).websites[0].domainName, "three.example.com");
});

test("locally a reviewed schedule is applied and audited as the local user", async () => {
  const body = { domains: [{ domainId: ID, domainName: "three.example.com" }], geoLocation: "northeurope", stagger: false, emailRecipient: "", dryRun: true, confirm: false };
  const review = await post("/schedule", body);
  assert.equal(review.status, 200);
  const apply = await post("/schedule", { ...body, dryRun: false, confirm: true, reviewId: review.body.reviewId });
  assert.equal(apply.status, 202, JSON.stringify(apply.body));
  const job = await finished();
  assert.equal(job.kind, "schedule");
  assert.equal(job.ok, 1);
  assert.deepEqual(sent, [{ domainId: ID, geoLocation: "northeurope", intervalType: "MONTH", timeInterval: 1 }]);
  const audit = (await get("/audit")).entries;
  assert.equal(audit[0].phase, "finished");
  assert.equal(audit[0].by.name, "local");
  assert.ok(fs.existsSync(path.join(process.env.DATA_DIR!, "onetrust", "audit.jsonl")));
});
