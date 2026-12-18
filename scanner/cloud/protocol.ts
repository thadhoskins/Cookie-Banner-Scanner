// Messages between the hub and the scanners (docs/SCANNERS.md §3).
// Hub → scanner: ScanJob on the scanner's SQS FIFO queues.
// Scanner → hub: JobUpdate, JobResult and ScannerStatus on the hub's scan-reports queue.
// Big files (the scan JSON, screenshots) go to the hub bucket; messages carry keys and checksums.
import { createHash } from "node:crypto";
import type { Site } from "../types";

export const PROTOCOL_VERSION = 1;
/** Versions this build reads. The current one and the one before it, so hub and scanners can be upgraded one at a time. */
export const SUPPORTED_VERSIONS = [1];

/** The site fields the scan engine uses. Owners and organization stay in the hub. */
export type JobSite = Pick<Site, "id" | "url" | "host" | "pathPrefix" | "name" | "environment" | "trimbleOwned" | "seedPaths" | "excludePaths" | "maxPages" | "rejectSelector" | "acceptSelector">;

export interface CrawlList { createdAt: string; maxPages: number; pages: string[] }

export interface ScanJob {
  v: number;
  type: "scan.job";
  jobId: string;
  runId: string;
  /** The scanner this job was sent to, and the location (pass) it scans as. */
  scanner: string;
  passId: string;
  jurisdiction: string;
  issuedAt: string;
  /** A job not started by then is reported "expired" instead of scanned. */
  expiresAt: string;
  /** The scanner must score with this rule set (its image has to support it). */
  ruleSetVersion: string;
  site: JobSite;
  /** The last crawl list for this site, reused unless options.freshCrawl. */
  crawl?: CrawlList;
  options: { quickCheck: boolean; freshCrawl: boolean; maxPages?: number; darkPatterns?: boolean; linkChecks?: boolean };
  output: { bucket: string; resultsPrefix: string; evidencePrefix: string };
}

export interface ImageInfo { version: string; ruleSetVersion: string; protocol: number[] }

interface ReportBase { v: number; scanner: string; task?: string; at: string }

export interface JobUpdate extends ReportBase { type: "job.update"; jobId: string; runId: string; siteId: string; attempt: number; step: string }

export type JobOutcome = "scanned" | "skipped" | "failed" | "cancelled" | "expired" | "refused";

export interface JobResult extends ReportBase {
  type: "job.result";
  jobId: string; runId: string; siteId: string; attempt: number;
  outcome: JobOutcome;
  /** scanned and skipped: the SiteScan JSON in the hub bucket. */
  scan?: { bucket: string; key: string; sha256: string; bytes: number; status: string; findings: number };
  crawl?: CrawlList;
  error?: { code: string; message: string; retryable: boolean };
  egress?: { country?: string; region?: string; checkedAt: string };
  image: ImageInfo;
  startedAt?: string; finishedAt: string;
}

export type ScannerState = "starting" | "ready" | "egress-mismatch" | "draining" | "stopped" | "interrupted" | "error";

export interface ScannerStatus extends ReportBase {
  type: "scanner.status";
  passId: string;
  state: ScannerState;
  detail?: string;
  egress?: { country?: string; region?: string; matches: boolean; reason: string };
  image: ImageInfo; slots: number; jobsDone: number;
}

/** What the hub needs to send a scanner jobs and start its tasks. */
export interface ScannerResourcesMsg {
  jobsQueueUrl: string; nowQueueUrl: string;
  cluster: string; taskDefinition: string;
  subnets: string[]; securityGroups: string[];
  /** Fargate Spot first, on-demand Fargate when Spot has no capacity. */
  spot: boolean;
}

/**
 * Sent by a scanner stack when it is deployed or updated (a CloudFormation custom resource in
 * infra/scanner-stack.ts), as the scanner's dead-letter forwarder role. `at` is optional: the
 * template can't make a timestamp; the hub uses the time it receives the message.
 */
export interface ScannerRegister extends Omit<ReportBase, "at"> {
  type: "scanner.register";
  at?: string;
  passId: string; region: string; label?: string;
  maxTasks: number; jobsPerTask: number; slots: number;
  resources: ScannerResourcesMsg;
  stack?: string; imageVersion?: string;
}

/** Sent when a scanner stack is deleted. */
export interface ScannerDeregister extends Omit<ReportBase, "at"> { type: "scanner.deregister"; at?: string; stack?: string }

export type Report = JobUpdate | JobResult | ScannerStatus | ScannerRegister | ScannerDeregister;

/** What scanners read to learn whether a run is still wanted: control/runs/<runId>.json in the hub bucket. */
export interface RunControl { runId: string; state: "running" | "paused" | "cancelled"; updatedAt: string; reason?: string }

// ---------------------------------------------------------------- ids and keys

export const jobIdFor = (runId: string, siteId: string) => `${runId}.${siteId}`;
/** SQS FIFO deduplication and group ids: at most 128 characters of [A-Za-z0-9!-~]. */
export const dedupId = (jobId: string) => createHash("sha256").update(jobId).digest("hex");
export const groupId = (host: string) => (/^[\x21-\x7e]{1,128}$/.test(host) ? host : createHash("sha256").update(host).digest("hex"));
export const controlKey = (runId: string) => `control/runs/${runId}.json`;
export const resultKey = (job: Pick<ScanJob, "output" | "runId" | "site">, attempt: number) => `${job.output.resultsPrefix}${job.runId}/${job.site.id}/attempt-${attempt}.json`;
export const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

// ---------------------------------------------------------------- validation

export class ProtocolError extends Error { constructor(msg: string, readonly code = "BAD_MESSAGE") { super(msg); } }

const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
const SAFE_ID = /^[\w.:-]{1,200}$/;

function need(o: Record<string, any>, fields: Record<string, "string" | "number" | "boolean" | "object" | "array">, where: string) {
  for (const [k, t] of Object.entries(fields)) {
    const v = o[k];
    const ok = t === "array" ? Array.isArray(v) : t === "object" ? isObj(v) : typeof v === t;
    if (!ok) throw new ProtocolError(`${where}: ${k} must be ${t === "array" ? "an array" : `a ${t}`}`);
  }
}

function base(text: string): Record<string, any> {
  let o: unknown;
  try { o = JSON.parse(text); } catch { throw new ProtocolError("Not JSON"); }
  if (!isObj(o)) throw new ProtocolError("Not an object");
  if (typeof o.v !== "number") throw new ProtocolError("Missing protocol version v");
  if (!SUPPORTED_VERSIONS.includes(o.v)) throw new ProtocolError(`Protocol version ${o.v} is not supported (this build reads ${SUPPORTED_VERSIONS.join(", ")})`, "UNSUPPORTED_VERSION");
  return o;
}

export function parseJob(text: string): ScanJob {
  const o = base(text);
  if (o.type !== "scan.job") throw new ProtocolError(`Not a job: ${String(o.type)}`);
  need(o, { jobId: "string", runId: "string", scanner: "string", passId: "string", jurisdiction: "string", issuedAt: "string", expiresAt: "string", ruleSetVersion: "string", site: "object", options: "object", output: "object" }, "job");
  for (const k of ["jobId", "runId", "scanner", "passId"]) if (!SAFE_ID.test(o[k])) throw new ProtocolError(`job: ${k} has characters that are not allowed`);
  need(o.site, { id: "string", url: "string", host: "string", pathPrefix: "string", trimbleOwned: "boolean", seedPaths: "array", excludePaths: "array" }, "job.site");
  if (!SAFE_ID.test(o.site.id)) throw new ProtocolError("job.site.id has characters that are not allowed");
  if (!/^https?:\/\//.test(o.site.url)) throw new ProtocolError("job.site.url must be http(s)");
  need(o.options, { quickCheck: "boolean", freshCrawl: "boolean" }, "job.options");
  need(o.output, { bucket: "string", resultsPrefix: "string", evidencePrefix: "string" }, "job.output");
  if (o.crawl !== undefined) need(o.crawl, { createdAt: "string", maxPages: "number", pages: "array" }, "job.crawl");
  return o as ScanJob;
}

export function parseReport(text: string): Report {
  const o = base(text);
  const registration = o.type === "scanner.register" || o.type === "scanner.deregister";
  need(o, registration ? { scanner: "string" } : { scanner: "string", at: "string" }, "report");
  if (o.type === "scanner.register") {
    need(o, { passId: "string", region: "string", maxTasks: "number", jobsPerTask: "number", slots: "number", resources: "object" }, "scanner.register");
    need(o.resources, { jobsQueueUrl: "string", nowQueueUrl: "string", cluster: "string", taskDefinition: "string", subnets: "array", securityGroups: "array", spot: "boolean" }, "scanner.register.resources");
  } else if (o.type === "scanner.deregister") { /* the scanner id is enough */ }
  else if (o.type === "job.update") { need(o, { jobId: "string", runId: "string", siteId: "string", attempt: "number", step: "string" }, "job.update"); }
  else if (o.type === "job.result") {
    need(o, { jobId: "string", runId: "string", siteId: "string", attempt: "number", outcome: "string", image: "object", finishedAt: "string" }, "job.result");
    if (!["scanned", "skipped", "failed", "cancelled", "expired", "refused"].includes(o.outcome)) throw new ProtocolError(`job.result: unknown outcome ${o.outcome}`);
    if ((o.outcome === "scanned" || o.outcome === "skipped")) need(o.scan ?? {}, { bucket: "string", key: "string", sha256: "string", bytes: "number" }, "job.result.scan");
  } else if (o.type === "scanner.status") { need(o, { passId: "string", state: "string", image: "object" }, "scanner.status"); }
  else throw new ProtocolError(`Unknown report type ${String(o.type)}`);
  for (const k of ["runId", "siteId", "jobId", "scanner"]) if (o[k] !== undefined && !SAFE_ID.test(o[k])) throw new ProtocolError(`report: ${k} has characters that are not allowed`);
  return o as Report;
}

export function jobSite(s: Site): JobSite {
  return { id: s.id, url: s.url, host: s.host, pathPrefix: s.pathPrefix, name: s.name, environment: s.environment, trimbleOwned: s.trimbleOwned,
    seedPaths: s.seedPaths, excludePaths: s.excludePaths, maxPages: s.maxPages, rejectSelector: s.rejectSelector, acceptSelector: s.acceptSelector };
}

/** A full Site for the scan engine, from a job's site (the fields the engine doesn't use are blank). */
export function siteFromJob(j: JobSite): Site {
  return { businessUnit: "", ownerNames: [], archivedOrg: false, ...j };
}
