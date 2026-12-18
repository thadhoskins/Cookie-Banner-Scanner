// What the logs record about scans, shared by local passes (pass.ts) and cloud scanners
// (cloud/worker.ts), and the diagnostics file a run can be downloaded as.
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { RULE_SET_VERSION, SETTINGS } from "./config";
import { APP_VERSION, buildId } from "./version";
import type { LocationCheck } from "./egress";
import { errorCause, errorInfo, readLogs, type LogEvent, type Logger } from "./log";
import type { EgressInfo, RunInfo, Site, SiteScan } from "./types";

function packageVersion(name: string): string | undefined {
  try { return createRequire(path.resolve("package.json"))(`${name}/package.json`).version; } catch { return undefined; }
}

/** Versions and the settings that change how scans behave. No secrets, no service URLs (they can hold a token). */
export function environmentSnapshot() {
  return {
    app: APP_VERSION,
    build: buildId(),
    ruleSet: RULE_SET_VERSION,
    node: process.version,
    playwright: packageVersion("playwright"),
    platform: `${os.platform()} ${os.release()} ${os.arch()}`,
    cpus: os.cpus().length,
    memoryGb: Math.round(os.totalmem() / 1e8) / 10,
    mode: process.env.SCANNER_MODE === "cloud" ? "cloud" : "local",
    settings: {
      concurrency: SETTINGS.concurrency, maxPages: SETTINGS.maxPages, settleMs: SETTINGS.settleMs, navTimeoutMs: SETTINGS.navTimeoutMs,
      reachabilityCheck: SETTINGS.reachabilityCheck, darkPatterns: SETTINGS.darkPatterns, linkChecks: SETTINGS.linkChecks, headful: SETTINGS.headful,
      browserChannel: SETTINGS.browserChannel, markerHeader: SETTINGS.markerHeader,
      locationServices: SETTINGS.egressServices.map((s) => s.name), ipEcho: SETTINGS.ipEchoUrl ? hostOf(SETTINGS.ipEchoUrl) : "off",
      locationRecheckEvery: SETTINGS.egressRecheckEvery, locationAttempts: SETTINGS.egressAttempts, locationReuseMinutes: SETTINGS.egressReuseMinutes,
      skipLocationCheck: SETTINGS.skipEgressCheck, ipinfoToken: !!process.env.IPINFO_TOKEN,
      logLevel: process.env.LOG_LEVEL || "info",
    },
  };
}
const hostOf = (u: string) => { try { return new URL(u).host; } catch { return "?"; } };

/** The location check, for the log: each service's answer, how long it took, and why it failed. */
export function locationFields(r: LocationCheck, previous?: EgressInfo) {
  const e = r.egress;
  return {
    ok: r.verdict.ok,
    reason: r.verdict.reason,
    reused: r.reused,
    reusedFrom: e.reusedFrom,
    country: e.country, region: e.region, city: e.city,
    ipChanged: previous?.echoIp && e.echoIp ? previous.echoIp !== e.echoIp : undefined,
    ip: e.echoIp ?? e.ip, // masked by the logger
    services: e.sources.map((s) => ({ name: s.name, ok: s.ok, country: s.country, region: s.region, status: s.status, attempts: s.attempts, ms: s.ms, error: s.error })),
  };
}

/**
 * Tracks a site's steps: logs each one at debug level with the time the previous one took,
 * and remembers the last one, so a failure says where it happened.
 */
export function stepTracker(log: Logger, onStep?: (s: string) => void) {
  const started = Date.now();
  let last = "starting", lastAt = started;
  const steps: { step: string; ms: number }[] = [];
  return {
    step(s: string) {
      const now = Date.now();
      steps.push({ step: last, ms: now - lastAt });
      if (log.enabled("debug")) log.debug("site.step", s, { ms: now - lastAt, data: { previous: last } });
      last = s; lastAt = now;
      onStep?.(s);
    },
    get last() { return last; },
    elapsed: () => Date.now() - started,
    /** The slowest steps so far, for the failure and done events. */
    slowest: (n = 3) => [...steps, { step: last, ms: Date.now() - lastAt }].sort((a, b) => b.ms - a.ms).slice(0, n),
  };
}

/** A finished scan, for the log. */
export function scanFields(scan: SiteScan) {
  const pageErrors = scan.scenarios.flatMap((s) => s.pageErrors.map((p) => ({ scenario: s.scenario, url: p.url, error: p.error.split("\n")[0].slice(0, 200) })));
  return {
    status: scan.status,
    findings: scan.findings.filter((f) => f.severity !== "info").length,
    cmp: scan.cmpVendor,
    live: scan.live.live,
    liveReason: scan.live.reason,
    pages: Math.max(0, ...scan.scenarios.map((s) => s.pages.length)),
    scenarios: scan.scenarios.map((s) => ({ id: s.scenario, ms: s.durationMs, pages: s.pages.length, errors: s.pageErrors.length, blocked: s.blocked?.kind })),
    pageErrors: pageErrors.slice(0, 10),
    pageErrorCount: pageErrors.length,
    redirectedTo: scan.redirect?.to,
    error: scan.error,
  };
}

/** Logs a site that threw, with where it was and the error's stack. */
export function logSiteFailure(log: Logger, site: Site, e: unknown, t: ReturnType<typeof stepTracker>, extra: Record<string, unknown> = {}) {
  const cause = errorCause(e);
  log.error("site.failed", `${site.url} failed during "${t.last}": ${String((e as any)?.message ?? e).split("\n")[0]}`, {
    siteId: site.id, host: site.host, ms: t.elapsed(), err: errorInfo(e), data: { cause, lastStep: t.last, slowestSteps: t.slowest(), ...extra },
  });
  return cause;
}

/** Failures counted by cause, for the summary at the end of a run. */
export class FailureTally {
  private by = new Map<string, string[]>();
  add(cause: string, siteId: string) { this.by.set(cause, [...(this.by.get(cause) ?? []), siteId]); }
  get size() { return [...this.by.values()].reduce((n, v) => n + v.length, 0); }
  summary() { return [...this.by.entries()].sort((a, b) => b[1].length - a[1].length).map(([cause, sites]) => ({ cause, count: sites.length, sites: sites.slice(0, 20) })); }
  text() { return this.summary().map((x) => `${x.cause} ×${x.count}`).join(", "); }
}

/**
 * Everything needed to troubleshoot one run, as one JSON file: the run with its whole log,
 * every structured event for it (local mode), the location checks, failures by cause, and
 * the environment. Safe to share inside the company: secrets are redacted and IPs masked.
 */
export function buildDiagnostics(run: RunInfo, opts: { cloud?: boolean } = {}) {
  const events: LogEvent[] = opts.cloud ? [] : readLogs({ runId: run.id, since: new Date(Date.parse(run.startedAt) - 86400_000) });
  const failures = new Map<string, { count: number; sites: string[] }>();
  for (const e of events.filter((x) => x.event === "site.failed")) {
    const c = String(e.data?.cause ?? "Unknown error");
    const f = failures.get(c) ?? { count: 0, sites: [] };
    f.count++; if (e.siteId && f.sites.length < 20) f.sites.push(e.siteId);
    failures.set(c, f);
  }
  return {
    kind: "cookie-compliance-monitor diagnostics",
    generatedAt: new Date().toISOString(),
    environment: environmentSnapshot(),
    run: { ...run, log: undefined, egress: undefined },
    summary: {
      state: run.state, pauseReason: run.pauseReason, sites: run.siteIds.length, completed: run.completed.length, failed: run.failed.length,
      inProgress: run.progress,
      failuresByCause: [...failures.entries()].map(([cause, v]) => ({ cause, ...v })).sort((a, b) => b.count - a.count),
      warnings: events.filter((e) => e.level === "warn").length, errors: events.filter((e) => e.level === "error").length,
    },
    locationChecks: events.filter((e) => e.event === "location.check").map((e) => ({ t: e.t, level: e.level, ...e.data })),
    runLog: run.log,
    events,
    ...(opts.cloud ? { note: "Scanner events are in CloudWatch: log group /ccm-<env>/scanner/<scanner id>. docs/DEPLOYMENT.md §12.1 has queries for a run id." } : {}),
  };
}
