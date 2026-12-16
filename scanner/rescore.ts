// Re-run classification and checks on stored scans, without scanning again.
// Everything the checks need (cookies, requests, banner results) is stored with each scan.
import { describeRedirect, finishScoring, redirectFindings, runChecks } from "./checks";
import { RULE_SET_VERSION, jurisdiction } from "./config";
import { classifyCookie } from "./kb";
import { allScanFiles, readScanFile, writeScanFile } from "./store";
import type { Finding, ScenarioId, ScenarioResult, SiteScan } from "./types";

const STATUS_CHECKS = new Set(["SITE_NOT_LIVE", "SCAN_BLOCKED", "SCAN_ERROR"]);

export function rescoreScan(scan: SiteScan): SiteScan {
  const j = jurisdiction(scan.jurisdiction);
  for (const s of scan.scenarios) for (const c of s.cookies) {
    const k = classifyCookie(c.name, c.domain);
    c.kbCategory = k.category; c.kbPlatform = k.platform; c.kbMatch = k.match; c.kbHint = k.hint;
  }
  const s0 = scan.scenarios.find((s) => s.scenario === "S0");
  // Scans from before r4 only have the finding. They never scanned the host's own pages, so the
  // findings came from the redirect target.
  if (!scan.redirect) {
    const to = scan.findings.find((f) => f.checkId === "REDIRECTS_OFF_SITE")?.evidence.finalUrl;
    const end = scan.live.redirects?.at(-1)?.url;
    const host = (u: string) => { try { return new URL(u).host; } catch { return ""; } };
    if (typeof to === "string" && to) scan.redirect = describeRedirect(scan.siteUrl, to);
    // A redirect to a site that blocked the scanner: no finding was written, but the chain shows it.
    else if (scan.live.live && end && host(end) && host(end) !== host(scan.siteUrl)) scan.redirect = describeRedirect(scan.siteUrl, end);
  } else if (scan.redirect.sameDomain === undefined) {
    scan.redirect = describeRedirect(scan.siteUrl, scan.redirect.to, scan.redirect.ownStart);
  }
  const offSite = !!scan.redirect && !scan.redirect.ownStart;
  const checksRan = scan.live.live && !!s0 && !s0.blocked && !scan.error && !offSite;
  const kept: Finding[] = scan.findings.filter((f) => STATUS_CHECKS.has(f.checkId) || f.source === "model" || (!checksRan && !offSite));
  if (offSite) {
    scan.findings = [...redirectFindings(scan.redirect!), ...kept.filter((f) => f.checkId !== "SCAN_BLOCKED")];
  } else if (checksRan) {
    const S = Object.fromEntries(scan.scenarios.map((s) => [s.scenario, s])) as Partial<Record<ScenarioId, ScenarioResult>>;
    scan.findings = [...runChecks({ jurisdiction: j, scenarios: S, overrideRuleId: scan.overrideCheck?.ruleId, redirect: scan.redirect, design: scan.design }), ...kept];
  } else {
    scan.findings = kept;
  }
  finishScoring(scan, j);
  scan.ruleSetVersion = RULE_SET_VERSION;
  scan.rescoredAt = new Date().toISOString();
  return scan;
}

export interface RescoreSummary { files: number; latest: number; changed: { siteUrl: string; jurisdiction: string; from: string; to: string; toConfirmed: string }[] }

export function rescoreAll(): RescoreSummary {
  const files = allScanFiles();
  const sum: RescoreSummary = { files: files.length, latest: 0, changed: [] };
  for (const f of files) {
    const scan = readScanFile(f);
    if (!scan) continue;
    const before = scan.status;
    rescoreScan(scan);
    writeScanFile(f, scan);
    if (/[\\/]latest[\\/]/.test(f)) {
      sum.latest++;
      if (before !== scan.status || scan.statusConfirmed !== scan.status) {
        sum.changed.push({ siteUrl: scan.siteUrl, jurisdiction: scan.jurisdiction, from: before, to: scan.status, toConfirmed: scan.statusConfirmed ?? "" });
      }
    }
  }
  return sum;
}
