// The OneTrust module's API, under /api/onetrust/ (docs/MERGE-PLAN.md §3.2–3.4). The routes of the
// old tool, with three changes: reads come from the snapshot (jobs.ts), changes are applied by a
// job after a server-side review, and changing OneTrust needs the OneTrust admin role.
//
//   GET  /status            configured?, host, what is missing, writes on?, what this user may do, snapshot times, the job
//   GET  /websites          websites (from the snapshot)
//   GET  /scripts           test and production script status per website (snapshot)
//   GET  /unknown-cookies   cookies still Unknown, with a suggested category (snapshot)
//   POST /refresh           reload the snapshot from OneTrust {parts?: ["websites","scripts","cookies"]}
//   GET  /job               the current or last job, with progress and outcomes
//   POST /schedule          the old tool's body; dryRun → the review (reviewId); confirm + reviewId → a job
//   POST /scripts/publish   the same, for publishing scripts
//   GET  /audit             changes made to OneTrust, newest first (?limit=)
//
// Locally there is no sign-in (127.0.0.1 only), so everything is allowed. In the hub:
//   read: any signed-in viewer · refresh: admin or OneTrust admin · review and apply: OneTrust admin.
import express from "express";
import { parsePublishBody } from "./publish";
import { parseScheduleBody } from "./schedule";
import { createReview, loadJob, loadSnapshot, readAudit, REFRESH_PARTS, REVIEW_MINUTES, runningJob, startRefresh, startWrite, takeReview, type Actor, type RefreshPart, type WriteKind } from "./jobs";
import { oneTrustConfig, writesEnabled } from "./settings";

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

export function oneTrustRoutes(): express.Router {
  const r = express.Router();
  r.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });

  r.get("/status", async (req, res) => {
    const cfg = await oneTrustConfig();
    const snap = loadSnapshot();
    const u = userOf(req);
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
    });
  });

  const part = (name: RefreshPart, key: string) => (_req: express.Request, res: express.Response) => {
    const p = loadSnapshot()[name];
    res.json({ [key]: p?.rows ?? [], refreshedAt: p?.at || null, error: p?.error, errorAt: p?.errorAt });
  };
  r.get("/websites", part("websites", "websites"));
  r.get("/scripts", part("scripts", "scripts"));
  r.get("/unknown-cookies", part("cookies", "cookies"));

  r.get("/job", (_req, res) => res.json({ job: loadJob() }));

  r.post("/refresh", async (req, res) => {
    if (!mayRefresh(userOf(req))) return res.status(403).json({ error: "Only admins can refresh OneTrust data." });
    const parts = Array.isArray(req.body?.parts) ? req.body.parts.filter((p: unknown): p is RefreshPart => REFRESH_PARTS.includes(p as RefreshPart)) : [...REFRESH_PARTS];
    const cfg = await oneTrustConfig();
    if ("missing" in cfg) return res.status(503).json({ error: cfg.error, missing: cfg.missing });
    try { res.json({ job: await startRefresh(actorOf(req), parts) }); } catch (e) { fail(res, e); }
  });

  const write = (kind: WriteKind, parse: typeof parseScheduleBody | typeof parsePublishBody) => async (req: express.Request, res: express.Response) => {
    const u = userOf(req);
    if (!mayWrite(u)) return res.status(403).json({ error: NO_WRITE });
    const parsed = parse(req.body);
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    const input = parsed.value;
    const by = actorOf(req);
    if (input.dryRun) {
      const { review, requests } = createReview(kind, input, by);
      return res.json({
        dryRun: true, requests, outcomes: [], reviewId: review.id,
        expiresAt: new Date(Date.parse(review.createdAt) + REVIEW_MINUTES * 60_000).toISOString(),
        writes: writesEnabled(),
      });
    }
    if (!input.confirm) return res.status(400).json({ error: kind === "schedule" ? "Confirm the schedule before applying it." : "Confirm the publish before applying it." });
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
  r.post("/schedule", write("schedule", parseScheduleBody));
  r.post("/scripts/publish", write("publish", parsePublishBody));

  r.get("/audit", (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 1000);
    res.json({ entries: readAudit(limit) });
  });

  return r;
}
