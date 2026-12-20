// The OneTrust module's API, under /api/onetrust/ (docs/MERGE-PLAN.md §3.2–3.6,
// docs/COOKIE-CATEGORIZER.md). Reads come from the snapshot (jobs.ts); changes to OneTrust are
// reviewed, then applied by a job; changing OneTrust needs the OneTrust admin role.
//
//   GET  /status                    configured?, host, writes on?, what this user may do, snapshot times, the job, the model
//   GET  /websites                  websites (from the snapshot)
//   GET  /scripts                   test and production script status per website (snapshot)
//   GET  /unknown-cookies           unknown cookies, grouped across websites and categorized, with the evidence
//   POST /refresh                   reload the snapshot {parts?}; also adds unmatched websites to the site list
//   GET  /job                       the current or last job
//   POST /schedule                  dryRun → the review (reviewId); confirm + reviewId → a job
//   POST /scripts/publish           the same, for publishing scripts
//   POST /cookies/categorize        the same, for confirming cookie categories (recorded, then written to OneTrust)
//   POST /cookies/decisions         record decisions or "ask the owner" in the app only {items}
//   POST /cookies/reopen            forget decisions {keys}
//   GET  /cookies/export.csv        decided and ask-the-owner cookies, one row per website
//   GET  /cookies/promotions        decided vendor cookies, as entries for kb/overrides.json
//   POST /cookies/suggest           ask the model about the cookies left at low confidence (COOKIE_MODEL=bedrock)
//   GET  /coverage                  sites online but not in OneTrust, and the other join checks
//   GET  /coverage.csv              the same, as a file
//   POST /links                     match a site to a website by hand {siteId, domainId | null}, or clear it {siteId, clear: true}
//   GET  /onboarding                onboarding per site
//   POST /onboard                   dryRun → the review; confirm + reviewId → a job that starts onboarding
//   POST /onboarding/advance        move onboarding sites along now
//   POST /onboarding/:siteId/retry  retry onboarding that stopped as failed
//   GET  /audit                     changes made to OneTrust, newest first (?limit=)
//
// Locally there is no sign-in (127.0.0.1 only), so everything is allowed. In the hub:
//   read: any signed-in viewer · refresh and model suggestions: admin or OneTrust admin ·
//   review, apply, decisions, links and onboarding: OneTrust admin.
import express from "express";
import { loadSites } from "../scanner/sites";
import { cookieUpdateRequest } from "./client";
import { coverageCsv, coverageReport } from "./coverage";
import { decisionsCsv, parseDecisionInputs, promotions, recordDecisions, unknownPerWebsite, updateDecisions } from "./decisions";
import {
  audit, buildCookieUpdates, createReview, currentGroups, loadCategoryChanges, loadJob, loadSnapshot, readAudit, REFRESH_PARTS, REVIEW_MINUTES, runningJob,
  startAdvance, startRefresh, startSuggest, startWrite, takeReview, type Actor, type CategorizeInput, type RefreshPart, type WriteInput, type WriteKind,
} from "./jobs";
import { joinSites, loadLinks, scriptIds, setLink } from "./join";
import { loadSuggestions, modelSettings } from "./model";
import { isActive, loadOnboarding, onboardRequests, parseOnboardBody, retryOnboarding } from "./onboarding";
import { buildPublishRequests, parsePublishBody, type PublishInput } from "./publish";
import { buildSchedulePayload, parseScheduleBody, type ScheduleInput } from "./schedule";
import { oneTrustConfig, writesEnabled } from "./settings";
import { loadLatest } from "../scanner/store";

type ReqUser = { sub?: string; name: string; roles: string[] } | undefined;
const userOf = (req: express.Request) => (req as any).user as ReqUser;
const actorOf = (req: express.Request): Actor => {
  const u = userOf(req);
  return u ? { name: u.name, sub: u.sub } : { name: "local" };
};
/** No user: the local app (no sign-in). */
const mayWrite = (u: ReqUser) => !u || u.roles.includes("onetrust");
const mayRefresh = (u: ReqUser) => !u || u.roles.includes("onetrust") || u.roles.includes("admin");
const NO_WRITE = "Only OneTrust admins can change OneTrust. Ask the Privacy team to add you to the OneTrust admin group.";

function fail(res: express.Response, e: any) {
  const status = typeof e?.status === "number" ? e.status : 500;
  res.locals.error = e?.message;
  res.status(status).json({ error: String(e?.message ?? e), ...(e?.job ? { job: e.job } : {}) });
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** A categorize body: the decisions, and the websites they touch (from the snapshot's groups). */
function parseCategorizeBody(body: unknown): Parsed<CategorizeInput> {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.dryRun !== "boolean" || typeof b.confirm !== "boolean") return { ok: false, error: "dryRun and confirm must be true or false." };
  const p = parseDecisionInputs(b);
  if ("error" in p) return p;
  const groups = new Map(currentGroups().map((g) => [g.key, g]));
  const missing = p.value.filter((x) => !groups.has(x.key));
  if (missing.length) return { ok: false, error: `Not among the unknown cookies (refresh, then review again): ${missing.slice(0, 5).map((x) => x.key.split("|")[0]).join(", ")}` };
  const items = [...p.value].sort((a, c) => a.key.localeCompare(c.key));
  const domains = new Map<string, string>();
  for (const x of items) for (const w of groups.get(x.key)!.websites) if (w.domainId) domains.set(w.domainId, w.domainName);
  return { ok: true, value: { items, domains: [...domains].map(([domainId, domainName]) => ({ domainId, domainName })).sort((a, c) => a.domainId.localeCompare(c.domainId)), dryRun: b.dryRun, confirm: b.confirm } };
}

/** What the review shows for each kind of change. */
function requestsFor(kind: WriteKind, input: WriteInput, now = new Date()): unknown {
  if (kind === "schedule") { const s = input as ScheduleInput; return buildSchedulePayload(s.domains, { geoLocation: s.geoLocation, stagger: s.stagger, emailRecipient: s.emailRecipient, now }); }
  if (kind === "publish") return buildPublishRequests(input as PublishInput);
  if (kind === "categorize") {
    const { updates, unwritable } = buildCookieUpdates((input as CategorizeInput).items, currentGroups());
    return { updates: updates.map((u) => ({ cookieName: u.cookieName, cookieId: u.cookieId, categoryId: u.categoryId, websites: u.domains, request: cookieUpdateRequest(u) })), unwritable };
  }
  return onboardRequests(input as Parameters<typeof onboardRequests>[0], now);
}

function linkedSites(): Set<string> {
  const w = loadSnapshot().websites;
  const j = joinSites(loadSites(), w?.rows ?? [], scriptIds(loadLatest()), loadLinks(), { websitesAt: w?.at || null });
  return new Set(Object.entries(j.bySite).filter(([, l]) => l.by !== "domain").map(([id]) => id));
}

export function oneTrustRoutes(): express.Router {
  const r = express.Router();
  r.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });

  r.get("/status", async (req, res) => {
    const cfg = await oneTrustConfig();
    const snap = loadSnapshot();
    const u = userOf(req);
    const m = modelSettings();
    const onboarding = Object.values(loadOnboarding());
    res.json({
      configured: cfg.ok === true,
      host: "value" in cfg ? cfg.value.host : undefined,
      missing: "missing" in cfg ? cfg.missing : [],
      error: "error" in cfg ? cfg.error : undefined,
      writes: writesEnabled(),
      canWrite: mayWrite(u),
      canRefresh: mayRefresh(u),
      snapshot: Object.fromEntries(REFRESH_PARTS.map((p) => [p, snap[p] ? { at: snap[p]!.at || null, count: snap[p]!.rows.length, error: snap[p]!.error, errorAt: snap[p]!.errorAt } : null])),
      job: loadJob(),
      model: { enabled: m.enabled, model: m.model },
      onboarding: { active: onboarding.filter(isActive).length, ready: onboarding.filter((o) => o.state === "script-ready").length, failed: onboarding.filter((o) => o.state === "failed").length },
    });
  });

  const part = (name: RefreshPart, key: string) => (_req: express.Request, res: express.Response) => {
    const p = loadSnapshot()[name];
    res.json({ [key]: p?.rows ?? [], refreshedAt: p?.at || null, error: p?.error, errorAt: p?.errorAt });
  };
  r.get("/websites", part("websites", "websites"));
  r.get("/scripts", (_req, res) => {
    const p = loadSnapshot().scripts;
    const changes = loadCategoryChanges();
    res.json({ scripts: (p?.rows ?? []).map((x) => ({ ...x, categoryChangedAt: changes[x.domainId.toLowerCase()] ?? null })), refreshedAt: p?.at || null, error: p?.error, errorAt: p?.errorAt });
  });
  r.get("/unknown-cookies", (_req, res) => {
    const snap = loadSnapshot();
    const p = snap.cookies;
    const groups = currentGroups(snap);
    const asked = loadSuggestions();
    res.json({
      cookies: p?.rows ?? [], groups, perWebsite: unknownPerWebsite(groups), refreshedAt: p?.at || null, error: p?.error, errorAt: p?.errorAt,
      model: { ...modelSettings(), asked: Object.keys(asked).length, toAsk: groups.filter((g) => g.status === "open" && !asked[g.key] && (!g.categorization.confidence || g.categorization.confidence === "low")).length },
    });
  });

  r.get("/job", (_req, res) => res.json({ job: loadJob() }));

  r.post("/refresh", async (req, res) => {
    if (!mayRefresh(userOf(req))) return res.status(403).json({ error: "Only admins can refresh OneTrust data." });
    const parts = Array.isArray(req.body?.parts) ? req.body.parts.filter((p: unknown): p is RefreshPart => REFRESH_PARTS.includes(p as RefreshPart)) : [...REFRESH_PARTS];
    const cfg = await oneTrustConfig();
    if ("missing" in cfg) return res.status(503).json({ error: cfg.error, missing: cfg.missing });
    try { res.json({ job: await startRefresh(actorOf(req), parts) }); } catch (e) { fail(res, e); }
  });

  const write = (kind: WriteKind, parse: (body: unknown) => Parsed<WriteInput>, confirmWord: string) => async (req: express.Request, res: express.Response) => {
    const u = userOf(req);
    if (!mayWrite(u)) return res.status(403).json({ error: NO_WRITE });
    const parsed = parse(req.body);
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    const input = parsed.value as WriteInput & { dryRun: boolean; confirm: boolean };
    const by = actorOf(req);
    if (input.dryRun) {
      const review = createReview(kind, input, by);
      return res.json({
        dryRun: true, requests: requestsFor(kind, input), outcomes: [], reviewId: review.id,
        expiresAt: new Date(Date.parse(review.createdAt) + REVIEW_MINUTES * 60_000).toISOString(),
        writes: writesEnabled(),
      });
    }
    if (!input.confirm) return res.status(400).json({ error: `Confirm the ${confirmWord} before applying it.` });
    if (!writesEnabled()) return res.status(403).json({ error: "Changes to OneTrust are switched off (ONETRUST_WRITES=false)." });
    const cfg = await oneTrustConfig();
    if ("missing" in cfg) return res.status(503).json({ error: cfg.error, missing: cfg.missing });
    // Checked before the review is used up, so a busy moment does not cost a new review.
    const cur = runningJob();
    if (cur) return res.status(409).json({ error: `A OneTrust job is already running: ${cur.label}. Apply again when it has finished.`, job: cur });
    const taken = takeReview(req.body?.reviewId, kind, input, by);
    if ("error" in taken) return res.status(409).json({ error: taken.error });
    try { res.status(202).json({ job: await startWrite(kind, input, taken.review, by) }); } catch (e) { fail(res, e); }
  };
  r.post("/schedule", write("schedule", parseScheduleBody, "schedule"));
  r.post("/scripts/publish", write("publish", parsePublishBody, "publish"));
  r.post("/cookies/categorize", write("categorize", parseCategorizeBody, "categories"));
  r.post("/onboard", write("onboard", (b) => parseOnboardBody(b, { linked: linkedSites() }), "onboarding"));

  // ------------------------------------------------------------ decisions kept in the app

  r.post("/cookies/decisions", (req, res) => {
    if (!mayWrite(userOf(req))) return res.status(403).json({ error: NO_WRITE });
    const p = parseDecisionInputs(req.body);
    if ("error" in p) return res.status(400).json({ error: p.error });
    const by = actorOf(req);
    const saved = recordDecisions(p.value, currentGroups(), by.name);
    audit({ by, action: "decide", phase: "finished", jobId: "-", request: { cookies: saved.map((d) => ({ key: d.key, status: d.status, categoryId: d.categoryId, overrides: d.overrides })) }, ok: saved.length, failed: 0 });
    res.json({ saved: saved.length, decisions: saved });
  });

  r.post("/cookies/reopen", (req, res) => {
    if (!mayWrite(userOf(req))) return res.status(403).json({ error: NO_WRITE });
    const keys: string[] = Array.isArray(req.body?.keys) ? req.body.keys.filter((k: unknown): k is string => typeof k === "string").slice(0, 2000) : [];
    if (!keys.length) return res.status(400).json({ error: "Send keys: the cookies to reopen." });
    updateDecisions((all) => { for (const k of keys) delete all[k]; });
    audit({ by: actorOf(req), action: "decide", phase: "finished", jobId: "-", request: { reopened: keys }, ok: keys.length, failed: 0 });
    res.json({ reopened: keys.length });
  });

  r.get("/cookies/export.csv", (_req, res) => {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="cookie-decisions-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(decisionsCsv(currentGroups()));
  });

  r.get("/cookies/promotions", (_req, res) => res.json({ entries: promotions() }));

  r.post("/cookies/suggest", async (req, res) => {
    if (!mayRefresh(userOf(req))) return res.status(403).json({ error: "Only admins can ask the model." });
    try { res.json({ job: await startSuggest(actorOf(req)) }); } catch (e) { fail(res, e); }
  });

  // ------------------------------------------------------------ the join and onboarding

  r.get("/coverage", (_req, res) => res.json(coverageReport()));
  r.get("/coverage.csv", (_req, res) => {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="not-in-onetrust-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(coverageCsv(coverageReport()));
  });

  r.post("/links", (req, res) => {
    if (!mayWrite(userOf(req))) return res.status(403).json({ error: NO_WRITE });
    const siteId = req.body?.siteId;
    if (typeof siteId !== "string" || !loadSites().some((s) => s.id === siteId)) return res.status(404).json({ error: "Site not found" });
    const by = actorOf(req);
    if (req.body?.clear === true) {
      setLink(siteId, null);
      audit({ by, action: "link", phase: "finished", jobId: "-", request: { siteId, cleared: true } });
      return res.json({ ok: true });
    }
    const domainId = req.body?.domainId;
    if (domainId !== null && (typeof domainId !== "string" || !(loadSnapshot().websites?.rows ?? []).some((w) => w.domainId === domainId))) {
      return res.status(400).json({ error: "Choose a OneTrust website from the list (or none)." });
    }
    setLink(siteId, { domainId, by: by.name, at: new Date().toISOString(), kind: "manual" });
    audit({ by, action: "link", phase: "finished", jobId: "-", request: { siteId, domainId } });
    res.json({ ok: true });
  });

  r.get("/onboarding", (_req, res) => res.json({ onboarding: Object.values(loadOnboarding()) }));

  r.post("/onboarding/advance", async (req, res) => {
    if (!mayWrite(userOf(req))) return res.status(403).json({ error: NO_WRITE });
    if (!writesEnabled()) return res.status(403).json({ error: "Changes to OneTrust are switched off (ONETRUST_WRITES=false)." });
    const cfg = await oneTrustConfig();
    if ("missing" in cfg) return res.status(503).json({ error: cfg.error, missing: cfg.missing });
    if (!Object.values(loadOnboarding()).some(isActive)) return res.status(400).json({ error: "No site is being onboarded." });
    try { res.status(202).json({ job: await startAdvance(actorOf(req)) }); } catch (e) { fail(res, e); }
  });

  r.post("/onboarding/:siteId/retry", (req, res) => {
    if (!mayWrite(userOf(req))) return res.status(403).json({ error: NO_WRITE });
    const o = retryOnboarding(req.params.siteId, actorOf(req).name);
    if (!o) return res.status(400).json({ error: "Only onboarding that stopped as failed can be retried." });
    res.json({ onboarding: o });
  });

  r.get("/audit", (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 1000);
    res.json({ entries: readAudit(limit) });
  });

  return r;
}
