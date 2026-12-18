// Local API + dashboard server. Binds to 127.0.0.1 only: there is no sign-in in this milestone.
import express from "express";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { CHECKS, COOKIE_CHECKS, countsWhenConfirmedOnly, withConfidence } from "./scanner/checks";
import { cookieFamily } from "./scanner/cookiefamily";
import { buildCookieInventory } from "./scanner/cookies";
import { JURISDICTIONS, PASSES, RULE_SET_VERSION, SETTINGS, jurisdiction } from "./scanner/config";
import { checkEgress, verifyEgress } from "./scanner/egress";
import { KB_STATS } from "./scanner/kb";
import { deadSiteIds, getHealth, healthRules, isOffline, loadHealth, setManual } from "./scanner/health";
import { startPass, type PassHandle } from "./scanner/pass";
import { checkSites, recheckSite, type CheckRow, type CheckScope } from "./scanner/quickcheck";
import { closeBrowser } from "./scanner/browser";
import { importSites } from "./scanner/importer";
import { issueRows, issueSummary, paginate, queryCookies, querySiteList, querySites, queryUnreachable, wantsPage, type Query } from "./scanner/lists";
import { REACH_GROUPS, REACH_TAGS, buildUnreachable, describeChain, loadListProblems } from "./scanner/reachability";
import { TEMPLATE_CSV, loadSites, sitesToCsv } from "./scanner/sites";
import { evidencePath, listRuns, loadLatest, loadRun, loadScan, siteHistory } from "./scanner/store";
import type { SiteScan } from "./scanner/types";

// 4300 by default (3000 is often taken). If the port is busy, the next free one is used.
const PORT = Number(process.env.PORT || 4300);
const PORT_TRIES = 20;
const HOST = process.env.HOST || "127.0.0.1";
const app = express();
const httpServer = http.createServer(app);
app.use(express.json({ limit: "5mb" }));
app.use(express.text({ type: ["text/csv", "text/plain"], limit: "5mb" }));

let active: PassHandle | null = null;

app.get("/api/meta", (_req, res) => {
  res.json({
    jurisdictions: JURISDICTIONS, passes: PASSES, checks: CHECKS, cookieChecks: [...COOKIE_CHECKS], ruleSetVersion: RULE_SET_VERSION, kb: KB_STATS,
    settings: { maxPages: SETTINGS.maxPages, concurrency: SETTINGS.concurrency, browserChannel: SETTINGS.browserChannel, quickCheck: SETTINGS.quickCheck, dead: healthRules() },
    activeRun: active && active.run.state === "running" ? active.run.id : null,
    deadSites: deadSiteIds().size,
    siteCount: loadSites().length,
    // Per jurisdiction: active sites with no scan there yet (for "Scan new sites").
    unscanned: Object.fromEntries(JURISDICTIONS.map((j) => [j.id, unscannedSites(j.id).length])),
    // Local mode: scans run from this machine, so the dashboard shows its location and a "Scan now" button.
    localMode: process.env.SCANNER_MODE !== "cloud",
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
  const r = importSites(csv, { mode, dryRun });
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
  return {
    sites: sites.map((site) => ({ site, results: bySite.get(site.id) || {}, health: health[site.id] && slimHealth(health[site.id]) })),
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
  const head = ["url", "name", "organization", "owners", "groups", "tags", "reason", "redirect_chain", "locations", "last_checked", "source", "status", "failures_in_a_row", "dead_since"];
  const lines = unreachable().rows.map((r) => [r.url, r.name, r.organization, r.owners.join("; "), r.groups.map((g) => REACH_GROUPS[g].label).join("; "),
    r.tags.map((t) => REACH_TAGS[t].label).join("; "), r.reason,
    [...new Set(r.locations.filter((l) => !l.reachable && l.redirects?.length).map((l) => describeChain(l.redirects!)))].join(" | "), r.locations.map((l) => `${l.jurisdiction}: ${l.reachable ? "reachable" : l.tags.map((t) => REACH_TAGS[t].label).join(" + ")}`).join("; "),
    r.lastChecked ?? "", r.source, r.source === "scan" ? r.health?.state ?? "active" : "", r.health?.failures ?? "", r.health?.deadSince ?? ""].map(cell).join(","));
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

// One site: quick check, then a browser load. Takes up to about a minute.
app.post("/api/sites/:id/recheck", async (req, res) => {
  const site = loadSites().find((s) => s.id === req.params.id);
  if (!site) return res.status(404).json({ error: "Site not found" });
  try { res.json(await recheckSite(site)); }
  catch (e: any) { res.status(500).json({ error: String(e?.message || e) }); }
  finally { if (!check || check.state !== "running") idleBrowser(); }
});

// Background check: scope "active" = quick check of every active site; "dead" = recheck every dead site.
interface CheckJob { id: string; scope: CheckScope; state: "running" | "done" | "failed" | "cancelled"; startedAt: string; finishedAt?: string; total: number; rows: CheckRow[]; error?: string }
let check: CheckJob | null = null;
let checkCancelled = false;
app.get("/api/reachability/check", (_req, res) => res.json({ job: check }));
app.post("/api/reachability/check", (req, res) => {
  if (check?.state === "running") return res.status(409).json({ error: "A check is already running", job: check });
  const scope: CheckScope = req.body?.scope === "dead" ? "dead" : "active";
  const dead = deadSiteIds();
  const sites = loadSites().filter((s) => s.trimbleOwned && (scope === "dead" ? dead.has(s.id) : !dead.has(s.id)));
  if (!sites.length) return res.status(400).json({ error: scope === "dead" ? "No sites are marked dead." : "No sites to check. Import a site list first." });
  const job: CheckJob = { id: new Date().toISOString(), scope, state: "running", startedAt: new Date().toISOString(), total: sites.length, rows: [] };
  check = job;
  checkCancelled = false;
  console.log(`${scope === "dead" ? "Rechecking" : "Quick check of"} ${sites.length} site(s)...`);
  checkSites(sites, scope, { cancelled: () => checkCancelled, onRow: (r) => { job.rows.push(r); if (r.change) console.log(`  ${r.url}: ${r.change}`); } })
    .then(() => { job.state = checkCancelled ? "cancelled" : "done"; })
    .catch((e) => { job.state = "failed"; job.error = String(e?.message || e); })
    .finally(() => { job.finishedAt = new Date().toISOString(); console.log(`Check ${job.state}: ${job.rows.length}/${job.total}`); if (scope === "dead") idleBrowser(); });
  res.json({ job });
});
app.post("/api/reachability/check/cancel", (_req, res) => { checkCancelled = true; res.json({ ok: true }); });

app.get("/api/runs", (req, res) => {
  const runs = listRuns().map(({ log, ...r }) => ({ ...r, logTail: log.slice(-3) }));
  res.json(wantsPage(Q(req)) ? paginate(runs, Q(req), undefined, 25) : runs);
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

app.post("/api/runs", (req, res) => {
  try {
    const { passId, siteIds, maxPages, freshCrawl, quickCheck, scope } = req.body || {};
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
      quickCheck: typeof quickCheck === "boolean" ? quickCheck : undefined }));
  } catch (e: any) { res.status(e.status || 400).json({ error: e.message }); }
});

app.post("/api/runs/:id/resume", (req, res) => {
  try {
    const prior = loadRun(req.params.id);
    if (!prior) return res.status(404).json({ error: "Not found" });
    res.json(begin({ passId: prior.passId, sites: loadSites(), resumeRunId: prior.id }));
  } catch (e: any) { res.status(e.status || 400).json({ error: e.message }); }
});

app.post("/api/runs/:id/cancel", (req, res) => {
  if (active?.run.id !== req.params.id) return res.status(404).json({ error: "Not the active run" });
  active.cancel();
  res.json({ ok: true });
});

// Where this machine's traffic appears to come from. Cached briefly so the dashboard can poll it.
// LOCAL MODE ONLY: goes away when regional scanners run each jurisdiction (§3b of the design).
let egressCache: { at: number; body: unknown } | null = null;
app.get("/api/egress", async (req, res) => {
  const fresh = req.query.refresh === "1";
  if (!fresh && egressCache && Date.now() - egressCache.at < 60_000) return res.json(egressCache.body);
  const e = await checkEgress();
  const passes = PASSES.map((p) => ({ passId: p.id, ...verifyEgress(e, jurisdiction(p.jurisdiction)) }));
  const body = { egress: e, passes, matchedPassId: passes.find((p) => p.ok)?.passId ?? null, skipped: SETTINGS.skipEgressCheck };
  egressCache = { at: Date.now(), body };
  res.json(body);
});

app.use("/evidence", express.static(evidencePath(), { fallthrough: false, index: false, dotfiles: "deny" }));

app.use("/api", (_req, res) => res.status(404).json({ error: "Unknown API route" }));

async function frontEnd() {
  if (process.env.NODE_ENV !== "production" && !process.argv.includes("--production")) {
    const { createServer } = await import("vite");
    const vite = await createServer({
      // Live reload shares the dashboard's port, so no second port is needed.
      server: { middlewareMode: true, hmr: { server: httpServer } },
      appType: "spa",
    });
    app.use(vite.middlewares);
    app.use("*", async (req, res, next) => {
      try {
        const html = await vite.transformIndexHtml(req.originalUrl, fs.readFileSync(path.resolve("index.html"), "utf8"));
        res.status(200).set({ "Content-Type": "text/html" }).end(html);
      } catch (e) { next(e); }
    });
  } else {
    const dist = path.resolve("dist");
    app.use(express.static(dist));
    app.get("*", (_req, res) => res.sendFile(path.join(dist, "index.html")));
  }
}

// Stored data from older versions is migrated, and scans scored with older rules are re-scored
// at start-up (no rescanning; observations are unchanged).
{
  const { migrateData } = await import("./scanner/migrate");
  const m = migrateData();
  if (m.latest || m.scans || m.runs) console.log(`Migrated stored data to the US baseline: ${m.latest} latest, ${m.scans} scan, ${m.runs} run file(s).`);
  const stale = loadLatest().filter((s) => s.ruleSetVersion !== RULE_SET_VERSION).length;
  if (stale) {
    const { rescoreAll } = await import("./scanner/rescore");
    const r = rescoreAll();
    console.log(`Re-scored ${r.files} stored scan(s) with rules ${RULE_SET_VERSION}.`);
  }
}

await frontEnd();
function listen(port: number, triesLeft: number) {
  const onListening = () => {
    httpServer.off("error", onError);
    console.log(`Cookie Compliance Monitor: http://localhost:${port}  (data: ${SETTINGS.dataDir})`);
  };
  const onError = (err: NodeJS.ErrnoException) => {
    httpServer.off("listening", onListening);
    if (err.code === "EADDRINUSE" && triesLeft > 0) {
      console.warn(`Port ${port} is in use; trying ${port + 1}.`);
      listen(port + 1, triesLeft - 1);
    } else {
      console.error(err.code === "EADDRINUSE"
        ? `Ports ${PORT}-${port} are all in use. Set PORT in .env to a free port.`
        : `Could not start the server: ${err.message}`);
      process.exit(1);
    }
  };
  httpServer.once("error", onError);
  httpServer.once("listening", onListening);
  httpServer.listen(port, HOST);
}
listen(PORT, PORT_TRIES);
