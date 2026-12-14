// Local API + dashboard server. Binds to 127.0.0.1 only: there is no sign-in in this milestone.
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { CHECKS } from "./scanner/checks";
import { JURISDICTIONS, PASSES, RULE_SET_VERSION, SETTINGS, jurisdiction } from "./scanner/config";
import { checkEgress, verifyEgress } from "./scanner/egress";
import { KB_STATS } from "./scanner/kb";
import { startPass, type PassHandle } from "./scanner/pass";
import { loadSites, parseSitesCsv, readRemovedList, saveSites } from "./scanner/sites";
import { evidencePath, listRuns, loadLatest, loadRun, loadScan, siteHistory } from "./scanner/store";
import type { SiteScan } from "./scanner/types";

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const app = express();
app.use(express.json({ limit: "5mb" }));
app.use(express.text({ type: ["text/csv", "text/plain"], limit: "5mb" }));

let active: PassHandle | null = null;

app.get("/api/meta", (_req, res) => {
  res.json({
    jurisdictions: JURISDICTIONS, passes: PASSES, checks: CHECKS, ruleSetVersion: RULE_SET_VERSION, kb: KB_STATS,
    settings: { maxPages: SETTINGS.maxPages, concurrency: SETTINGS.concurrency, browserChannel: SETTINGS.browserChannel },
    activeRun: active && active.run.state === "running" ? active.run.id : null,
  });
});

app.get("/api/sites", (_req, res) => res.json(loadSites()));

app.post("/api/import", (req, res) => {
  const csv = typeof req.body === "string" ? req.body : req.body?.csv;
  if (!csv || typeof csv !== "string") return res.status(400).json({ error: "Send the CSV as text/csv or {csv}" });
  const { sites, report } = parseSitesCsv(csv, readRemovedList());
  const dryRun = req.query.dryRun === "1" || req.body?.dryRun === true;
  if (!dryRun) saveSites(sites);
  res.json({ saved: !dryRun, report, sites: dryRun ? sites : undefined });
});

function summary(scan: SiteScan) {
  const counts: Record<string, number> = {};
  for (const f of scan.findings) counts[f.severity] = (counts[f.severity] || 0) + 1;
  return { status: scan.status, counts, runId: scan.runId, passId: scan.passId, finishedAt: scan.finishedAt, cmpVendor: scan.cmpVendor,
    pages: scan.scenarios.find((s) => s.scenario === "S0")?.pages.length ?? 0, liveReason: scan.live.reason,
    blocked: scan.scenarios.find((s) => s.blocked)?.blocked?.detail };
}

app.get("/api/results", (_req, res) => {
  const sites = loadSites();
  const latest = loadLatest();
  const bySite = new Map<string, Record<string, ReturnType<typeof summary>>>();
  for (const s of latest) {
    const m = bySite.get(s.siteId) || {};
    m[s.jurisdiction] = summary(s);
    bySite.set(s.siteId, m);
  }
  const known = new Set(sites.map((s) => s.id));
  res.json({
    sites: sites.map((site) => ({ site, results: bySite.get(site.id) || {} })),
    orphans: latest.filter((s) => !known.has(s.siteId)).map((s) => s.siteId),
  });
});

function flatFindings() {
  const sites = new Map(loadSites().map((s) => [s.id, s]));
  return loadLatest().flatMap((scan) => scan.findings.map((f) => ({
    siteId: scan.siteId, siteUrl: scan.siteUrl, businessUnit: sites.get(scan.siteId)?.businessUnit ?? "",
    environment: sites.get(scan.siteId)?.environment ?? "", jurisdiction: scan.jurisdiction,
    regime: JURISDICTIONS.find((j) => j.id === scan.jurisdiction)?.regime ?? "", runId: scan.runId, finishedAt: scan.finishedAt,
    checkId: f.checkId, severity: f.severity, subject: f.subject, scenario: f.scenario ?? "", message: f.message, source: f.source,
  })));
}

app.get("/api/findings", (_req, res) => res.json(flatFindings()));

app.get("/api/export/findings.csv", (_req, res) => {
  const rows = flatFindings();
  const cols = ["siteUrl", "businessUnit", "environment", "jurisdiction", "checkId", "severity", "subject", "scenario", "message", "runId", "finishedAt"] as const;
  const esc = (v: unknown) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const body = [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="findings-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(body);
});

app.get("/api/scans/:runId/:siteId", (req, res) => {
  const s = loadScan(req.params.runId, req.params.siteId);
  return s ? res.json(s) : res.status(404).json({ error: "Not found" });
});

app.get("/api/sites/:id/history", (req, res) => res.json(siteHistory(req.params.id)));

app.get("/api/runs", (_req, res) => res.json(listRuns().map(({ log, ...r }) => ({ ...r, logTail: log.slice(-3) }))));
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
    const { passId, siteIds, maxPages, freshCrawl } = req.body || {};
    let sites = loadSites();
    if (Array.isArray(siteIds) && siteIds.length) sites = sites.filter((s) => siteIds.includes(s.id));
    if (!sites.length) return res.status(400).json({ error: "No sites to scan. Import a site list first." });
    res.json(begin({ passId, sites, maxPages: maxPages ? Number(maxPages) : undefined, freshCrawl: !!freshCrawl }));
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

app.get("/api/egress", async (_req, res) => {
  const e = await checkEgress();
  res.json({ egress: e, passes: PASSES.map((p) => ({ passId: p.id, ...verifyEgress(e, jurisdiction(p.jurisdiction)) })), skipped: SETTINGS.skipEgressCheck });
});

app.use("/evidence", express.static(evidencePath(), { fallthrough: false, index: false, dotfiles: "deny" }));

app.use("/api", (_req, res) => res.status(404).json({ error: "Unknown API route" }));

async function frontEnd() {
  if (process.env.NODE_ENV !== "production" && !process.argv.includes("--production")) {
    const { createServer } = await import("vite");
    const vite = await createServer({ server: { middlewareMode: true }, appType: "spa" });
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

await frontEnd();
app.listen(PORT, HOST, () => {
  console.log(`Cookie Compliance Monitor: http://localhost:${PORT}  (data: ${SETTINGS.dataDir})`);
});
