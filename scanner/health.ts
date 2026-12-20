// Site health: counts failed scans and checks per site, and marks a site dead as soon as it has
// failed SETTINGS.deadAfterFailures times in a row (default 3), however long that took.
//
// - A failure is a scan or check that found the site dead or offline (no DNS, refused, timed
//   out, certificate, 404/410, parked, no site on the host, broken redirect, 5xx), or found that
//   it only redirects to another site and has no pages of its own (nothing to assess).
// - Bot walls and sign-in pages are successes: the site answered. So is a start page that
//   redirects elsewhere when the host still serves pages of its own (they are scanned instead).
//   Scanner errors change nothing.
// - Any success resets the count, so a site that answers from one location and not from
//   another is never marked dead.
// - Dead sites stay in the list with their history; passes skip them. A recheck that finds the
//   site back restores it, unless someone marked it dead by hand (then only "Bring back" does).
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SETTINGS } from "./config";
import { REACH_TAGS, classifyScan, type ReachTag } from "./reachability";
import type { SiteScan } from "./types";

export type HealthState = "active" | "failing" | "dead";
/** "check" is the reachability check (reachcheck.ts); "quick-check" and "recheck" are its older forms, kept in history. */
export type HealthSource = "scan" | "check" | "quick-check" | "recheck" | "manual";
export type HealthOutcome = "ok" | "fail" | "neutral";

export interface HealthEvent {
  at: string;
  source: HealthSource;
  outcome: HealthOutcome;
  jurisdiction?: string;
  runId?: string;
  tags: ReachTag[];
  detail?: string;
}

export interface SiteHealth {
  siteId: string;
  state: HealthState;
  /** Failures in a row since the last success. */
  failures: number;
  firstFailureAt?: string;
  lastFailureAt?: string;
  lastOkAt?: string;
  deadSince?: string;
  deadBy?: "auto" | "manual";
  deadReason?: string;
  restoredAt?: string;
  /** Newest last; capped. */
  events: HealthEvent[];
}

export interface HealthRules { /** Failures in a row that mark a site dead. */ failures: number; /** Failures in a row that tag a site offline. */ offline?: number }
export const healthRules = (): HealthRules => ({ failures: SETTINGS.deadAfterFailures, offline: SETTINGS.offlineAfterFailures });

/**
 * Offline: the site failed to load (name doesn't resolve, no connection, timeout, error page…)
 * this many scans or checks in a row, or it is dead. One scan or check that reaches it again
 * brings it back online. Unlike dead, an offline site is still scanned.
 */
export const isOffline = (h: { state: string; failures: number } | undefined, after = SETTINGS.offlineAfterFailures) =>
  !!h && (h.state === "dead" || h.failures >= after);

/** Tags that mean the site is dead or offline. */
export const FAIL_TAGS: ReachTag[] = ["dns", "connection", "timeout", "tls", "not-found", "parked", "no-site", "broken-redirect", "server-error", "redirects-away"];
const FAIL = new Set<ReachTag>(FAIL_TAGS);
/** Tags that mean the site answered, even though it couldn't be scanned. */
const ANSWERED = new Set<ReachTag>(["bot-blocked", "sign-in"]);
const MAX_EVENTS = 40;

export const newHealth = (siteId: string): SiteHealth => ({ siteId, state: "active", failures: 0, events: [] });

/** What one scan says about a site's health. */
export function eventForScan(scan: SiteScan): HealthEvent {
  const c = classifyScan(scan);
  const outcome: HealthOutcome = c.reachable ? "ok" : c.tags.some((t) => FAIL.has(t)) ? "fail" : c.tags.some((t) => ANSWERED.has(t)) ? "ok" : "neutral";
  return {
    at: scan.finishedAt, source: scan.quickCheck ? "check" : "scan", outcome, jurisdiction: scan.jurisdiction, runId: scan.runId,
    tags: c.tags, detail: c.reachable ? undefined : c.reason,
  };
}

const failDetail = (tags: ReachTag[]) => tags.filter((t) => FAIL.has(t)).map((t) => REACH_TAGS[t].label.toLowerCase()).join(", ") || "failed";

/** Apply one event. Pure: returns a new record. */
export function applyEvent(prev: SiteHealth, ev: HealthEvent, rules: HealthRules = healthRules()): SiteHealth {
  const h: SiteHealth = { ...prev, events: [...prev.events, ev].slice(-MAX_EVENTS) };
  if (ev.outcome === "ok") {
    h.lastOkAt = ev.at;
    h.failures = 0;
    h.firstFailureAt = h.lastFailureAt = undefined;
    if (h.state === "failing") h.state = "active";
    if (h.state === "dead" && h.deadBy !== "manual" && ev.source !== "manual") {
      h.state = "active";
      h.restoredAt = ev.at;
      h.deadSince = h.deadBy = h.deadReason = undefined;
    }
  } else if (ev.outcome === "fail") {
    h.failures += 1;
    h.firstFailureAt ??= ev.at;
    h.lastFailureAt = ev.at;
    if (h.state !== "dead") {
      if (h.failures >= rules.failures) markDead(h, ev.at, failDetail(ev.tags));
      else h.state = "failing";
    }
  }
  return h;
}

function markDead(h: SiteHealth, at: string, why: string) {
  h.state = "dead";
  h.deadSince = at;
  h.deadBy = "auto";
  h.deadReason = `${h.failures} failed scans/checks in a row${h.firstFailureAt ? ` since ${h.firstFailureAt.slice(0, 10)}` : ""} (${why})`;
}

/**
 * Bring a stored record in line with the current rule: a site that already has the failures
 * (for example from before the rule changed) is dead. Never brings a dead site back.
 */
export function applyRules(prev: SiteHealth, rules: HealthRules = healthRules()): SiteHealth {
  if (prev.state === "dead" || prev.failures < rules.failures) return prev;
  const h: SiteHealth = { ...prev };
  const last = [...h.events].reverse().find((e) => e.outcome === "fail");
  markDead(h, h.lastFailureAt ?? last?.at ?? new Date().toISOString(), last ? failDetail(last.tags) : "failed");
  return h;
}

/** Mark dead by hand, or bring back. */
export function applyManual(prev: SiteHealth, action: "mark-dead" | "restore", note?: string, at = new Date().toISOString()): SiteHealth {
  const ev: HealthEvent = { at, source: "manual", outcome: "neutral", tags: [], detail: action === "mark-dead" ? `Marked dead by hand${note ? `: ${note}` : ""}` : `Brought back by hand${note ? `: ${note}` : ""}` };
  const h: SiteHealth = { ...prev, events: [...prev.events, ev].slice(-MAX_EVENTS) };
  if (action === "mark-dead") {
    h.state = "dead"; h.deadSince = at; h.deadBy = "manual"; h.deadReason = note ? `Marked dead by hand: ${note}` : "Marked dead by hand";
  } else {
    h.state = "active"; h.restoredAt = at; h.failures = 0;
    h.firstFailureAt = h.lastFailureAt = h.deadSince = h.deadBy = h.deadReason = undefined;
  }
  return h;
}

// ---------------------------------------------------------------- storage

const file = () => path.join(SETTINGS.dataDir, "sites", "health.json");

/** Every site's record, with the current dead rule applied (see applyRules). */
export function loadHealth(): Record<string, SiteHealth> {
  let all: Record<string, SiteHealth>;
  try { all = JSON.parse(fs.readFileSync(file(), "utf8")); } catch { return {}; }
  const rules = healthRules();
  for (const [id, h] of Object.entries(all)) all[id] = applyRules(h, rules);
  return all;
}

/**
 * Apply the current dead rule to the stored records and save them. Returns the sites it marked
 * dead. Run at startup, so sites that were over the limit before the rule changed are dead now.
 */
export function reapplyRules(): { siteId: string; failures: number }[] {
  let raw: Record<string, SiteHealth>;
  try { raw = JSON.parse(fs.readFileSync(file(), "utf8")); } catch { return []; }
  const all = loadHealth();
  const changed = Object.values(all).filter((h) => h.state === "dead" && raw[h.siteId]?.state !== "dead").map((h) => ({ siteId: h.siteId, failures: h.failures }));
  if (changed.length) saveHealth(all);
  return changed;
}

function saveHealth(all: Record<string, SiteHealth>) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 1));
  fs.renameSync(tmp, file());
}

export const getHealth = (siteId: string): SiteHealth => loadHealth()[siteId] ?? newHealth(siteId);

function update(siteId: string, fn: (h: SiteHealth) => SiteHealth): { before: SiteHealth; after: SiteHealth } {
  const all = loadHealth();
  const before = all[siteId] ?? newHealth(siteId);
  const after = fn(before);
  all[siteId] = after;
  saveHealth(all);
  return { before, after };
}

export const recordEvent = (siteId: string, ev: HealthEvent) => update(siteId, (h) => applyEvent(h, ev));
export const recordScan = (scan: SiteScan) => recordEvent(scan.siteId, eventForScan(scan));
export const setManual = (siteId: string, action: "mark-dead" | "restore", note?: string) => update(siteId, (h) => applyManual(h, action, note)).after;

export function deadSiteIds(all = loadHealth()): Set<string> {
  return new Set(Object.values(all).filter((h) => h.state === "dead").map((h) => h.siteId));
}

/** One line for logs: "now failing (2 of 3)", "marked dead", "back". */
export function transition(before: SiteHealth, after: SiteHealth, rules = healthRules()): string | undefined {
  if (before.state !== "dead" && after.state === "dead") return `marked dead (${after.deadReason})`;
  if (before.state === "dead" && after.state !== "dead") return "back: restored to the scan list";
  if (after.state === "failing" && after.failures !== before.failures) return `failing (${after.failures} of ${rules.failures} in a row)`;
  return undefined;
}
