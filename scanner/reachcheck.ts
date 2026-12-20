// The reachability check: one check that decides whether a site is reachable, used on its own
// (any list of sites: one site, the offline list, the dead list, everything, or a pasted list)
// and, optionally, before a compliance scan to skip sites that are down.
//
// For each site:
// 1. One plain HTTP request (probe.ts), following redirects by hand.
//    No DNS, or refused over HTTPS and HTTP: down. No browser needed.
// 2. Otherwise one browser load of the start page, which decides: a real page (live), a bot wall
//    or sign-in (blocked: the site answered), or not live (down: 404/410, parked, "no site here"
//    hosting pages, timeouts, certificate and server errors). When the start page sends visitors
//    to another site, the checker looks for pages the host still serves itself (pages found by
//    earlier scans, then the sitemap): one that loads makes the site live; none makes it
//    redirected, a site with no content of its own.
//    Where there is no browser (the hub's Lambda functions), the plain request decides, and the
//    result is marked unconfirmed.
//
// Results feed site health (health.ts) like scans do: live and blocked count as the site
// answering; down and redirected (nothing of its own to assess) count a failure; a checker error
// counts nothing. So one check can bring an offline or dead site back, or move a site toward
// offline and dead, where compliance scans skip it.
import { classifyNavError, inspectPage } from "./blocked";
import { goto, newScanContext } from "./browser";
import { findOwnPage, readCrawlCache } from "./crawl";
import { RULE_SET_VERSION, SETTINGS, jurisdiction } from "./config";
import { describeRedirect, finishScoring, redirectFindings } from "./checks";
import { dueForNewCheck } from "./newsites";
import { isOffline, recordEvent, transition, type HealthEvent, type HealthState, type SiteHealth } from "./health";
import { errorInfo, logger as rootLogger, type Logger } from "./log";
import { probeUrl, type FetchLike, type ProbeResult } from "./probe";
import { sameSiteHost, tagsForReason, type ReachTag } from "./reachability";
import type { EgressInfo, GeoMethod, PassDef, Site, SiteScan } from "./types";

export type ReachVerdict = "live" | "redirected" | "blocked" | "down" | "error";

export const VERDICTS: Record<ReachVerdict, { label: string; help: string }> = {
  live: { label: "Live", help: "The start page loads a real page." },
  redirected: { label: "Redirected", help: "The start page sends visitors to another site, and the host has no pages of its own. Nothing to assess: counts as a failure, so after 3 in a row the site is offline and dead, and scans skip it." },
  blocked: { label: "Blocked", help: "The site answered, but bot protection or a sign-in page kept the checker out. It is reachable." },
  down: { label: "Down", help: "No working page: the name doesn't resolve, the connection fails or times out, or the page is gone, parked or an error." },
  error: { label: "Checker error", help: "The checker itself failed (for example the browser closed). This says nothing about the site; check it again." },
};

export interface ReachCheck {
  siteId: string;
  url: string;
  host: string;
  name?: string;
  /** False for a pasted address that isn't in the site list: checked, but nothing is recorded. */
  inList: boolean;
  at: string;
  ms: number;
  verdict: ReachVerdict;
  tags: ReachTag[];
  detail: string;
  status?: number;
  finalUrl?: string;
  /** A browser load decided (or no browser was needed). False: the plain request alone decided. */
  confirmed: boolean;
  probe: { state: ProbeResult["state"]; status?: number; failure?: ProbeResult["failure"]; detail: string; finalUrl?: string };
  browser?: { live: boolean; reason?: string; blocked?: string; blockedKind?: string; finalUrl?: string; ownPage?: string };
  /** After recording: the site's health. */
  state?: HealthState;
  online?: boolean;
  failures?: number;
  /** "marked dead", "back: restored…", "failing (2 of 3…)", "back online". */
  change?: string;
}

export interface CheckOptions {
  /** The location whose browser settings (language, time zone, headers) the browser load uses. Default US. */
  jurisdiction?: string;
  /** Load the start page in the browser when the plain request answers. Default true. */
  browser?: boolean;
  fetch?: FetchLike;
  /** Record each result in site health. Default true. A compliance scan records its own result instead. */
  record?: boolean;
  probeConcurrency?: number;
  browserConcurrency?: number;
  cancelled?: () => boolean;
  onResult?: (c: ReachCheck, done: number, total: number) => void;
  logger?: Logger;
}

const hostOf = (u: string) => { try { return new URL(u).host.toLowerCase(); } catch { return ""; } };

/**
 * Load the start page once in the browser. Bot walls and sign-in pages count as answering. When
 * it ends on another site, look for a page of the host's own (as a compliance scan does).
 */
async function browserLoad(site: Site, j: string): Promise<NonNullable<ReachCheck["browser"]>> {
  const ctx = await newScanContext(site, jurisdiction(j));
  try {
    const page = await ctx.newPage();
    const { res, err, redirects } = await goto(page, site.url);
    const v = err ? classifyNavError(err) : await inspectPage(page, res);
    const end = redirects?.at(-1)?.url ?? v.finalUrl;
    const broken = v.blocked && (v.blocked.kind === "timeout" || v.blocked.kind === "error");
    const live = v.live && !broken;
    const startHost = site.host || hostOf(site.url);
    const ownPage = live && end && !sameSiteHost(hostOf(end), startHost)
      ? await findOwnPage(ctx, page, site, readCrawlCache(site.id)?.pages.filter((u) => u !== site.url) ?? []).catch(() => undefined)
      : undefined;
    return {
      live, ownPage,
      reason: !v.live ? `${v.notLiveReason}${end && end !== site.url ? ` (after redirect to ${end})` : ""}` : broken ? v.blocked!.detail : undefined,
      blocked: v.blocked && !broken ? v.blocked.detail : undefined,
      blockedKind: v.blocked && !broken ? v.blocked.kind : undefined,
      finalUrl: end,
    };
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

/** The verdict from the plain request alone (no browser). */
function fromProbe(probe: ProbeResult, startHost: string): Pick<ReachCheck, "verdict" | "tags" | "detail"> {
  const s = probe.status;
  if (probe.failure) return { verdict: "down", tags: tagsForReason(probe.detail).length ? tagsForReason(probe.detail) : ["connection"], detail: probe.detail };
  if (s === 401) return { verdict: "blocked", tags: ["sign-in"], detail: `${probe.detail} (sign-in)` };
  if (s === 403 || s === 429) return { verdict: "blocked", tags: ["bot-blocked"], detail: probe.detail };
  if (probe.state === "not-live" || probe.state === "error") {
    const tags = tagsForReason(probe.detail, s);
    return { verdict: "down", tags: tags.length ? tags : ["connection"], detail: probe.detail };
  }
  if (probe.finalUrl && !sameSiteHost(hostOf(probe.finalUrl), startHost)) return { verdict: "redirected", tags: ["redirects-away"], detail: `Redirects to ${probe.finalUrl}` };
  return { verdict: "live", tags: [], detail: probe.detail };
}

/** Check one site. Records nothing. */
export async function checkSite(site: Site, opts: Pick<CheckOptions, "jurisdiction" | "browser" | "fetch"> & { browserSlot?: <T>(f: () => Promise<T>) => Promise<T> } = {}): Promise<ReachCheck> {
  const t0 = Date.now();
  const at = new Date().toISOString();
  const startHost = site.host || hostOf(site.url);
  const probe = await probeUrl(site.url, { fetch: opts.fetch });
  const base = {
    siteId: site.id, url: site.url, host: startHost, name: site.name, inList: true, at,
    status: probe.status, finalUrl: probe.finalUrl,
    probe: { state: probe.state, status: probe.status, failure: probe.failure, detail: probe.detail, finalUrl: probe.finalUrl },
  };
  const done = (r: Pick<ReachCheck, "verdict" | "tags" | "detail" | "confirmed"> & Partial<ReachCheck>): ReachCheck => ({ ...base, ...r, ms: Date.now() - t0 });

  // No DNS, or refused over HTTPS and HTTP: a browser would fail the same way.
  if (probe.failure === "dns" || probe.failure === "refused") return done({ ...fromProbe(probe, startHost), confirmed: true });
  if (opts.browser === false) return done({ ...fromProbe(probe, startHost), confirmed: false });

  let b: NonNullable<ReachCheck["browser"]>;
  try {
    const load = () => browserLoad(site, opts.jurisdiction ?? "US");
    b = await (opts.browserSlot ? opts.browserSlot(load) : load());
  } catch (e: any) {
    return done({ verdict: "error", tags: ["scan-error"], detail: `Checker error: ${String(e?.message || e).split("\n")[0]}. The plain request got: ${probe.detail}.`, confirmed: false });
  }
  const end = b.finalUrl;
  if (b.live) {
    if (end && !sameSiteHost(hostOf(end), startHost)) {
      if (b.ownPage) return done({ verdict: "live", tags: [], detail: `The start page redirects to ${end}, but the site's own pages load (${b.ownPage})`, finalUrl: end, browser: b, confirmed: true });
      return done({ verdict: "redirected", tags: ["redirects-away"], detail: `Redirects to ${end}; no pages of its own`, finalUrl: end, browser: b, confirmed: true });
    }
    if (b.blocked) {
      const tag: ReachTag = b.blockedKind === "denied" ? "sign-in" : "bot-blocked";
      return done({ verdict: "blocked", tags: [tag], detail: `Answers behind ${b.blocked.charAt(0).toLowerCase()}${b.blocked.slice(1)}`, finalUrl: end, browser: b, confirmed: true });
    }
    return done({ verdict: "live", tags: [], detail: `The page loads${probe.failure || (probe.status ?? 200) >= 400 ? ` (the plain request got ${probe.detail})` : ""}`, finalUrl: end, browser: b, confirmed: true });
  }
  const tags = tagsForReason(b.reason ?? probe.detail, probe.status);
  return done({ verdict: "down", tags: tags.length ? tags : ["connection"], detail: b.reason ?? probe.detail, finalUrl: end, browser: b, confirmed: true });
}

/**
 * What a check says about the site's health: down counts a failure, and so does redirected (the
 * site has nothing of its own to assess); live and blocked count as working.
 */
export function healthEventFor(c: ReachCheck): HealthEvent {
  // Without a browser load (the hub's plain requests), an answer is not proof the site works and a
  // 404 or 5xx may be served only to plain requests: neither moves health. No DNS and refused
  // connections are confirmed without a browser, and count.
  const outcome = c.verdict === "error" || !c.confirmed ? "neutral" : c.verdict === "down" || c.verdict === "redirected" ? "fail" : "ok";
  return { at: c.at, source: "check", outcome, tags: outcome === "ok" ? [] : c.tags, detail: `Reachability check: ${VERDICTS[c.verdict].label.toLowerCase()}. ${c.detail}` };
}

/** Record one check in site health, and note what changed. */
export function recordCheck(c: ReachCheck, record: (siteId: string, ev: HealthEvent) => { before: SiteHealth; after: SiteHealth } = recordEvent): ReachCheck {
  const { before, after } = record(c.siteId, healthEventFor(c));
  let change = transition(before, after);
  const wasOffline = isOffline(before), nowOffline = isOffline(after);
  if (wasOffline && !nowOffline && after.state !== "dead" && before.state !== "dead") change = "back online";
  if (!wasOffline && nowOffline && after.state !== "dead") change = change ? `now offline: ${change}` : "now offline";
  if ((c.verdict === "live" || c.verdict === "blocked") && after.state === "dead" && after.deadBy === "manual") change = "answers, but was marked dead by hand: only Bring back restores it";
  return { ...c, state: after.state, online: !nowOffline, failures: after.failures, change };
}

function semaphore(n: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(f: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((r) => waiting.push(r));
    active++;
    try { return await f(); } finally { active--; waiting.shift()?.(); }
  };
}

/**
 * Check a list of sites: plain requests many at a time, browser loads a few at a time.
 * Sites not in the site list (`inList: false`) are checked but never recorded.
 */
export async function checkReachability(sites: (Site & { inList?: boolean })[], opts: CheckOptions = {}): Promise<ReachCheck[]> {
  const log = opts.logger ?? rootLogger;
  const out: ReachCheck[] = [];
  const browserSlot = semaphore(Math.max(1, opts.browserConcurrency ?? SETTINGS.concurrency));
  let next = 0;
  const worker = async () => {
    while (next < sites.length && !opts.cancelled?.()) {
      const site = sites[next++];
      let c: ReachCheck;
      try {
        c = await checkSite(site, { jurisdiction: opts.jurisdiction, browser: opts.browser, fetch: opts.fetch, browserSlot });
      } catch (e) {
        c = { siteId: site.id, url: site.url, host: site.host, name: site.name, inList: true, at: new Date().toISOString(), ms: 0, verdict: "error", tags: ["scan-error"], detail: `Checker error: ${(e as Error)?.message ?? e}`, confirmed: false, probe: { state: "error", detail: "not run" } };
        log.error("reach.error", `Reachability check of ${site.url} failed: ${(e as Error)?.message ?? e}`, { siteId: site.id, host: site.host, err: errorInfo(e) });
      }
      c.inList = site.inList !== false;
      if (c.inList && opts.record !== false) c = recordCheck(c);
      out.push(c);
      (c.verdict === "live" ? log.info : c.verdict === "error" ? log.error : c.verdict === "down" ? log.warn : log.info)("reach.result",
        `${site.url} → ${VERDICTS[c.verdict].label}: ${c.detail}${c.change ? ` (${c.change})` : ""}`,
        { siteId: site.id, host: c.host, ms: c.ms, data: { verdict: c.verdict, tags: c.tags, confirmed: c.confirmed, probe: c.probe, browser: c.browser, state: c.state, change: c.change, inList: c.inList } });
      opts.onResult?.(c, out.length, sites.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, opts.probeConcurrency ?? SETTINGS.quickCheckConcurrency), sites.length || 1) }, worker));
  return out;
}

/** The stored result for a site a compliance scan skipped because the check found it down. */
export function unreachableScan(c: ReachCheck, site: Site, pass: PassDef, runId: string, egress?: EgressInfo): SiteScan {
  const j = jurisdiction(pass.jurisdiction);
  const reason = `Reachability check: ${c.detail}`;
  const scan: SiteScan = {
    runId, siteId: site.id, siteUrl: site.url, jurisdiction: j.id, passId: pass.id, geoMethod: pass.geoMethod as GeoMethod, egress,
    live: { live: false, reason, status: c.status, finalUrl: c.finalUrl }, scenarios: [], status: "not-live", cmpVendor: "none", startedAt: c.at, finishedAt: c.at,
    ruleSetVersion: RULE_SET_VERSION, quickCheck: { detail: c.detail, failure: c.probe.failure ?? c.tags[0] ?? "other" },
    findings: [{ checkId: "SITE_NOT_LIVE", severity: "info", subject: reason, message: `Not live: ${reason}`, evidence: { tags: c.tags }, source: "rule" }],
  };
  finishScoring(scan, j);
  return scan;
}

/** Whether a compliance scan skips the site after the check: down, or redirected with nothing of its own. */
export const skipsScan = (c: ReachCheck | undefined) => c?.verdict === "down" || (c?.verdict === "redirected" && c.confirmed);

/** The stored result for a site a compliance scan skipped after the check: unreachable, or redirected. */
export function skippedScan(c: ReachCheck, site: Site, pass: PassDef, runId: string, egress?: EgressInfo): SiteScan {
  if (c.verdict !== "redirected" || !c.finalUrl) return unreachableScan(c, site, pass, runId, egress);
  const j = jurisdiction(pass.jurisdiction);
  const redirect = describeRedirect(site.url, c.finalUrl);
  const scan: SiteScan = {
    runId, siteId: site.id, siteUrl: site.url, jurisdiction: j.id, passId: pass.id, geoMethod: pass.geoMethod as GeoMethod, egress,
    live: { live: true, status: c.status, finalUrl: c.finalUrl, redirects: [{ url: site.url }, { url: c.finalUrl }] }, redirect,
    scenarios: [], status: "redirected", cmpVendor: "none", startedAt: c.at, finishedAt: c.at,
    ruleSetVersion: RULE_SET_VERSION, quickCheck: { detail: c.detail, failure: "redirects-away" },
    findings: redirectFindings(redirect),
  };
  finishScoring(scan, j);
  return scan;
}

// ---------------------------------------------------------------- choosing the sites

/** new: new sites (added from OneTrust) due for their every-other-day check. */
export type CheckFilter = "all" | "online" | "offline" | "dead" | "new";

export interface CheckSelection {
  /** Site ids from the list. */
  siteIds?: string[];
  /** A preset: every company-owned site, or those online, offline (dead included) or dead. */
  filter?: CheckFilter;
  /** Pasted addresses or hosts, one per entry. Ones in the site list are matched to it. */
  list?: string[];
}

/** The sites a selection names. Pasted entries not in the list come back as ad hoc sites (`inList: false`). */
export function selectSites(sel: CheckSelection, all: Site[], health: Record<string, SiteHealth>): { sites: (Site & { inList?: boolean })[]; label: string; unknown: string[] } {
  const owned = all.filter((s) => s.trimbleOwned);
  const off = (s: Site) => isOffline(health[s.id]);
  const out = new Map<string, Site & { inList?: boolean }>();
  const parts: string[] = [];
  const unknown: string[] = [];
  if (sel.siteIds?.length) {
    for (const id of sel.siteIds) { const s = all.find((x) => x.id === id); if (s) out.set(s.id, s); else unknown.push(id); }
    parts.push(sel.siteIds.length === 1 ? (all.find((x) => x.id === sel.siteIds![0])?.url ?? sel.siteIds[0]) : `${sel.siteIds.length} chosen sites`);
  }
  if (sel.filter) {
    const pick = sel.filter === "all" ? owned : sel.filter === "dead" ? owned.filter((s) => health[s.id]?.state === "dead") : sel.filter === "offline" ? owned.filter(off)
      : sel.filter === "new" ? dueForNewCheck(owned, health) : owned.filter((s) => !off(s));
    for (const s of pick) out.set(s.id, s);
    parts.push({ all: "all sites", online: "online sites", offline: "offline sites", dead: "dead sites", new: "new sites due for a check" }[sel.filter]);
  }
  if (sel.list?.length) {
    let pasted = 0;
    for (const raw of sel.list.map((x) => x.trim()).filter(Boolean)) {
      const byId = all.find((x) => x.id === raw);
      if (byId) { pasted++; out.set(byId.id, byId); continue; }
      const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw.replace(/^\/+/, "")}`;
      const host = hostOf(url);
      // A host name needs a dot (or a port): a stray word is a typo, not a site.
      if (!host || !/\.|:\d+$/.test(host)) { unknown.push(raw); continue; }
      const s = all.find((x) => x.id === raw || x.url === raw || x.host === host) ?? all.find((x) => sameSiteHost(x.host, host) && x.url.replace(/\/$/, "") === url.replace(/\/$/, ""));
      pasted++;
      if (s) out.set(s.id, s);
      else out.set(`adhoc:${host}`, { id: `adhoc-${host.replace(/[^a-z0-9]+/g, "-")}`, url, host, name: host, trimbleOwned: false, inList: false } as Site & { inList: boolean });
    }
    parts.push(`${pasted} pasted site(s)`);
  }
  return { sites: [...out.values()], label: parts.join(" + ") || "nothing", unknown };
}

/** Current counts for the presets. */
export function selectionCounts(all: Site[], health: Record<string, SiteHealth>) {
  const owned = all.filter((s) => s.trimbleOwned);
  const offline = owned.filter((s) => isOffline(health[s.id])).length;
  return { all: owned.length, online: owned.length - offline, offline, dead: owned.filter((s) => health[s.id]?.state === "dead").length, new: dueForNewCheck(owned, health).length };
}

