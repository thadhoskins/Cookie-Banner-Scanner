// The API (Express). Used by the local server (server.ts, bound to 127.0.0.1, no sign-in) and,
// in the cloud hub, by the API Lambda (scanner/cloud/lambda-api.ts) behind sign-in.
// SCANNER_MODE=cloud switches scanning to the distributed scanners (docs/SCANNERS.md).
import express from "express";
import path from "node:path";
import { CHECKS, COOKIE_CHECKS, countsWhenConfirmedOnly, withConfidence } from "./scanner/checks";
import { cookieFamily } from "./scanner/cookiefamily";
import { buildCookieInventory } from "./scanner/cookies";
import { JURISDICTIONS, PASSES, RULE_SET_VERSION, SETTINGS, jurisdiction } from "./scanner/config";
import { checkEgress, publicIp, verifyEgress } from "./scanner/egress";
import { KB_STATS } from "./scanner/kb";
import { deadSiteIds, getHealth, healthRules, isOffline, loadHealth, setManual } from "./scanner/health";
import { startPass, type PassHandle } from "./scanner/pass";
import { checkReachability, selectSites, selectionCounts, type CheckFilter, type CheckSelection, type ReachCheck } from "./scanner/reachcheck";
import { closeBrowser } from "./scanner/browser";
import { importSites } from "./scanner/importer";
import { issueRows, issueSummary, paginate, queryCookies, querySiteList, querySites, queryUnreachable, wantsPage, type Query } from "./scanner/lists";
import { REACH_GROUPS, REACH_TAGS, buildUnreachable, describeChain, loadListProblems } from "./scanner/reachability";
import { TEMPLATE_CSV, loadSites, sitesToCsv } from "./scanner/sites";
import { evidencePath, listRuns, loadLatest, loadRun, loadScan, siteHistory } from "./scanner/store";
import { buildDiagnostics } from "./scanner/diagnostics";
import { APP_VERSION, buildId } from "./scanner/version";
import { errorInfo, logger, readLogs, type Level } from "./scanner/log";
import type { EgressInfo, SiteScan } from "./scanner/types";
import type { Auth } from "./scanner/cloud/auth";
import { cancelCheck, checkCounts, cloudMode, homePass, hubDeps, loadCheck, scannerList, startCheck, startScans, type CheckJob, type CheckRow } from "./scanner/cloud/hub";
import { cancelRun, resumeRun } from "./scanner/cloud/dispatcher";
import { oneTrustRoutes } from "./onetrust/routes";
import { oneTrustContext, siteOneTrust } from "./onetrust/coverage";
import { liveness } from "./scanner/liveness";
import { readImportHistory } from "./scanner/sites";

export const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "5mb" }));
// Server errors (5xx) and slow API calls are logged with the route, the status and the time taken.
app.use((req, res, next) => {
  const t0 = Date.now();
  res.on("finish", () => {
    const ms = Date.now() - t0;
    if (res.statusCode >= 500) logger.error("api.error", `${req.method} ${req.path} → ${res.statusCode}`, { ms, data: { status: res.statusCode, error: (res.locals as any).error } });
    else if (ms > 10_000 && req.path.startsWith("/api/")) logger.warn("api.slow", `${req.method} ${req.path} took ${Math.round(ms / 1000)} s`, { ms, data: { status: res.statusCode } });
  });
  next();
});
app.use(express.text({ type: ["text/csv", "text/plain"], limit: "5mb" }));

// Cloud mode: sign-in routes, then every API call and screenshot needs a session (auth.ts).
// Local mode has no sign-in: the server only listens on 127.0.0.1.
let auth: Auth | null = null;
export function setAuth(a: Auth | null) { auth = a; }
app.use((req, res, next) => (auth ? auth.routes(req, res, next) : next()));
app.use(["/api", "/evidence"], (req, res, next) => {
  if (auth) return auth.require(req, res, next);
  if (cloudMode() && process.env.ALLOW_NO_AUTH !== "1") return res.status(503).json({ error: "Sign-in is not configured" });
  next();
});
// The OneTrust module (onetrust/routes.ts): its own roles, reads from its snapshot.
app.use("/api/onetrust", oneTrustRoutes());
const userOf = (req: express.Request) => (req as any).user as { name: string; email?: string; roles: string[] } | undefined;

let active: PassHandle | null = null;

app.get("/api/meta", async (req, res) => {
  const cloud = cloudMode() ? { scanners: await scannerList(), homePass: homePass() } : undefined;
  res.json({
    version: { app: APP_VERSION, build: buildId() ?? null },
    jurisdictions: JURISDICTIONS, passes: PASSES, checks: CHECKS, cookieChecks: [...COOKIE_CHECKS], ruleSetVersion: RULE_SET_VERSION, kb: KB_STATS,
    settings: { maxPages: SETTINGS.maxPages, concurrency: SETTINGS.concurrency, browserChannel: SETTINGS.browserChannel, reachabilityCheck: SETTINGS.reachabilityCheck, dead: healthRules() },
    activeRun: cloud ? listRuns().find((r) => r.state === "running")?.id ?? null : active && active.run.state === "running" ? active.run.id : null,
    deadSites: deadSiteIds().size,
    siteCount: loadSites().length,
    // Per jurisdiction: active sites with no scan there yet (for "Scan new sites").
    unscanned: Object.fromEntries(JURISDICTIONS.map((j) => [j.id, unscannedSites(j.id).length])),
    // Local mode: scans run from this machine, so the dashboard shows its location and a "Scan now" button.
    localMode: !cloud,
    // Cloud mode: the scanners (location, region, last status) and who is signed in.
    cloud, user: userOf(req),
    // Default for the dashboard's "Count" switch: all findings, or confirmed findings only.
    statusMode: process.env.STATUS_MODE === "confirmed" ? "confirmed" : "all",
  });
});

// Long lists answer one page at a time when the request names one (?page=&size=), with
// filters and sort applied here (scanner/lists.ts). Without ?page/?size they answer in full,
// as before, for exports and scripts.
const Q = (req: express.Request) => req.query as Query;

app.get("/api/sites", (req, res) => {
  const sites = loadSites();
  if (!wantsPage(Q(req))) return res.json(sites);
  const health = loadHealth();
  const { filtered, facets } = querySiteList(sites, Q(req), health, SETTINGS.offlineAfterFailures);
  const page = paginate(filtered, Q(req));
  res.json({ ...page, rows: page.rows.map((s) => ({ ...s, health: health[s.id] && slimHealth(health[s.id]), offline: isOffline(health[s.id]) })), facets, all: sites.length });
});

/** Sites with no scan in this jurisdiction yet: added since the last pass there. Dead and not-owned sites are left out. */
function unscannedSites(jurisdictionId: string) {
  const done = new Set(loadLatest().filter((s) => s.jurisdiction === jurisdictionId).map((s) => s.siteId));
  const dead = deadSiteIds();
  return loadSites().filter((s) => s.trimbleOwned && !dead.has(s.id) && !done.has(s.id));
}

// mode=merge (default): add new sites and update listed ones. mode=replace: the file becomes the list.
app.post("/api/import", (req, res) => {
  const csv = typeof req.body === "string" ? req.body : req.body?.csv;
  if (!csv || typeof csv !== "string") return res.status(400).json({ error: "Send the CSV as text/csv or {csv}" });
  const mode = (req.query.mode ?? req.body?.mode) === "replace" ? "replace" : "merge";
  const dryRun = req.query.dryRun === "1" || req.body?.dryRun === true;
  const u = (req as any).user as { name: string } | undefined;
  const r = importSites(csv, { mode, dryRun, by: u?.name ?? "local" });
  if (!r.report.imported && !r.plan.removed.length) return res.status(400).json({ error: "No sites found in the file. It needs a url or Domain column.", report: r.report });
  res.json(r);
});

app.get("/api/sites.csv", (_req, res) => {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="sites-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(sitesToCsv(loadSites()));
});

app.get("/api/import/template.csv", (_req, res) => {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="site-list-template.csv"');
  res.send(TEMPLATE_CSV);
});

function summary(scan: SiteScan, siteByHost?: Map<string, string>) {
  const to = scan.redirect?.to;
  const toHost = to ? (() => { try { return new URL(to).host; } catch { return ""; } })() : "";
  const counts: Record<string, number> = {};
  const countsConfirmed: Record<string, number> = {};
  for (const f of scan.findings) {
    counts[f.severity] = (counts[f.severity] || 0) + 1;
    if (countsWhenConfirmedOnly(f)) countsConfirmed[f.severity] = (countsConfirmed[f.severity] || 0) + 1;
  }
  return { status: scan.status, statusConfirmed: scan.statusConfirmed ?? scan.status, counts, countsConfirmed, runId: scan.runId, passId: scan.passId, finishedAt: scan.finishedAt, cmpVendor: scan.cmpVendor,
    pages: scan.scenarios.find((s) => s.scenario === "S0")?.pages.length ?? 0, liveReason: scan.live.reason,
    blocked: scan.scenarios.find((s) => s.blocked)?.blocked?.detail,
    redirect: scan.redirect ? { to: scan.redirect.to, host: toHost, ownStart: scan.redirect.ownStart, sameDomain: scan.redirect.sameDomain, siteId: siteByHost?.get(toHost) } : undefined };
}

const slimHealth = ({ events, ...h }: ReturnType<typeof getHealth>) => h;

function resultRows() {
  const sites = loadSites();
  const latest = loadLatest();
  const bySite = new Map<string, Record<string, ReturnType<typeof summary>>>();
  // Whole-host sites only, so a redirect target links to the site that is that host.
  const siteByHost = new Map(sites.filter((s) => s.pathPrefix === "/").map((s) => [s.host, s.id]));
  for (const s of latest) {
    const m = bySite.get(s.siteId) || {};
    m[s.jurisdiction] = summary(s, siteByHost);
    bySite.set(s.siteId, m);
  }
  const known = new Set(sites.map((s) => s.id));
  const health = loadHealth();
  const ctx = oneTrustContext(sites, latest);
  return {
    sites: sites.map((site) => {
      const results = bySite.get(site.id) || {};
      const h = health[site.id];
      return { site, results, health: h && slimHealth(h), liveness: liveness(Object.values(results), h, SETTINGS.offlineAfterFailures), ot: siteOneTrust(site, ctx, h) };
    }),
    orphans: latest.filter((s) => !known.has(s.siteId)).map((s) => s.siteId),
  };
}

// ?site=<id>: that site's row only. ?page/size: one page of the Sites tab (filters in querySites).
app.get("/api/results", (req, res) => {
  const r = resultRows();
  const site = typeof req.query.site === "string" ? req.query.site : "";
  if (site) {
    const row = r.sites.find((x) => x.site.id === site);
    return row ? res.json(row) : res.status(404).json({ error: "No such site" });
  }
  if (!wantsPage(Q(req))) return res.json(r);
  const { filtered, facets } = querySites(r.sites, Q(req), JURISDICTIONS, SETTINGS.offlineAfterFailures);
  res.json({ ...paginate(filtered, Q(req)), facets });
});

// The Overview's "needs attention" counts, each a link to the view that lists them.
app.get("/api/attention", (_req, res) => {
  const rows = resultRows().sites;
  const live = rows.filter((r) => r.liveness === "live");
  const count = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).length;
  res.json({
    notInOneTrust: live.filter((r) => r.site.trimbleOwned && (!r.ot.link || r.ot.link.by === "domain") && r.ot.onboarding?.state !== "script-ready").length,
    needsPublish: count((r) => !!r.ot.script?.needsPublish),
    unknownCookies: count((r) => (r.ot.unknownCookies ?? 0) > 0),
    onboarding: count((r) => !!r.ot.onboarding && r.ot.onboarding.state !== "script-ready"),
    onboardingFailed: count((r) => r.ot.onboarding?.state === "failed"),
    scriptMismatch: count((r) => !!r.ot.scriptMismatch),
    newChecking: count((r) => r.ot.newState === "checking"),
    newReady: count((r) => r.ot.newState === "ready"),
    live: live.length,
    all: rows.length,
  });
});

// Imports of the site list, newest first: by hand (CSV) or from OneTrust's website list.
app.get("/api/imports", (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 500);
  res.json({ entries: readImportHistory(limit) });
});

// Cookie inventory across all sites. group=pattern (similar names together, default) or name.
// ?focus=<key>: the page holding that cookie (a link from a finding).
app.get("/api/cookies", (req, res) => {
  const inv = buildCookieInventory(loadSites(), loadLatest(), req.query.group === "name" ? "name" : "pattern");
  if (!wantsPage(Q(req))) return res.json(inv);
  const { filtered, facets } = queryCookies(inv.entries, Q(req));
  const focus = typeof req.query.focus === "string" ? req.query.focus : "";
  res.json({ ...paginate(filtered, Q(req), focus ? (e) => e.key === focus : undefined), facets, grouping: inv.grouping, sitesScanned: inv.sitesScanned });
});

app.get("/api/export/cookies.csv", (req, res) => {
  const inv = buildCookieInventory(loadSites(), loadLatest(), req.query.group === "name" ? "name" : "pattern");
  const cell = (v: unknown) => { const t = String(v ?? ""); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const days = (e: (typeof inv.entries)[number]) => [e.expiresDays.session ? "session" : "", e.expiresDays.min === null ? "" : e.expiresDays.min === e.expiresDays.max ? `${e.expiresDays.min}d` : `${e.expiresDays.min}-${e.expiresDays.max}d`].filter(Boolean).join(", ");
  const head = ["cookie", "names", "platform", "owner", "category", "description", "retention_kb", "lifetime_seen", "domains", "party", "sites", "set_before_choice", "set_after_reject",
    "onetrust_groups", "onetrust_description", "findings", "privacy_page", "site_list"];
  const lines = inv.entries.map((e) => [e.key, e.names.map((n) => n.name).join("; "), e.platform, e.kb?.owner, e.category, e.kb?.description, e.kb?.retention, days(e), e.domains.join("; "),
    e.party.join("/"), e.sites.length, e.beforeChoice, e.afterReject, e.oneTrustGroups.join("; "), e.oneTrustDescriptions[0],
    Object.entries(e.findingCounts).map(([k, n]) => `${CHECKS[k]?.title ?? k}: ${n}`).join("; "), e.kb?.privacyUrl, e.sites.map((s) => s.siteUrl).join("; ")].map(cell).join(","));
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="cookies-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send([head.join(","), ...lines].join("\n") + "\n");
});

// Sites that look dead, offline, blocked or otherwise unreachable, plus list rows with no usable URL.
const unreachable = () => buildUnreachable(loadSites(), loadLatest(), loadListProblems(), loadHealth());
app.get("/api/unreachable", (req, res) => {
  const u = unreachable();
  if (!wantsPage(Q(req))) return res.json({ ...u, tags: REACH_TAGS, groups: REACH_GROUPS });
  const { filtered, facets } = queryUnreachable(u.rows, Q(req));
  res.json({ ...paginate(filtered, Q(req)), facets, notScanned: u.notScanned, listSize: u.listSize, tags: REACH_TAGS, groups: REACH_GROUPS });
});

app.get("/api/export/unreachable.csv", (_req, res) => {
  const cell = (v: unknown) => { const t = String(v ?? ""); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const head = ["url", "name", "organization", "owners", "groups", "tags", "reason", "redirect_chain", "locations", "last_checked", "source", "status", "failures_in_a_row", "failed_recent", "recorded_recent", "dead_since"];
  const lines = unreachable().rows.map((r) => [r.url, r.name, r.organization, r.owners.join("; "), r.groups.map((g) => REACH_GROUPS[g].label).join("; "),
    r.tags.map((t) => REACH_TAGS[t].label).join("; "), r.reason,
    [...new Set(r.locations.filter((l) => !l.reachable && l.redirects?.length).map((l) => describeChain(l.redirects!)))].join(" | "), r.locations.map((l) => `${l.jurisdiction}: ${l.reachable ? "reachable" : l.tags.map((t) => REACH_TAGS[t].label).join(" + ")}`).join("; "),
    r.lastChecked ?? "", r.source, r.source === "scan" ? r.health?.state ?? "active" : "", r.health?.failures ?? "", r.health?.failedTotal ?? "", r.health?.recorded ?? "", r.health?.deadSince ?? ""].map(cell).join(","));
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="unreachable-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send([head.join(","), ...lines].join("\n") + "\n");
});

function flatFindings() {
  const sites = new Map(loadSites().map((s) => [s.id, s]));
  return loadLatest().flatMap((scan) => scan.findings.map((f) => ({
    siteId: scan.siteId, siteUrl: scan.siteUrl, businessUnit: sites.get(scan.siteId)?.businessUnit ?? "",
    environment: sites.get(scan.siteId)?.environment ?? "", jurisdiction: scan.jurisdiction,
    regime: JURISDICTIONS.find((j) => j.id === scan.jurisdiction)?.regime ?? "", runId: scan.runId, finishedAt: scan.finishedAt,
    checkId: f.checkId, severity: f.severity, subject: f.subject, scenario: f.scenario ?? "", message: f.message, source: f.source,
    confidence: withConfidence(f).confidence!, counted: countsWhenConfirmedOnly(f),
    // Cookie findings: the name pattern and platform, for grouping similar cookies and linking to the Cookies page.
    ...(COOKIE_CHECKS.has(f.checkId) && f.subject !== "-" ? { cookie: cookieFamily(f.subject, typeof f.evidence?.kbPlatform === "string" ? f.evidence.kbPlatform : undefined) } : {}),
  })));
}

app.get("/api/findings", (_req, res) => res.json(flatFindings()));

// Issues tab: one line per check (filters in issueSummary), then one page of a check's subjects.
const scoredIds = () => JURISDICTIONS.filter((j) => j.regime !== "reference").map((j) => j.id);
app.get("/api/issues", (req, res) => res.json(issueSummary(flatFindings(), Q(req), scoredIds())));
app.get("/api/issues/:checkId", (req, res) => res.json(paginate(issueRows(flatFindings(), req.params.checkId, Q(req), scoredIds()), Q(req), undefined, 25)));

app.get("/api/export/findings.csv", (_req, res) => {
  const rows = flatFindings();
  const cols = ["siteUrl", "businessUnit", "environment", "jurisdiction", "checkId", "severity", "confidence", "subject", "cookie_pattern", "platform", "scenario", "message", "runId", "finishedAt"] as const;
  const esc = (v: unknown) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const val = (r: (typeof rows)[number], c: (typeof cols)[number]) => (c === "cookie_pattern" ? r.cookie?.pattern : c === "platform" ? r.cookie?.platform : r[c]);
  const body = [cols.join(","), ...rows.map((r) => cols.map((c) => esc(val(r, c))).join(","))].join("\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="findings-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(body);
});

app.get("/api/scans/:runId/:siteId", (req, res) => {
  const s = loadScan(req.params.runId, req.params.siteId);
  if (!s) return res.status(404).json({ error: "Not found" });
  // Name pattern for each cookie seen, so the page can link to the Cookies list.
  const cookiePatterns: Record<string, string> = {};
  for (const sc of s.scenarios) for (const c of sc.cookies) cookiePatterns[c.name] ??= cookieFamily(c.name, c.kbPlatform).pattern;
  for (const f of s.findings) if (COOKIE_CHECKS.has(f.checkId) && f.subject !== "-") cookiePatterns[f.subject] ??= cookieFamily(f.subject).pattern;
  res.json({ ...s, cookiePatterns });
});

app.get("/api/sites/:id/history", (req, res) => {
  const h = siteHistory(req.params.id);
  res.json(wantsPage(Q(req)) ? paginate(h, Q(req), undefined, 25) : h);
});

// ---------------------------------------------------------------- site health (dead sites)

app.get("/api/health", (_req, res) => res.json({ rules: healthRules(), sites: loadHealth() }));
app.get("/api/sites/:id/health", (req, res) => res.json(getHealth(req.params.id)));

// {action: "mark-dead" | "restore", note?}
app.post("/api/sites/:id/health", (req, res) => {
  const site = loadSites().find((s) => s.id === req.params.id);
  if (!site) return res.status(404).json({ error: "Site not found" });
  const action = req.body?.action;
  if (action !== "mark-dead" && action !== "restore") return res.status(400).json({ error: "action must be mark-dead or restore" });
  const note = typeof req.body?.note === "string" ? req.body.note.slice(0, 500) : undefined;
  res.json(setManual(site.id, action, note));
});

const passRunning = () => !!active && active.run.state === "running";
const idleBrowser = () => { if (!passRunning()) closeBrowser().catch(() => undefined); };

// ---------------------------------------------------------------- reachability check
// One check, on its own or before a scan: is the site live, redirected, blocked, or down?
// Takes a selection: site ids, a preset (all, online, offline, dead) and/or a pasted list.

const FILTERS: CheckFilter[] = ["all", "online", "offline", "dead", "new"];
function parseSelection(body: any): CheckSelection {
  const sel: CheckSelection = {};
  if (Array.isArray(body?.siteIds)) sel.siteIds = body.siteIds.filter((x: unknown) => typeof x === "string").slice(0, 5000);
  if (FILTERS.includes(body?.filter)) sel.filter = body.filter;
  // Old buttons: scope "active" (every site not dead) and "dead".
  else if (body?.scope === "dead") sel.filter = "dead";
  else if (body?.scope === "active") sel.filter = "all";
  const list = Array.isArray(body?.list) ? body.list : typeof body?.list === "string" ? body.list.split(/[\s,;]+/) : [];
  const clean = list.filter((x: unknown) => typeof x === "string" && x.trim()).map((x: string) => x.trim()).slice(0, 5000);
  if (clean.length) sel.list = clean;
  return sel;
}
const trimCheck = ({ browser: _b, ...r }: ReachCheck): CheckRow => r;

// One site, answered right away (locally; takes up to about a minute). In the cloud it starts a hub check.
const checkOne = async (req: express.Request, res: express.Response) => {
  const site = loadSites().find((s) => s.id === req.params.id);
  if (!site) return res.status(404).json({ error: "Site not found" });
  if (cloudMode()) {
    try {
      const job = await startCheck({ siteIds: [site.id] });
      return res.json({ queued: true, job, detail: "Check started. The result shows here in a minute; an offline site that answers is confirmed by a scan from the home scanner." });
    } catch (e: any) { return res.status(e.status || 500).json({ error: e.message, job: e.job }); }
  }
  try {
    const [c] = await checkReachability([site]);
    res.json({ check: c, health: getHealth(site.id) });
  } catch (e: any) { res.status(500).json({ error: String(e?.message || e) }); }
  finally { if (!check || check.state !== "running") idleBrowser(); }
};
app.post("/api/sites/:id/check", checkOne);
app.post("/api/sites/:id/recheck", checkOne); // the old name

// A check of many sites, in the background.
let check: CheckJob | null = null;
let checkCancelled = false;
const counts = () => cloudMode() ? checkCounts() : selectionCounts(loadSites(), loadHealth());
app.get("/api/reachability/check", (_req, res) => res.json({ job: cloudMode() ? loadCheck() : check, counts: counts() }));
app.post("/api/reachability/check", async (req, res, next) => {
  if (!cloudMode()) return next();
  try { res.json({ job: await startCheck(parseSelection(req.body)) }); }
  catch (e: any) { res.status(e.status || 500).json({ error: e.message, job: e.job }); }
});
app.post("/api/reachability/check", (req, res) => {
  if (check?.state === "running") return res.status(409).json({ error: "A check is already running", job: check });
  const { sites, label, unknown } = selectSites(parseSelection(req.body), loadSites(), loadHealth());
  if (!sites.length) return res.status(400).json({ error: unknown.length ? `Not in the site list and not an address: ${unknown.join(", ")}` : "No sites match. Import a site list first, or choose other sites." });
  const job: CheckJob = {
    id: new Date().toISOString(), label, state: "running", startedAt: new Date().toISOString(), total: sites.length,
    siteIds: sites.filter((s) => s.inList !== false).map((s) => s.id), adhoc: sites.filter((s) => s.inList === false).map((s) => s.url), rows: [], unknown,
  };
  check = job;
  checkCancelled = false;
  logger.info("reach.start", `Reachability check of ${label}: ${sites.length} site(s)`, { data: { label, total: sites.length, unknown } });
  checkReachability(sites, { cancelled: () => checkCancelled, onResult: (c) => job.rows.push(trimCheck(c)) })
    .then(() => { job.state = checkCancelled ? "cancelled" : "done"; })
    .catch((e) => { job.state = "failed"; job.error = String(e?.message || e); logger.error("reach.failed", `Reachability check failed: ${job.error}`, { err: errorInfo(e) }); })
    .finally(() => {
      job.finishedAt = new Date().toISOString();
      const by: Record<string, number> = {};
      for (const r of job.rows) by[r.verdict] = (by[r.verdict] ?? 0) + 1;
      logger.info("reach.done", `Reachability check ${job.state}: ${job.rows.length}/${job.total} (${Object.entries(by).map(([k, v]) => `${v} ${k}`).join(", ") || "none"})`, { data: { state: job.state, by } });
      idleBrowser();
    });
  res.json({ job });
});
app.post("/api/reachability/check/cancel", (_req, res) => { if (cloudMode()) cancelCheck(); else checkCancelled = true; res.json({ ok: true }); });

app.get("/api/runs", (req, res) => {
  const runs = listRuns().map(({ log, ...r }) => ({ ...r, logTail: log.slice(-3) }));
  res.json(wantsPage(Q(req)) ? paginate(runs, Q(req), undefined, 25) : runs);
});
// Everything about one run for troubleshooting, as a file to download or send on.
app.get("/api/runs/:id/diagnostics", (req, res) => {
  const r = active?.run.id === req.params.id ? active.run : loadRun(req.params.id);
  if (!r) return res.status(404).json({ error: "Not found" });
  res.setHeader("Content-Disposition", `attachment; filename="diagnostics-${r.id.replace(/[^\w.-]/g, "_")}.json"`);
  res.json(buildDiagnostics(r, { cloud: cloudMode() }));
});

// The structured log (local mode): newest last. ?run= &site= &pass= &level= &event= &q= &hours= &limit=
app.get("/api/logs", (req, res) => {
  if (cloudMode()) return res.json({ events: [], note: "In AWS the logs are in CloudWatch; docs/DEPLOYMENT.md §12.1 has queries." });
  const q = req.query as Record<string, string | undefined>;
  const level = ["debug", "info", "warn", "error"].includes(q.level ?? "") ? q.level as Level : undefined;
  const hours = Number(q.hours || 24 * 7);
  res.json({ events: readLogs({ runId: q.run, siteId: q.site, passId: q.pass, level, event: q.event, text: q.q, since: new Date(Date.now() - hours * 3600_000), limit: Math.min(5000, Number(q.limit || 500)) }) });
});

app.get("/api/runs/:id", (req, res) => {
  const r = active?.run.id === req.params.id ? active.run : loadRun(req.params.id);
  return r ? res.json(r) : res.status(404).json({ error: "Not found" });
});

function begin(opts: Parameters<typeof startPass>[0]) {
  if (active && active.run.state === "running") throw Object.assign(new Error(`Run ${active.run.id} is still running`), { status: 409 });
  const h = startPass({ ...opts, onLog: (l) => console.log(l) });
  active = h;
  h.done.then((r) => console.log(`Run ${r.id}: ${r.state}`));
  return h.run;
}

app.post("/api/runs", async (req, res, next) => {
  if (!cloudMode()) return next();
  try {
    const runs = await startScans(req.body || {});
    console.log(JSON.stringify({ msg: "scan started", by: userOf(req)?.email ?? userOf(req)?.name, runs: runs.map((r) => r.id) }));
    res.json({ ...runs[0], runs });
  } catch (e: any) { res.status(e.status || 400).json({ error: e.message }); }
});
app.post("/api/runs", (req, res) => {
  try {
    const { passId, siteIds, maxPages, freshCrawl, scope } = req.body || {};
    // "quickCheck" is the old name of the option.
    const reach = req.body?.reachabilityCheck ?? req.body?.quickCheck;
    let sites = loadSites();
    const chosen = Array.isArray(siteIds) && siteIds.length > 0;
    if (chosen) sites = sites.filter((s) => siteIds.includes(s.id));
    else if (scope === "new") {
      const j = PASSES.find((p) => p.id === passId)?.jurisdiction;
      if (!j) return res.status(400).json({ error: `Unknown pass "${passId}"` });
      sites = unscannedSites(j);
      if (!sites.length) return res.status(400).json({ error: `No new sites: every active site has been scanned in ${j}.` });
    }
    if (!sites.length) return res.status(400).json({ error: "No sites to scan. Import a site list first." });
    // Sites picked one by one are scanned even if marked dead; a whole-list pass skips dead sites.
    res.json(begin({ passId, sites, maxPages: maxPages ? Number(maxPages) : undefined, freshCrawl: !!freshCrawl, includeDead: chosen,
      reachabilityCheck: typeof reach === "boolean" ? reach : undefined }));
  } catch (e: any) { res.status(e.status || 400).json({ error: e.message }); }
});

app.post("/api/runs/:id/resume", async (req, res, next) => {
  if (!cloudMode()) return next();
  try { res.json(await resumeRun(await hubDeps(), req.params.id)); } catch (e: any) { res.status(e.status || 400).json({ error: e.message }); }
});
app.post("/api/runs/:id/resume", (req, res) => {
  try {
    const prior = loadRun(req.params.id);
    if (!prior) return res.status(404).json({ error: "Not found" });
    res.json(begin({ passId: prior.passId, sites: loadSites(), resumeRunId: prior.id }));
  } catch (e: any) { res.status(e.status || 400).json({ error: e.message }); }
});

app.post("/api/runs/:id/cancel", async (req, res, next) => {
  if (!cloudMode()) return next();
  try { res.json(await cancelRun(await hubDeps(), req.params.id)); } catch (e: any) { res.status(e.status || 400).json({ error: e.message }); }
});
app.post("/api/runs/:id/cancel", (req, res) => {
  if (active?.run.id !== req.params.id) return res.status(404).json({ error: "Not the active run" });
  active.cancel();
  res.json({ ok: true });
});

// Where this machine's traffic appears to come from. Cached briefly so the dashboard can poll it.
// LOCAL MODE ONLY: goes away when regional scanners run each jurisdiction (§3b of the design).
let egressCache: { at: number; body: unknown } | null = null;
app.get("/api/scanners", async (req, res) => {
  if (!cloudMode()) return res.json([]);
  res.json(await scannerList({ all: req.query.all === "1" }));
});

// Scanners register themselves when their stack is deployed (registry.ts); an admin approves them.
app.post("/api/scanners/:id/:action(approve|disable)", async (req, res) => {
  if (!cloudMode()) return res.status(404).json({ error: "Scanners are registered only in the cloud deployment" });
  try {
    const by = userOf(req)?.email ?? userOf(req)?.name ?? "admin";
    const { approveScanner, disableScanner } = await import("./scanner/cloud/registry");
    const r = req.params.action === "approve" ? await approveScanner(req.params.id, by) : await disableScanner(req.params.id, by);
    res.json({ scanner: r, scanners: await scannerList() });
  } catch (e: any) { res.status(e.status || 500).json({ error: e.message }); }
});

app.get("/api/egress", async (req, res) => {
  if (cloudMode()) return res.status(404).json({ error: "Each scanner checks its own location; see the Scans page." });
  // The geolocation services rate limit, so the dashboard asks them again only when this
  // machine's public IP changes (a VPN switch), after SETTINGS.egressReuseMinutes, or on Refresh.
  const fresh = req.query.refresh === "1";
  if (!fresh && egressCache) {
    const age = Date.now() - egressCache.at;
    if (age < 15_000) return res.json(egressCache.body);
    const cached = (egressCache.body as any).egress as EgressInfo;
    if (cached.echoIp && age < SETTINGS.egressReuseMinutes * 60_000 && (await publicIp()) === cached.echoIp) return res.json(egressCache.body);
  }
  const e = await checkEgress();
  const passes = PASSES.map((p) => ({ passId: p.id, ...verifyEgress(e, jurisdiction(p.jurisdiction)) }));
  const body = { egress: e, passes, matchedPassId: passes.find((p) => p.ok)?.passId ?? null, skipped: SETTINGS.skipEgressCheck };
  egressCache = { at: Date.now(), body };
  res.json(body);
});

// Screenshots: from disk locally; in the cloud, a short-lived link to the hub bucket.
app.use("/evidence", async (req, res, next) => {
  if (!cloudMode()) return next();
  const key = decodeURIComponent(req.path).replace(/^\/+/, "");
  if (!/^[\w.-]+(\/[\w.-]+)*$/.test(key) || key.split("/").includes("..")) return res.status(400).send("Bad path");
  try {
    const d = await hubDeps();
    res.setHeader("Cache-Control", "private, max-age=240");
    res.redirect(302, await d.blobs.link!(`evidence/${key}`, 300));
  } catch (e) { next(e); }
});
app.use("/evidence", express.static(evidencePath(), { fallthrough: false, index: false, dotfiles: "deny" }));

app.use("/api", (_req, res) => res.status(404).json({ error: "Unknown API route" }));
// Uncaught route errors: logged with the stack, answered without it.
app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  logger.error("api.exception", `${req.method} ${req.path} failed: ${err?.message || err}`, { err: errorInfo(err) });
  if (res.headersSent) return;
  res.status(err?.status || 500).json({ error: err?.message || "Server error" });
});

