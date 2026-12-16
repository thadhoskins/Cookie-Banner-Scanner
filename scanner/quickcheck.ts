// Quick reachability check and dead-site recheck.
//
// Quick check: one plain HTTP request per site (QUICK_CHECK_CONCURRENCY at a time). A pass
// skips a site only when its name doesn't resolve or it refuses connections over both HTTPS
// and HTTP; anything else still gets the full browser scan, which decides.
//
// Recheck (dead sites): the quick check, then, if the site answered, one real browser load so
// a parked page or a "no site here" hosting page doesn't count as back.
import { classifyNavError, inspectPage } from "./blocked";
import { goto, newScanContext } from "./browser";
import { RULE_SET_VERSION, SETTINGS, jurisdiction } from "./config";
import { finishScoring } from "./checks";
import { getHealth, recordEvent, transition, type HealthEvent, type SiteHealth } from "./health";
import { probeUrl, type FetchLike, type ProbeResult } from "./probe";
import { tagsForReason } from "./reachability";
import type { EgressInfo, GeoMethod, PassDef, Site, SiteScan } from "./types";

export interface QuickResult { site: Site; at: string; probe: ProbeResult; skip: boolean }

/** No DNS, or refused over HTTPS and HTTP: a browser load would fail the same way. */
export const shouldSkip = (p: ProbeResult) => p.failure === "dns" || p.failure === "refused";

export async function quickCheck(sites: Site[], opts: { fetch?: FetchLike; concurrency?: number; onProgress?: (done: number, total: number, r: QuickResult) => void; cancelled?: () => boolean } = {}): Promise<QuickResult[]> {
  const out: QuickResult[] = [];
  let next = 0, done = 0;
  const worker = async () => {
    while (next < sites.length && !opts.cancelled?.()) {
      const site = sites[next++];
      const probe = await probeUrl(site.url, { fetch: opts.fetch });
      const r = { site, at: new Date().toISOString(), probe, skip: shouldSkip(probe) };
      out.push(r);
      opts.onProgress?.(++done, sites.length, r);
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? SETTINGS.quickCheckConcurrency, sites.length || 1) }, worker));
  return out;
}

/** The stored result for a site a pass skipped: not live, with the quick check's reason. */
export function quickCheckScan(r: QuickResult, pass: PassDef, runId: string, egress?: EgressInfo): SiteScan {
  const j = jurisdiction(pass.jurisdiction);
  const reason = `Quick check: ${r.probe.detail}`;
  const scan: SiteScan = {
    runId, siteId: r.site.id, siteUrl: r.site.url, jurisdiction: j.id, passId: pass.id, geoMethod: pass.geoMethod as GeoMethod, egress,
    live: { live: false, reason }, scenarios: [], status: "not-live", cmpVendor: "none", startedAt: r.at, finishedAt: r.at,
    ruleSetVersion: RULE_SET_VERSION, quickCheck: { detail: r.probe.detail, failure: r.probe.failure ?? "other" },
    findings: [{ checkId: "SITE_NOT_LIVE", severity: "info", subject: reason, message: `Not live: ${reason}`, evidence: {}, source: "rule" }],
  };
  finishScoring(scan, j);
  return scan;
}

/** Health event for a standalone quick check: only "no DNS" and "refused" count as failures. */
export function quickCheckEvent(r: QuickResult): HealthEvent {
  return {
    at: r.at, source: "quick-check", outcome: r.skip ? "fail" : "neutral",
    tags: r.skip ? tagsForReason(r.probe.detail) : [], detail: `Quick check: ${r.probe.detail}`,
  };
}

// ---------------------------------------------------------------- recheck

export interface RecheckResult {
  siteId: string;
  url: string;
  at: string;
  /** The site works again (HTTP answer and a real page in the browser). */
  back: boolean;
  /** Restored to the scan list by this recheck. */
  restored: boolean;
  detail: string;
  probe: ProbeResult;
  browser?: { live: boolean; reason?: string; blocked?: string; finalUrl?: string };
  health: SiteHealth;
}

/** Load the start page once in the browser. Bot walls and sign-in pages count as answering. */
async function browserLoad(site: Site): Promise<NonNullable<RecheckResult["browser"]>> {
  const ctx = await newScanContext(site, jurisdiction("US-TX"));
  try {
    const page = await ctx.newPage();
    const { res, err, redirects } = await goto(page, site.url);
    const v = err ? classifyNavError(err) : await inspectPage(page, res);
    const end = redirects?.at(-1)?.url ?? v.finalUrl;
    const broken = v.blocked && (v.blocked.kind === "timeout" || v.blocked.kind === "error");
    return {
      live: v.live && !broken,
      reason: !v.live ? `${v.notLiveReason}${end && end !== site.url ? ` (after redirect to ${end})` : ""}` : broken ? v.blocked!.detail : undefined,
      blocked: v.blocked && !broken ? v.blocked.detail : undefined,
      finalUrl: end,
    };
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

export async function recheckSite(site: Site, opts: { fetch?: FetchLike } = {}): Promise<RecheckResult> {
  const at = new Date().toISOString();
  const probe = await probeUrl(site.url, { fetch: opts.fetch });
  let browser: RecheckResult["browser"];
  let back = false;
  let detail: string;
  let scannerError: string | undefined;
  if (shouldSkip(probe)) {
    detail = `Still down: ${probe.detail}`;
  } else {
    // The plain request may be turned away where a browser isn't (or the reverse), so the browser decides.
    browser = await browserLoad(site).catch((e) => { scannerError = String(e?.message || e).split("\n")[0]; return { live: false, reason: `scanner error: ${scannerError}` }; });
    back = browser.live;
    detail = back ? `Works again: the page loads in the browser${probe.failure ? "" : ` (plain request ${probe.detail})`}${browser.blocked ? `, behind ${browser.blocked.toLowerCase()}` : ""}`
      : `Still down: ${browser.reason ?? probe.detail}`;
  }
  const before = getHealth(site.id);
  const tags = back ? [] : tagsForReason(browser?.reason ?? probe.detail, probe.status);
  // A scanner problem (for example the browser closed) says nothing about the site.
  const outcome = back ? "ok" : scannerError ? "neutral" : "fail";
  const { after } = recordEvent(site.id, { at, source: "recheck", outcome, tags: back ? [] : scannerError ? ["scan-error"] : tags.length ? tags : ["connection"], detail });
  const restored = before.state === "dead" && after.state !== "dead";
  if (back && after.state === "dead" && after.deadBy === "manual") detail += ". It was marked dead by hand, so it stays dead until someone clicks Bring back.";
  return { siteId: site.id, url: site.url, at, back, restored, detail, probe, browser, health: after };
}

// ---------------------------------------------------------------- check jobs (dashboard button, CLI)

export type CheckScope = "active" | "dead";

export interface CheckRow {
  siteId: string;
  url: string;
  name: string;
  /** answers: an HTTP answer · no-answer: none, but the browser scan will still try · down: no DNS / refused (a pass skips it)
   *  back: a dead site works again and was restored · answers-manual: works, but was marked dead by hand · still-dead */
  result: "answers" | "no-answer" | "down" | "back" | "answers-manual" | "still-dead";
  detail: string;
  state: SiteHealth["state"];
  failures: number;
  /** "marked dead", "back", "failing (2 of 3...)". */
  change?: string;
  at: string;
}

/**
 * scope "active": quick check of the given sites; "no DNS" and "refused" count as failures.
 * scope "dead": recheck each site (quick check, then a browser load) and restore the ones that are back.
 */
export async function checkSites(sites: Site[], scope: CheckScope, opts: { fetch?: FetchLike; onRow?: (row: CheckRow, done: number, total: number) => void; cancelled?: () => boolean } = {}): Promise<CheckRow[]> {
  const rows: CheckRow[] = [];
  const push = (row: CheckRow) => { rows.push(row); opts.onRow?.(row, rows.length, sites.length); };
  if (scope === "active") {
    await quickCheck(sites, {
      fetch: opts.fetch, cancelled: opts.cancelled,
      onProgress: (_d, _t, r) => {
        const { before, after } = recordEvent(r.site.id, quickCheckEvent(r));
        push({
          siteId: r.site.id, url: r.site.url, name: r.site.name, at: r.at, detail: r.probe.detail,
          result: r.skip ? "down" : r.probe.failure ? "no-answer" : "answers", state: after.state, failures: after.failures, change: transition(before, after),
        });
      },
    });
    return rows;
  }
  let next = 0;
  const worker = async () => {
    while (next < sites.length && !opts.cancelled?.()) {
      const site = sites[next++];
      const r = await recheckSite(site, { fetch: opts.fetch });
      push({
        siteId: site.id, url: site.url, name: site.name, at: r.at, detail: r.detail,
        result: r.restored ? "back" : r.back ? (r.health.state === "dead" ? "answers-manual" : "answers") : "still-dead",
        state: r.health.state, failures: r.health.failures,
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(SETTINGS.concurrency, sites.length || 1) }, worker));
  return rows;
}
