// The OneTrust module's server side (docs/MERGE-PLAN.md §3.3, §3.4).
//
// - Reads come from a snapshot: a background job loads websites, script status and unknown cookies
//   from OneTrust and saves them with the time. Screens read it at once ("as of 10:42 · Refresh").
//   In AWS, API Gateway ends a request after 29 seconds; OneTrust loads take minutes.
// - Changes (schedule scans, publish scripts) are reviewed, then applied by a job. The review is
//   kept on the server; applying needs the review's id, the same user and the same selection, so
//   what is applied is exactly what was reviewed.
// - Every change is recorded in an append-only audit log: who, when, what was sent, each outcome.
// - One job at a time: refreshes and changes share OneTrust's rate limits.
//
// Files under DATA_DIR/onetrust/: snapshot.json, job.json (the current or last job), reviews/,
// audit.jsonl. Locally the job runs in the server process; in the hub it runs in the tasks Lambda.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SETTINGS } from "../scanner/config";
import { errorInfo, logger } from "../scanner/log";
import {
  listUnknownCookies,
  listWebsites,
  listWebsiteScripts,
  loadWebsiteScriptRow,
  publishScripts,
  scheduleWebsites,
  type OneTrustConfig,
  type ScheduleOutcome,
  type Website,
} from "./client";
import type { UnknownCookieRow } from "./cookies";
import { buildPublishRequests, type PublishInput, type PublishOutcome, type PublishRequestItem } from "./publish";
import { buildSchedulePayload, type ScheduleInput, type SchedulePayloadItem } from "./schedule";
import type { ScriptPublishRow } from "./scripts";
import { oneTrustConfig } from "./settings";

// ---------------------------------------------------------------- files

const dir = () => path.join(SETTINGS.dataDir, "onetrust");
const file = (name: string) => path.join(dir(), name);

function readJson<T>(p: string): T | null { try { return JSON.parse(fs.readFileSync(p, "utf8")) as T; } catch { return null; } }
function writeJson(p: string, v: unknown) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v));
  fs.renameSync(tmp, p);
}

/** Who did something: the signed-in user, "local" for the local app, "schedule" for the daily refresh. */
export interface Actor { name: string; sub?: string }
const actorKey = (a: Actor) => a.sub ?? a.name;

// ---------------------------------------------------------------- snapshot

export const REFRESH_PARTS = ["websites", "scripts", "cookies"] as const;
export type RefreshPart = (typeof REFRESH_PARTS)[number];

interface Part<T> { at: string; rows: T[]; error?: string; errorAt?: string }
export interface Snapshot {
  host?: string;
  websites?: Part<Website>;
  scripts?: Part<ScriptPublishRow>;
  cookies?: Part<UnknownCookieRow>;
}

export const loadSnapshot = (): Snapshot => readJson<Snapshot>(file("snapshot.json")) ?? {};
function updateSnapshot(f: (s: Snapshot) => void) {
  const s = loadSnapshot();
  f(s);
  writeJson(file("snapshot.json"), s);
}

// ---------------------------------------------------------------- reviews

export type WriteKind = "schedule" | "publish";
interface Review { id: string; kind: WriteKind; by: string; createdAt: string; digest: string; count: number }
/** How long a review may be applied. */
export const REVIEW_MINUTES = 60;

/** The parts of a change that must match between review and apply (not dryRun or confirm). */
function digest(kind: WriteKind, input: ScheduleInput | PublishInput): string {
  const { dryRun: _d, confirm: _c, ...rest } = input as ScheduleInput & PublishInput;
  return createHash("sha256").update(JSON.stringify({ kind, ...rest })).digest("hex");
}
const reviewFile = (id: string) => file(path.join("reviews", `${id}.json`));

/** A dry run: what would be sent. Kept on the server so that apply can check it. */
export function createReview(kind: WriteKind, input: ScheduleInput | PublishInput, by: Actor, now = new Date()): { review: Review; requests: SchedulePayloadItem[] | PublishRequestItem[] } {
  pruneReviews();
  const review: Review = { id: randomUUID(), kind, by: actorKey(by), createdAt: now.toISOString(), digest: digest(kind, input), count: input.domains.length };
  writeJson(reviewFile(review.id), review);
  const requests = kind === "schedule"
    ? buildSchedulePayload(input.domains, { geoLocation: (input as ScheduleInput).geoLocation, stagger: (input as ScheduleInput).stagger, emailRecipient: (input as ScheduleInput).emailRecipient, now })
    : buildPublishRequests(input as PublishInput);
  return { review, requests };
}

function pruneReviews() {
  const d = path.dirname(reviewFile("x"));
  let names: string[] = [];
  try { names = fs.readdirSync(d); } catch { return; }
  for (const n of names) {
    const r = readJson<Review>(path.join(d, n));
    if (!r || Date.now() - Date.parse(r.createdAt) > REVIEW_MINUTES * 60_000) fs.rmSync(path.join(d, n), { force: true });
  }
}

/** The review this apply is for, or why it cannot be applied. A review is used once. */
export function takeReview(id: unknown, kind: WriteKind, input: ScheduleInput | PublishInput, by: Actor): { ok: true; review: Review } | { ok: false; error: string } {
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return { ok: false, error: "Review the change first: applying needs the review's id (reviewId)." };
  const review = readJson<Review>(reviewFile(id));
  if (!review || review.kind !== kind) return { ok: false, error: "That review was not found. Review the change again." };
  if (Date.now() - Date.parse(review.createdAt) > REVIEW_MINUTES * 60_000) return { ok: false, error: `That review is more than ${REVIEW_MINUTES} minutes old. Review the change again.` };
  if (review.by !== actorKey(by)) return { ok: false, error: "That review was made by someone else. Review the change yourself before applying it." };
  if (review.digest !== digest(kind, input)) return { ok: false, error: "The selection changed since the review. Review the change again." };
  fs.rmSync(reviewFile(id), { force: true });
  return { ok: true, review };
}

// ---------------------------------------------------------------- audit

export interface AuditEntry {
  at: string;
  by: Actor;
  action: WriteKind;
  phase: "started" | "finished" | "failed";
  jobId: string;
  reviewId?: string;
  /** What was asked: the websites and the options. */
  request?: Record<string, unknown>;
  outcomes?: { domainId: string; domainName: string; success: boolean; message: string }[];
  ok?: number;
  failed?: number;
  error?: string;
}

export function audit(e: Omit<AuditEntry, "at">) {
  fs.mkdirSync(dir(), { recursive: true });
  fs.appendFileSync(file("audit.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...e }) + "\n");
}

/** The newest entries first. */
export function readAudit(limit = 100): AuditEntry[] {
  let text = "";
  try { text = fs.readFileSync(file("audit.jsonl"), "utf8"); } catch { return []; }
  const out: AuditEntry[] = [];
  for (const line of text.split("\n").reverse()) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* a torn line */ }
    if (out.length >= limit) break;
  }
  return out;
}

// ---------------------------------------------------------------- jobs

export interface OneTrustJob {
  id: string;
  kind: "refresh" | WriteKind;
  label: string;
  state: "running" | "done" | "failed";
  by: Actor;
  startedAt: string;
  finishedAt?: string;
  progress?: { step: string; done: number; total: number };
  parts?: RefreshPart[];
  /** A change: what to send, and the review it came from. */
  input?: ScheduleInput | PublishInput;
  reviewId?: string;
  /** A schedule is sent with the review's time, so the dates are the reviewed ones. */
  reviewedAt?: string;
  outcomes?: (ScheduleOutcome | PublishOutcome)[];
  ok?: number;
  failed?: number;
  /** Refresh parts that could not be loaded (the snapshot keeps their last rows). */
  errors?: { part: string; error: string }[];
  error?: string;
}

const jobFile = () => file("job.json");
export const loadJob = (): OneTrustJob | null => readJson<OneTrustJob>(jobFile());
const saveJob = (j: OneTrustJob) => writeJson(jobFile(), j);
/** A job that has not written for this long died with its process or invocation. */
const STALE_MS = 15 * 60_000;
const isLive = (j: OneTrustJob | null) => j?.state === "running" && Date.now() - fs.statSync(jobFile()).mtimeMs < STALE_MS;

let fetchImpl: typeof fetch = (input, init) => fetch(input, init);
/** Tests replace OneTrust with a fake. */
export function setOneTrustFetch(f: typeof fetch) { fetchImpl = f; }

/** Every OneTrust call is logged: method, path, status and time (never the token or the query). */
function loggedFetch(jobId: string): typeof fetch {
  return async (input, init) => {
    const t0 = Date.now();
    const method = init?.method ?? "GET";
    let p = "";
    try { p = new URL(String(input instanceof Request ? input.url : input)).pathname; } catch { /* leave empty */ }
    try {
      const r = await fetchImpl(input, init);
      const level = r.ok ? "debug" : "warn";
      logger[level]("onetrust.call", `${method} ${p} → ${r.status}`, { ms: Date.now() - t0, task: jobId, data: { method, path: p, status: r.status } });
      return r;
    } catch (e) {
      logger.warn("onetrust.call", `${method} ${p} failed`, { ms: Date.now() - t0, task: jobId, err: errorInfo(e), data: { method, path: p } });
      throw e;
    }
  };
}

/** How the background part runs. Default: in this process locally, an asynchronous Lambda invocation in the hub. */
let runner: (id: string) => Promise<void> = async (id) => {
  if (process.env.SCANNER_MODE !== "cloud") { setImmediate(() => { runJob(id).catch((e) => logger.error("onetrust.job", `OneTrust job failed: ${e?.message ?? e}`, { err: errorInfo(e) })); }); return; }
  const { LambdaClient, InvokeCommand } = await import("@aws-sdk/client-lambda");
  await new LambdaClient({}).send(new InvokeCommand({ FunctionName: process.env.TASKS_FUNCTION_NAME || process.env.AWS_LAMBDA_FUNCTION_NAME, InvocationType: "Event", Payload: Buffer.from(JSON.stringify({ task: "onetrust", id })) }));
};
export function setOneTrustRunner(r: (id: string) => Promise<void>) { runner = r; }

/** The job that is running now, if any (a change is not applied while one runs). */
export function runningJob(): OneTrustJob | null { const j = loadJob(); return j && isLive(j) ? j : null; }

const busy = (cur: OneTrustJob) => Object.assign(new Error(`A OneTrust job is already running: ${cur.label}`), { status: 409, job: cur });

function newJob(j: Omit<OneTrustJob, "id" | "state" | "startedAt">): OneTrustJob {
  const cur = loadJob();
  if (cur && isLive(cur)) throw busy(cur);
  const job: OneTrustJob = { id: randomUUID(), state: "running", startedAt: new Date().toISOString(), ...j };
  saveJob(job);
  return job;
}

const PART_LABEL: Record<RefreshPart, string> = { websites: "websites", scripts: "script status", cookies: "unknown cookies" };

/** Reload the snapshot from OneTrust (all parts by default). */
export async function startRefresh(by: Actor, parts: RefreshPart[] = [...REFRESH_PARTS], opts: { run?: boolean } = {}): Promise<OneTrustJob> {
  const want = REFRESH_PARTS.filter((p) => parts.includes(p));
  if (!want.length) throw Object.assign(new Error(`Choose what to refresh: ${REFRESH_PARTS.join(", ")}`), { status: 400 });
  const job = newJob({ kind: "refresh", label: `Refresh OneTrust ${want.map((p) => PART_LABEL[p]).join(", ")}`, by, parts: want });
  if (opts.run !== false) await runner(job.id);
  return job;
}

/** Apply a reviewed change. The caller has checked the role, the write switch and the review. */
export async function startWrite(kind: WriteKind, input: ScheduleInput | PublishInput, review: { id: string; createdAt: string }, by: Actor): Promise<OneTrustJob> {
  const n = input.domains.length;
  const label = kind === "schedule"
    ? `Schedule monthly OneTrust scans for ${n} website${n === 1 ? "" : "s"}`
    : `Publish ${(input as PublishInput).scriptType} script${n === 1 ? "" : "s"} for ${n} website${n === 1 ? "" : "s"}`;
  const job = newJob({ kind, label, by, input: { ...input, dryRun: false, confirm: true }, reviewId: review.id, reviewedAt: review.createdAt });
  audit({ by, action: kind, phase: "started", jobId: job.id, reviewId: review.id, request: requestSummary(kind, input) });
  await runner(job.id);
  return job;
}

function requestSummary(kind: WriteKind, input: ScheduleInput | PublishInput): Record<string, unknown> {
  const websites = input.domains.map((d) => ({ domainId: d.domainId, domainName: d.domainName }));
  if (kind === "schedule") {
    const s = input as ScheduleInput;
    return { websites, interval: "monthly", geoLocation: s.geoLocation, stagger: s.stagger, emailRecipient: s.emailRecipient ? "set" : "none" };
  }
  const p = input as PublishInput;
  return { websites, scriptType: p.scriptType, publishTestFirst: p.publishTestFirst };
}

/** The background part of a job. Safe to call twice: only a running job with this id runs. */
export async function runJob(id: string): Promise<OneTrustJob | null> {
  const job = loadJob();
  if (!job || job.id !== id || job.state !== "running") return job;
  const log = logger.child({ task: job.id });
  const t0 = Date.now();
  let lastSave = 0;
  const progress = (step: string) => (done: number, total: number) => {
    job.progress = { step, done, total };
    if (Date.now() - lastSave > 2000) { lastSave = Date.now(); saveJob(job); }
  };
  const f = loggedFetch(job.id);
  try {
    const cfg = await oneTrustConfig();
    if ("missing" in cfg) throw Object.assign(new Error(`${cfg.error}${cfg.missing.length ? ` Missing: ${cfg.missing.join(", ")}.` : ""}`), { status: 503 });
    if (job.kind === "refresh") await refresh(job, cfg.value, f, progress);
    else await applyWrite(job, cfg.value, f, progress);
    job.state = "done";
  } catch (e: any) {
    job.state = "failed";
    job.error = String(e?.message ?? e).slice(0, 500);
    if (job.kind !== "refresh") audit({ by: job.by, action: job.kind, phase: "failed", jobId: job.id, reviewId: job.reviewId, error: job.error, outcomes: slimOutcomes(job.outcomes), ok: job.ok, failed: job.failed });
  }
  job.finishedAt = new Date().toISOString();
  job.progress = undefined;
  saveJob(job);
  const msg = job.state === "done" ? `${job.label}: done${job.failed ? ` (${job.failed} failed)` : ""}${job.errors?.length ? ` (${job.errors.length} part(s) not loaded)` : ""}` : `${job.label}: failed: ${job.error}`;
  log[job.state === "done" && !job.failed && !job.errors?.length ? "info" : "warn"]("onetrust.job", msg, { ms: Date.now() - t0, data: { kind: job.kind, ok: job.ok, failed: job.failed, errors: job.errors } });
  return job;
}

type ProgressFor = (step: string) => (done: number, total: number) => void;

async function refresh(job: OneTrustJob, cfg: OneTrustConfig, f: typeof fetch, progress: ProgressFor) {
  const parts = job.parts ?? [...REFRESH_PARTS];
  const errors: { part: string; error: string }[] = [];
  const fail = (part: RefreshPart, e: any) => {
    const error = String(e?.message ?? e).slice(0, 300);
    errors.push({ part, error });
    updateSnapshot((s) => { s[part] = { ...(s[part] ?? { at: "", rows: [] }), error, errorAt: new Date().toISOString() } as any; });
  };
  // Websites first: the other parts need them, and a credential problem shows here.
  let websites: Website[];
  try {
    progress("websites")(0, 1);
    websites = await listWebsites(cfg, f);
    if (parts.includes("websites")) updateSnapshot((s) => { s.host = cfg.host; s.websites = { at: new Date().toISOString(), rows: websites }; });
  } catch (e) {
    // Nothing else can load without the list (and a credential problem shows here).
    fail("websites", e);
    job.errors = errors;
    throw e;
  }
  if (parts.includes("scripts")) {
    try {
      const rows = await listWebsiteScripts(cfg, f, progress("script status"), websites);
      updateSnapshot((s) => { s.host = cfg.host; s.scripts = { at: new Date().toISOString(), rows }; });
    } catch (e) { fail("scripts", e); }
  }
  if (parts.includes("cookies")) {
    try {
      const rows = await listUnknownCookies(cfg, f, progress("unknown cookies"));
      updateSnapshot((s) => { s.host = cfg.host; s.cookies = { at: new Date().toISOString(), rows }; });
    } catch (e) { fail("cookies", e); }
  }
  if (errors.length) job.errors = errors;
  if (errors.length === parts.length) throw new Error(errors.map((x) => `${PART_LABEL[x.part as RefreshPart]}: ${x.error}`).join("; "));
}

const slimOutcomes = (o?: (ScheduleOutcome | PublishOutcome)[]) => o?.map(({ domainId, domainName, success, message }) => ({ domainId, domainName, success, message }));

async function applyWrite(job: OneTrustJob, cfg: OneTrustConfig, f: typeof fetch, progress: ProgressFor) {
  if (cfg.readOnly) throw new Error("Changes to OneTrust are switched off (ONETRUST_WRITES=false).");
  const input = job.input!;
  const result = job.kind === "schedule"
    ? await scheduleWebsites(cfg, input as ScheduleInput, f, new Date(job.reviewedAt ?? job.startedAt), progress("scheduling"))
    : await publishScripts(cfg, input as PublishInput, f, progress("publishing"));
  job.outcomes = result.outcomes;
  job.ok = result.outcomes.filter((o) => o.success).length;
  job.failed = result.outcomes.length - job.ok;
  saveJob(job);
  audit({ by: job.by, action: job.kind as WriteKind, phase: "finished", jobId: job.id, reviewId: job.reviewId, outcomes: slimOutcomes(result.outcomes), ok: job.ok, failed: job.failed });
  // Bring the snapshot up to date for what changed; a failure here does not undo the change.
  try {
    if (job.kind === "schedule") {
      const websites = await listWebsites(cfg, f);
      updateSnapshot((s) => { s.host = cfg.host; s.websites = { at: new Date().toISOString(), rows: websites }; });
    } else {
      const done = new Set(result.outcomes.filter((o) => o.success).map((o) => o.domainId.toLowerCase()));
      const snap = loadSnapshot();
      const known = new Map((snap.websites?.rows ?? []).map((w) => [w.domainId.toLowerCase(), w]));
      const rows = await Promise.all([...done].map((id) => {
        const d = input.domains.find((x) => x.domainId.toLowerCase() === id)!;
        const site = known.get(id) ?? { domainId: d.domainId, domainName: d.domainName, status: "", lastScannedDate: null, scheduledDateOfNextScan: null, intervalType: null, timeInterval: null, orgName: "", externalOrgId: "" };
        return loadWebsiteScriptRow(cfg, site, f);
      }));
      const fresh = new Map(rows.map((r) => [r.domainId.toLowerCase(), r]));
      updateSnapshot((s) => {
        if (!s.scripts) return;
        s.scripts.rows = s.scripts.rows.map((r) => fresh.get(r.domainId.toLowerCase()) ?? r);
      });
    }
  } catch (e: any) {
    job.errors = [{ part: job.kind === "schedule" ? "websites" : "scripts", error: `Changed in OneTrust, but the snapshot was not updated: ${String(e?.message ?? e).slice(0, 200)}` }];
  }
}
