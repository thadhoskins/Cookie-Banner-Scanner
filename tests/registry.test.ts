// Scanners register themselves with the hub; an admin approves them; the hub then sends them work.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccm-registry-"));
process.env.DATA_DIR = dataDir;
const ENV = { RESOURCE_PREFIX: "ccm-dev", ACCOUNT_ID: "123456789012", PREAPPROVED_SCANNERS: JSON.stringify([{ id: "eu", passId: "eu", region: "eu-central-1" }]) };
Object.assign(process.env, ENV);
const { applyReportText } = await import("../scanner/cloud/ingest");
const R = await import("../scanner/cloud/registry");
const { startCloudRuns } = await import("../scanner/cloud/dispatcher");
const { MemoryBlobs, MemoryQueue } = await import("../scanner/cloud/transport");
const { parseSitesCsv, saveSites } = await import("../scanner/sites");
import type { HubDeps } from "../scanner/cloud/dispatcher";

const reg = (id: string, passId: string, region: string, over: Record<string, any> = {}) => JSON.stringify({
  v: 1, type: "scanner.register", scanner: id, passId, region, maxTasks: 4, jobsPerTask: 30, slots: 3,
  resources: {
    jobsQueueUrl: `https://sqs.${region}.amazonaws.com/123456789012/ccm-dev-${id}-jobs.fifo`, nowQueueUrl: `https://sqs.${region}.amazonaws.com/123456789012/ccm-dev-${id}-now.fifo`,
    cluster: `ccm-dev-${id}`, taskDefinition: `ccm-dev-scanner-${id}`, subnets: ["subnet-0a1b2c3d4e5f60718"], securityGroups: ["sg-0a1b2c3d4e5f60718"], spot: true,
  },
  stack: `Ccm-dev-Scanner-${id}`, imageVersion: "abc1234", ...over,
});
const queues = new Map<string, { jobs: InstanceType<typeof MemoryQueue>; now: InstanceType<typeof MemoryQueue>; started: number }>();
const deps: HubDeps = {
  get scanners() { return R.approvedScanners(); },
  channels: (id) => {
    if (!R.approvedScanners().some((s) => s.id === id)) throw new Error(`Scanner ${id} is not approved`);
    if (!queues.has(id)) queues.set(id, { jobs: new MemoryQueue(id), now: new MemoryQueue(`${id}-now`), started: 0 });
    const q = queues.get(id)!;
    return { jobs: q.jobs, now: q.now, tasks: { start: async (n) => { q.started += n; return n; }, running: async () => 0 } };
  },
  blobs: new MemoryBlobs(), bucket: "hub",
};
// Senders: role ids by scanner (what the SQS SenderId check resolves from the role names).
const roles: Record<string, string> = { eu: "AROAEU", eu2: "AROAEU2", ca: "AROACA" };
const check = (scanner: string, sender?: string) => !!sender && roles[scanner] === sender.split(":")[0];
const send = (text: string, sender: string) => applyReportText(deps, text, sender, check);

test("a scanner named in the hub's settings is approved when it registers", async () => {
  const out = await send(reg("eu", "eu", "eu-central-1"), "AROAEU:registration");
  assert.equal(out.applied, true, out.note);
  assert.match(out.note, /registered: approved/);
  assert.deepEqual(R.approvedScanners().map((s) => [s.id, s.passId, s.region, s.decidedBy]), [["eu", "eu", "eu-central-1", "settings"]]);
});

test("any other scanner waits for an admin; the hub sends it nothing until then", async () => {
  const out = await send(reg("ca", "california", "us-west-1"), "AROACA:registration");
  assert.match(out.note, /registered: pending/);
  assert.equal(R.loadRegistry().ca.state, "pending");
  assert.ok(!R.approvedScanners().some((s) => s.id === "ca"));
  await assert.rejects(startCloudRuns(deps, { passIds: ["california"], sites: [], origin: "manual" }), /No scanner is set up for the california location/);
});

test("registrations from the wrong role, or naming someone else's resources, are refused", async () => {
  const forged = await send(reg("ca", "california", "us-west-1"), "AROAEU:registration");
  assert.equal(forged.applied, false);
  assert.match(forged.note, /unexpected sender/);
  const r1 = await send(reg("ca", "california", "us-west-1", { resources: { ...JSON.parse(reg("ca", "california", "us-west-1")).resources, jobsQueueUrl: "https://sqs.us-west-1.amazonaws.com/999999999999/other-queue.fifo" } }), "AROACA:x");
  assert.equal(r1.applied, false);
  assert.match(r1.note, /another AWS account/);
  assert.match(r1.note, /must be named ccm-dev-ca-jobs\.fifo/);
  const r2 = await send(reg("ca", "mars", "us-west-1"), "AROACA:x");
  assert.match(r2.note, /unknown location mars/);
  const r3 = await send(reg("ca", "california", "eu-central-1", { resources: JSON.parse(reg("ca", "california", "us-west-1")).resources }), "AROACA:x");
  assert.match(r3.note, /jobs queue is in us-west-1, not eu-central-1/);
  assert.equal(R.loadRegistry().ca.region, "us-west-1", "refused registrations change nothing");
});

test("approving a second scanner for a location replaces the first; disabling stops it", async () => {
  const sites = parseSitesCsv(["url,business_unit", "http://one.invalid/,Test"].join("\n")).sites;
  saveSites(sites);
  // A new EU scanner in another region: pending, because eu already has one.
  const out = await send(reg("eu2", "eu", "eu-west-1"), "AROAEU2:registration");
  assert.match(out.note, /pending.*already has scanner eu; approving this one replaces it/);
  const [before] = await startCloudRuns(deps, { passIds: ["eu"], sites, origin: "manual" });
  assert.equal(before.cloud?.scannerId, "eu");

  await R.approveScanner("eu2", "admin@example.com");
  const reg2 = R.loadRegistry();
  assert.deepEqual([reg2.eu2.state, reg2.eu2.decidedBy, reg2.eu.state, reg2.eu.note], ["approved", "admin@example.com", "disabled", "Replaced by scanner eu2"]);
  const [after] = await startCloudRuns(deps, { passIds: ["eu"], sites, origin: "manual" });
  assert.equal(after.cloud?.scannerId, "eu2", "new work goes to the approved scanner");
  assert.equal(queues.get("eu2")!.jobs.size, 1);
  assert.equal(queues.get("eu2")!.started, 1, "and its tasks are started");

  await R.disableScanner("eu2", "admin@example.com");
  await assert.rejects(startCloudRuns(deps, { passIds: ["eu"], sites, origin: "manual" }), /No scanner is set up for the eu location/);
  await R.approveScanner("eu", "admin@example.com");
  assert.equal(R.loadRegistry().eu.state, "approved");
});

test("re-registering keeps the decision; a new location or region needs approval again", async () => {
  await R.approveScanner("ca", "admin@example.com");
  const again = await send(reg("ca", "california", "us-west-1", { maxTasks: 6, imageVersion: "def5678" }), "AROACA:registration");
  assert.match(again.note, /registered: approved/);
  assert.deepEqual([R.loadRegistry().ca.maxTasks, R.loadRegistry().ca.imageVersion], [6, "def5678"]);
  const moved = await send(reg("ca", "california", "us-west-2"), "AROACA:registration");
  assert.match(moved.note, /pending.*Location or region changed \(was california in us-west-1\)/);
  assert.equal(R.loadRegistry().ca.state, "pending");
});

test("deleting a scanner's stack removes it; deploying it again registers it afresh", async () => {
  const gone = await send(JSON.stringify({ v: 1, type: "scanner.deregister", scanner: "eu2" }), "AROAEU2:registration");
  assert.equal(gone.applied, true);
  assert.equal(R.loadRegistry().eu2.state, "removed");
  await assert.rejects(R.approveScanner("eu2", "x"), /was removed/);
  const back = await send(reg("eu2", "eu", "eu-west-1"), "AROAEU2:registration");
  assert.match(back.note, /pending/, "not preapproved, and eu has a scanner");
});

test("unknown scanners can't be approved; status reports don't register anyone", async () => {
  await assert.rejects(R.approveScanner("nope", "x"), /No scanner nope has registered/);
  roles.zz = "AROAZZ";
  const st = await send(JSON.stringify({ v: 1, type: "scanner.status", scanner: "zz", at: new Date().toISOString(), passId: "eu", state: "ready", image: { version: "x", ruleSetVersion: "y", protocol: [1] }, slots: 3, jobsDone: 0 }), "AROAZZ:task");
  assert.equal(st.applied, true);
  assert.equal(R.loadRegistry().zz, undefined);
});
