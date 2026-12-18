// The hub's scanner registry. A scanner stack registers its scanner when it is deployed: it sends
// a scanner.register message to the hub's scan-reports queue (the only hub "address" a scanner
// knows, derived from the environment name, account and hub region). Ingest checks the sender's
// IAM role, checks the resource names, and records the scanner here:
//
//   pending  → registered, waiting for an admin to approve it in the dashboard
//   approved → the hub sends it jobs and starts its tasks (one approved scanner per location)
//   disabled → an admin turned it off, or another scanner replaced it for its location
//   removed  → its stack was deleted (scanner.deregister)
//
// Scanners named in the hub's own settings file (PREAPPROVED_SCANNERS: id, location and region)
// are approved as soon as they register. A scanner whose location or region changes has to be
// approved again. Records live on the hub volume: DATA_DIR/scanners/registry/<id>.json.
import fs from "node:fs";
import path from "node:path";
import { PASSES, SETTINGS } from "../config";
import { withLock } from "../lock";
import type { ScannerConfig } from "./dispatcher";
import type { ScannerDeregister, ScannerRegister, ScannerResourcesMsg } from "./protocol";

export type RegistrationState = "pending" | "approved" | "disabled" | "removed";

export interface ScannerRegistration extends ScannerConfig {
  slots: number;
  resources: ScannerResourcesMsg;
  state: RegistrationState;
  registeredAt: string;
  updatedAt: string;
  stack?: string;
  imageVersion?: string;
  /** Who approved or disabled it, and when; or why its state changed. */
  decidedBy?: string;
  decidedAt?: string;
  note?: string;
}

const dir = () => path.join(SETTINGS.dataDir, "scanners", "registry");
const file = (id: string) => path.join(dir(), `${id}.json`);
const SCANNER_ID = /^[a-z][a-z0-9]{1,11}$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;

export function loadRegistry(): Record<string, ScannerRegistration> {
  const out: Record<string, ScannerRegistration> = {};
  if (!fs.existsSync(dir())) return out;
  for (const f of fs.readdirSync(dir())) {
    if (!f.endsWith(".json")) continue;
    try { const r = JSON.parse(fs.readFileSync(path.join(dir(), f), "utf8")) as ScannerRegistration; out[r.id] = r; } catch { /* skip a broken file */ }
  }
  return out;
}

function save(r: ScannerRegistration) {
  fs.mkdirSync(dir(), { recursive: true });
  const tmp = `${file(r.id)}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(r, null, 2));
  fs.renameSync(tmp, file(r.id));
}

/** The scanners the hub uses: approved ones. */
export function approvedScanners(): ScannerRegistration[] {
  return Object.values(loadRegistry()).filter((r) => r.state === "approved").sort((a, b) => a.id.localeCompare(b.id));
}

export interface Preapproved { id: string; passId: string; region: string }
export function preapprovedFromEnv(env = process.env): Preapproved[] {
  try { return JSON.parse(env.PREAPPROVED_SCANNERS || "[]"); } catch { return []; }
}

/**
 * The resources a scanner names must be its own: queues, cluster and task definition named after
 * its id under the deployment's prefix (RESOURCE_PREFIX, e.g. ccm-dev), in its own region and
 * this account. The hub's IAM policy allows only those names anyway; this gives a clear reason.
 */
export function checkRegistration(m: ScannerRegister, env = process.env): string[] {
  const errs: string[] = [];
  const r = m.resources;
  if (!SCANNER_ID.test(m.scanner)) errs.push("scanner id: 2–12 lowercase letters or digits, starting with a letter");
  if (!PASSES.some((p) => p.id === m.passId)) errs.push(`unknown location ${m.passId} (this hub knows ${PASSES.map((p) => p.id).join(", ")})`);
  if (!REGION.test(m.region)) errs.push(`region ${m.region} is not an AWS region name`);
  for (const [k, v, lo, hi] of [["maxTasks", m.maxTasks, 1, 50], ["jobsPerTask", m.jobsPerTask, 1, 1000], ["slots", m.slots, 1, 16]] as const) {
    if (!Number.isInteger(v) || v < lo || v > hi) errs.push(`${k} must be a whole number from ${lo} to ${hi}`);
  }
  const queue = (url: string, suffix: string) => {
    const q = /^https:\/\/sqs\.([a-z0-9-]+)\.amazonaws\.com\/(\d{12})\/([\w.-]+)$/.exec(url ?? "");
    if (!q) return errs.push(`${suffix} queue URL is not an SQS queue URL`);
    if (q[1] !== m.region) errs.push(`${suffix} queue is in ${q[1]}, not ${m.region}`);
    if (env.ACCOUNT_ID && q[2] !== env.ACCOUNT_ID) errs.push(`${suffix} queue is in another AWS account`);
    if (env.RESOURCE_PREFIX && q[3] !== `${env.RESOURCE_PREFIX}-${m.scanner}-${suffix}.fifo`) errs.push(`${suffix} queue must be named ${env.RESOURCE_PREFIX}-${m.scanner}-${suffix}.fifo`);
  };
  queue(r.jobsQueueUrl, "jobs");
  queue(r.nowQueueUrl, "now");
  if (env.RESOURCE_PREFIX) {
    if (r.cluster !== `${env.RESOURCE_PREFIX}-${m.scanner}`) errs.push(`cluster must be ${env.RESOURCE_PREFIX}-${m.scanner}`);
    if (r.taskDefinition !== `${env.RESOURCE_PREFIX}-scanner-${m.scanner}`) errs.push(`task definition must be ${env.RESOURCE_PREFIX}-scanner-${m.scanner}`);
  }
  if (!Array.isArray(r.subnets) || !r.subnets.length || !r.subnets.every((x) => /^subnet-[0-9a-f]{8,17}$/.test(x))) errs.push("subnets must be subnet ids");
  if (!Array.isArray(r.securityGroups) || !r.securityGroups.length || !r.securityGroups.every((x) => /^sg-[0-9a-f]{8,17}$/.test(x))) errs.push("security groups must be security group ids");
  if (typeof r.spot !== "boolean") errs.push("spot must be true or false");
  return errs;
}

export interface RegistryOutcome { applied: boolean; note: string; state?: RegistrationState }

export async function applyRegistration(m: ScannerRegister, env = process.env): Promise<RegistryOutcome> {
  const errs = checkRegistration(m, env);
  if (errs.length) return { applied: false, note: `Registration of scanner ${m.scanner} refused: ${errs.join("; ")}` };
  return withLock("scanner-registry", () => {
    const all = loadRegistry();
    const prev = all[m.scanner];
    const now = new Date().toISOString();
    const pre = preapprovedFromEnv(env).some((p) => p.id === m.scanner && p.passId === m.passId && p.region === m.region);
    const holder = Object.values(all).find((x) => x.state === "approved" && x.passId === m.passId && x.id !== m.scanner);
    let state: RegistrationState, note: string;
    if (prev && (prev.passId !== m.passId || prev.region !== m.region)) {
      state = "pending";
      note = `Location or region changed (was ${prev.passId} in ${prev.region}); approve it again`;
    } else if (prev && prev.state !== "removed") {
      state = prev.state;
      note = prev.note ?? "";
    } else if (pre && !holder) {
      state = "approved";
      note = "Approved by the hub's settings";
    } else {
      state = "pending";
      note = holder ? `The ${m.passId} location already has scanner ${holder.id}; approving this one replaces it` : "Waiting for an admin to approve it";
    }
    const rec: ScannerRegistration = {
      id: m.scanner, passId: m.passId, region: m.region, label: m.label, maxTasks: m.maxTasks, jobsPerTask: m.jobsPerTask, slots: m.slots,
      resources: m.resources, state, registeredAt: prev && prev.state !== "removed" ? prev.registeredAt : now, updatedAt: now,
      stack: m.stack, imageVersion: m.imageVersion, decidedBy: state === prev?.state ? prev?.decidedBy : state === "approved" ? "settings" : undefined,
      decidedAt: state === prev?.state ? prev?.decidedAt : state === "approved" ? now : undefined, note,
    };
    save(rec);
    return { applied: true, state, note: `Scanner ${m.scanner} (${m.passId}, ${m.region}) registered: ${state}${note ? `. ${note}` : ""}` };
  });
}

export async function applyDeregistration(m: ScannerDeregister): Promise<RegistryOutcome> {
  return withLock("scanner-registry", () => {
    const prev = loadRegistry()[m.scanner];
    if (!prev) return { applied: false, note: `Scanner ${m.scanner} was not registered` };
    save({ ...prev, state: "removed", updatedAt: new Date().toISOString(), note: "Its stack was deleted" });
    return { applied: true, state: "removed" as const, note: `Scanner ${m.scanner} removed` };
  });
}

/** An admin approves a scanner. Another approved scanner for the same location is disabled. */
export async function approveScanner(id: string, by: string): Promise<ScannerRegistration> {
  return withLock("scanner-registry", () => {
    const all = loadRegistry();
    const r = all[id];
    if (!r) throw Object.assign(new Error(`No scanner ${id} has registered`), { status: 404 });
    if (r.state === "removed") throw Object.assign(new Error(`Scanner ${id} was removed; deploy its stack again first`), { status: 409 });
    const now = new Date().toISOString();
    for (const o of Object.values(all)) {
      if (o.id !== id && o.state === "approved" && o.passId === r.passId) save({ ...o, state: "disabled", decidedBy: by, decidedAt: now, note: `Replaced by scanner ${id}` });
    }
    const out: ScannerRegistration = { ...r, state: "approved", decidedBy: by, decidedAt: now, note: "Approved" };
    save(out);
    return out;
  });
}

export async function disableScanner(id: string, by: string): Promise<ScannerRegistration> {
  return withLock("scanner-registry", () => {
    const r = loadRegistry()[id];
    if (!r) throw Object.assign(new Error(`No scanner ${id} has registered`), { status: 404 });
    const out: ScannerRegistration = { ...r, state: "disabled", decidedBy: by, decidedAt: new Date().toISOString(), note: "Disabled by an admin" };
    save(out);
    return out;
  });
}
