import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Page, Response } from "playwright";
import { classifyNavError, inspectPage, type PageVerdict } from "./blocked";
import { goto, newScanContext, settle } from "./browser";
import { describeRedirect, finishScoring, redirectFindings, runChecks } from "./checks";
import { detectBanner, findAccept, findRejectFirstLayer, legalLinks, linkTargets, rejectViaPreferenceCenter, withdrawControls } from "./cmp";
import { probeDesign } from "./darkpatterns";
import { validateLinks } from "./links";
import { RULE_SET_VERSION, SETTINGS, jurisdiction } from "./config";
import { cachedPages, inScope, linksOnPage, savePages, selectPages, sitemapUrls } from "./crawl";
import { Recorder, storageKeys } from "./capture";
import { OneTrustRecorder, installGeoOverride, observeOneTrust, parseOptanonConsent } from "./onetrust";
import type { CmpState, EgressInfo, GeoMethod, Jurisdiction, PassDef, ScenarioId, ScenarioResult, Site, SiteScan } from "./types";

export interface ScanOptions {
  runId: string;
  egress?: EgressInfo;
  maxPages?: number;
  onStep?: (step: string) => void;
  /** Skip the cached crawl list and rediscover pages. */
  freshCrawl?: boolean;
}

/** runScenario: start S0 here instead of the site URL (the host's own page, after the start URL redirected away). */
interface RunOptions extends ScanOptions { startUrl?: string }

const evidenceRoot = () => path.join(SETTINGS.dataDir, "evidence");

async function shot(page: Page, runId: string, site: Site, name: string): Promise<string | null> {
  const key = path.posix.join(runId, site.id, `${name}.jpg`);
  const file = path.join(evidenceRoot(), key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    await page.screenshot({ path: file, type: "jpeg", quality: 60, timeout: 10_000 });
    return key;
  } catch { return null; }
}

function matchOtGroup(name: string, groups: Record<string, string>): string | undefined {
  if (groups[name]) return groups[name];
  // OneTrust lists some cookies by pattern, e.g. "_ga_xxxxxxxxxx" or "_hjSession_*".
  for (const [n, g] of Object.entries(groups)) {
    const base = n.replace(/(x{3,}|\*|<.*?>|\{.*?\}|#+)$/i, "");
    if (base !== n && base.length >= 3 && name.startsWith(base)) return g;
  }
  return undefined;
}

interface ScenarioRun {
  result: ScenarioResult; verdict: PageVerdict; discovered?: string[]; redirectedTo?: string;
  /** S0: the start page left the site, and the host has no page of its own. */
  offSite?: boolean;
  /** S0: the start page left the site, but this page of the host's own was found and scanned instead. */
  ownStart?: string;
}

/**
 * The start page redirected to another host. Look for a page the host serves itself: the
 * sitemap (and any cached pages), up to three tries. A page counts when it loads, stays on the
 * host and isn't blocked or dead.
 */
async function ownPageAfterRedirect(ctx: BrowserContext, page: Page, site: Site, known: string[]): Promise<string | undefined> {
  const tried = new Set([site.url]);
  const candidates = [...known, ...await sitemapUrls(ctx, site, 50).catch(() => [] as string[])]
    .map((u) => inScope(site, u)).filter((u): u is string => !!u && !tried.has(u));
  for (const url of [...new Set(candidates)].slice(0, 3)) {
    const { res, err } = await goto(page, url);
    if (err) continue;
    const here = page.url();
    if (new URL(here).host !== site.host || !inScope(site, here)) continue;
    const v = await inspectPage(page, res);
    if (v.live && !v.blocked) return here;
  }
  return undefined;
}

async function runScenario(site: Site, j: Jurisdiction, pass: PassDef, sid: ScenarioId, pages: string[] | null, opts: RunOptions): Promise<ScenarioRun> {
  const started = Date.now();
  const ctx: BrowserContext = await newScanContext(site, j, { gpc: sid === "S3" });
  const rec = new Recorder(site, parseOptanonConsent);
  const otRec = new OneTrustRecorder();
  rec.attach(ctx);
  otRec.attach(ctx);
  const result: ScenarioResult = {
    scenario: sid, geoMethod: pass.geoMethod, pages: [], pageErrors: [], cookies: [], requests: [], storageKeys: [],
    cmp: { vendor: "none", bannerShown: false, rejectFound: false, acceptFound: false },
    links: { dnss: [], privacy: [] }, screenshots: [], startedAt: new Date(started).toISOString(), durationMs: 0,
  };
  let verdict: PageVerdict = { live: true };
  let discovered: string[] | undefined;
  let redirectedTo: string | undefined;
  let ownStart: string | undefined;
  let toCheck: Awaited<ReturnType<typeof linkTargets>> = [];
  try {
    const page = await ctx.newPage();
    const home = pages?.[0] ?? opts.startUrl ?? site.url;
    rec.currentPage = home;
    opts.onStep?.(`${sid}: loading start page`);
    const { res, err, redirects } = await goto(page, home);
    verdict = err ? classifyNavError(err) : await inspectPage(page, res);
    if (sid === "S0" && redirects) {
      result.redirects = redirects;
      // Say where a dead start page actually failed: "HTTP 404 on start page (after redirect to …)".
      const end = redirects[redirects.length - 1].url;
      if (!verdict.live && end !== home) verdict.notLiveReason = `${verdict.notLiveReason} (after redirect to ${end})`;
    }
    result.pages.push(home);
    const landedOff = (() => { try { return new URL(page.url()).host !== site.host; } catch { return false; } })();
    if (sid === "S0" && verdict.live && verdict.blocked && landedOff) {
      // Redirected to another site that turns the scanner away: that's the target's problem, not this site's.
      return { result, verdict: { ...verdict, blocked: undefined }, redirectedTo: page.url(), offSite: true };
    }
    if (!verdict.live || verdict.blocked) {
      if (verdict.blocked) result.blocked = verdict.blocked;
      const k = verdict.live ? await shot(page, opts.runId, site, `${pass.id}-${sid}-blocked`) : null;
      if (k) result.screenshots.push(k);
      return { result, verdict };
    }
    const finalHost = (() => { try { return new URL(page.url()).host; } catch { return site.host; } })();
    if (finalHost !== site.host) redirectedTo = page.url();
    if (sid === "S0" && redirectedTo) {
      // Only pages on this host are assessed for it. Without any, it's a redirect and nothing more.
      // Either way this context saw the target site, so nothing more is recorded in it.
      const k = await shot(page, opts.runId, site, `${pass.id}-${sid}-redirect`);
      if (k) result.screenshots.push(k);
      opts.onStep?.("S0: start page redirects away; looking for pages of its own");
      ownStart = await ownPageAfterRedirect(ctx, page, site, pages?.slice(1) ?? []);
      return { result, verdict, redirectedTo, offSite: !ownStart, ownStart };
    }

    const banner = await detectBanner(page);
    await settle(page, SETTINGS.settleMs);
    const cmp: CmpState = { vendor: banner.vendor, bannerShown: banner.shown, rejectFound: false, acceptFound: false };
    result.cmp = cmp;
    const k0 = await shot(page, opts.runId, site, `${pass.id}-${sid}-start`);
    if (k0) result.screenshots.push(k0);
    if (sid === "S0") {
      result.links = await legalLinks(page);
      if (SETTINGS.linkChecks) toCheck = await linkTargets(page, cmp.vendor, banner.bannerSel);
    }

    if (sid === "S0" && !pages) {
      opts.onStep?.("S0: finding pages to visit");
      const max = opts.maxPages ?? site.maxPages ?? SETTINGS.maxPages;
      const candidates = [...await linksOnPage(page), ...await sitemapUrls(ctx, site)];
      discovered = selectPages(site, candidates, max + (opts.startUrl ? 1 : 0));
      // The start URL redirects away, so the host's own page leads instead.
      if (opts.startUrl) discovered = [opts.startUrl, ...discovered.filter((u) => u !== site.url && u !== opts.startUrl)].slice(0, max);
    }

    // --- The choice
    const optIn = j.regime === "opt-in";
    if (sid === "S1" || sid === "S2") {
      await rec.collectCookies(ctx);
      await rec.snapshotPhaseCookies(ctx);
      if (sid === "S1") {
        const hit = await findRejectFirstLayer(page, cmp.vendor, banner.bannerSel, site.rejectSelector);
        if (hit && (banner.shown || site.rejectSelector)) {
          rec.markPhase();
          await hit.loc.click({ timeout: 5000 }).then(() => { cmp.clicked = "reject"; }).catch((e) => { cmp.clickResult = `click failed: ${String(e.message).split("\n")[0]}`; });
          cmp.rejectFound = true;
          cmp.rejectMethod = `first-layer: ${hit.method}`;
        } else if (banner.shown || !optIn) {
          rec.markPhase();
          const m = await rejectViaPreferenceCenter(page, cmp.vendor, banner.bannerSel, { allowDnssLink: !optIn }).catch(() => null);
          if (m) {
            cmp.rejectFound = true;
            cmp.clicked = "reject";
            cmp.rejectMethod = `${m.startsWith("dnss-link") ? "dnss-link" : "preference-center"}: ${m}`;
          } else {
            cmp.clickResult = "no reject or opt-out control found";
          }
        }
      } else {
        const hit = await findAccept(page, cmp.vendor, banner.bannerSel, site.acceptSelector);
        if (hit && (banner.shown || site.acceptSelector)) {
          rec.markPhase();
          await hit.loc.click({ timeout: 5000 }).then(() => { cmp.clicked = "accept"; }).catch((e) => { cmp.clickResult = `click failed: ${String(e.message).split("\n")[0]}`; });
          cmp.acceptFound = true;
          cmp.acceptMethod = hit.method;
        } else if (banner.shown) {
          cmp.clickResult = "no accept control found";
        }
      }
      if (cmp.clicked) {
        await page.waitForTimeout(1500);
        await settle(page, SETTINGS.settleMs);
        const k1 = await shot(page, opts.runId, site, `${pass.id}-${sid}-after-${cmp.clicked}`);
        if (k1) result.screenshots.push(k1);
        await rec.collectCookies(ctx);
        if (sid === "S2" && cmp.clicked === "accept") result.links.withdraw = await withdrawControls(page);
        if (sid === "S1") {
          opts.onStep?.("S1: reloading to check the choice is remembered");
          await page.reload({ waitUntil: "domcontentloaded" }).catch(() => undefined);
          const again = await detectBanner(page, 2500);
          cmp.bannerReappearedAfterReload = again.shown && again.vendor === cmp.vendor;
          await settle(page, SETTINGS.settleMs);
        }
      }
    }
    await rec.collectCookies(ctx);
    result.storageKeys.push({ page: home, ...(await storageKeys(page)) });

    // --- The rest of the crawl
    const rest = (pages ?? discovered ?? []).slice(1);
    for (const url of rest) {
      opts.onStep?.(`${sid}: page ${result.pages.length + 1}/${rest.length + 1}`);
      rec.currentPage = url;
      const r = await goto(page, url);
      if (r.err) { result.pageErrors.push({ url, error: String((r.err as any)?.message || r.err).split("\n")[0] }); continue; }
      result.pages.push(url);
      await settle(page, Math.min(SETTINGS.settleMs, 2500));
      await rec.collectCookies(ctx);
      result.storageKeys.push({ page: url, ...(await storageKeys(page)) });
    }

    // --- OneTrust state at the end of the scenario
    if (cmp.vendor === "onetrust" || otRec.configUrls.length) {
      cmp.vendor = "onetrust";
      const obs = await observeOneTrust(page, otRec, false);
      if (rec.optanonGroups) obs.consentGroups = rec.optanonGroups;
      cmp.onetrust = obs;
    }
    result.cookies = rec.cookieList();
    if (cmp.onetrust?.cookieGroups) {
      for (const c of result.cookies) c.otCategory = matchOtGroup(c.name, cmp.onetrust.cookieGroups);
    }
    result.requests = rec.requests;
    // Last, so these fetches can't change the cookies and requests recorded above.
    if (toCheck.length) {
      opts.onStep?.(`${sid}: checking ${toCheck.length} privacy and banner link(s)`);
      result.linkChecks = await validateLinks(ctx, toCheck);
    }
  } catch (e: any) {
    result.pageErrors.push({ url: rec.currentPage, error: String(e?.message || e).split("\n")[0] });
  } finally {
    result.durationMs = Date.now() - started;
    await ctx.close().catch(() => undefined);
  }
  return { result, verdict, discovered, redirectedTo };
}

/** Load the start page with the OneTrust geolocation answer forced to this jurisdiction; return the rule served. */
async function overrideRule(site: Site, j: Jurisdiction): Promise<string | undefined> {
  const ctx = await newScanContext(site, j);
  try {
    await installGeoOverride(ctx, j);
    const otRec = new OneTrustRecorder();
    otRec.attach(ctx);
    const page = await ctx.newPage();
    await goto(page, site.url);
    const until = Date.now() + Math.max(SETTINGS.settleMs, 4000);
    while (!otRec.ruleId && Date.now() < until) await page.waitForTimeout(300);
    return otRec.ruleId;
  } catch { return undefined; } finally { await ctx.close().catch(() => undefined); }
}

export async function scanSite(site: Site, pass: PassDef, opts: ScanOptions): Promise<SiteScan> {
  const j = jurisdiction(pass.jurisdiction);
  const startedAt = new Date().toISOString();
  const maxPages = opts.maxPages ?? site.maxPages ?? SETTINGS.maxPages;
  const scan: SiteScan = {
    runId: opts.runId, siteId: site.id, siteUrl: site.url, jurisdiction: j.id, passId: pass.id, geoMethod: pass.geoMethod as GeoMethod,
    egress: opts.egress, live: { live: true }, scenarios: [], findings: [], status: "unknown", cmpVendor: "none",
    startedAt, finishedAt: startedAt, ruleSetVersion: RULE_SET_VERSION,
  };
  try {
    const cached = opts.freshCrawl ? null : cachedPages(site, maxPages);
    let s0 = await runScenario(site, j, pass, "S0", cached, { ...opts, maxPages });
    if (s0.ownStart) {
      // Start again from the host's own page, in a fresh browser, so nothing from the redirect target is counted.
      const first = s0;
      s0 = { ...(await runScenario(site, j, pass, "S0", null, { ...opts, maxPages, startUrl: first.ownStart })), redirectedTo: first.redirectedTo, ownStart: first.ownStart };
      s0.result.redirects = first.result.redirects;
      s0.result.screenshots.unshift(...first.result.screenshots);
    }
    scan.live = { live: s0.verdict.live, reason: s0.verdict.notLiveReason, finalUrl: s0.verdict.finalUrl ?? s0.result.redirects?.at(-1)?.url, status: s0.verdict.status, redirects: s0.result.redirects };
    scan.scenarios.push(s0.result);
    scan.cmpVendor = s0.result.cmp.vendor;
    if (s0.redirectedTo) scan.redirect = describeRedirect(site.url, s0.redirectedTo, s0.ownStart);
    if (s0.offSite) {
      // Nothing of its own to assess: what the target site does isn't counted here.
      scan.findings = redirectFindings(scan.redirect!);
    } else if (s0.verdict.live && !s0.verdict.blocked) {
      const pages = (s0.ownStart ? s0.discovered : cached) ?? s0.discovered ?? [site.url];
      // Not cached when the start URL redirects away: the next scan must load the start URL again to see it.
      if (!cached && !s0.ownStart && s0.discovered) savePages(site, maxPages, pages);
      for (const sid of j.scenarios.filter((x) => x !== "S0")) {
        const r = await runScenario(site, j, pass, sid, pages, { ...opts, maxPages });
        scan.scenarios.push(r.result);
        if (scan.cmpVendor === "none" && r.result.cmp.vendor !== "none") scan.cmpVendor = r.result.cmp.vendor;
      }
      let overrideRuleId: string | undefined;
      if (scan.scenarios.some((s) => s.cmp.vendor === "onetrust")) {
        opts.onStep?.("OneTrust geolocation override check");
        overrideRuleId = await overrideRule(site, j);
        scan.overrideCheck = { ruleId: overrideRuleId };
      }
      if (SETTINGS.darkPatterns && j.regime !== "reference" && s0.result.cmp.bannerShown) {
        scan.design = await probeDesign(site, j, pages, (page, name) => shot(page, opts.runId, site, `${pass.id}-${name}`), opts.onStep)
          .catch((e) => ({ screenshots: [], errors: [String(e?.message || e).split("\n")[0]] }));
      }
      const S = Object.fromEntries(scan.scenarios.map((s) => [s.scenario, s]));
      scan.findings = runChecks({ jurisdiction: j, scenarios: S, overrideRuleId, redirect: scan.redirect, design: scan.design });
    }
  } catch (e: any) {
    scan.error = String(e?.message || e).split("\n")[0];
  }
  // Status-type findings so they show up in the issue view too.
  if (!scan.live.live) {
    scan.findings.push({ checkId: "SITE_NOT_LIVE", severity: "info", subject: scan.live.reason || "-", message: `Not live: ${scan.live.reason}`, evidence: { status: scan.live.status }, source: "rule" });
  }
  const blocked = scan.scenarios.find((s) => s.blocked)?.blocked;
  if (blocked) {
    scan.findings.push({ checkId: "SCAN_BLOCKED", severity: "info", subject: blocked.kind, message: `Scan blocked: ${blocked.detail}`, evidence: { ...blocked }, source: "rule" });
  }
  if (scan.error) {
    scan.findings.push({ checkId: "SCAN_ERROR", severity: "info", subject: "-", message: scan.error, evidence: {}, source: "rule" });
  }
  finishScoring(scan, j);
  scan.finishedAt = new Date().toISOString();
  return scan;
}
