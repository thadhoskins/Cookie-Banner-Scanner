// What both modules know about each site's OneTrust side, and the coverage report
// (docs/MERGE-PLAN.md §3.5, §3.6): sites online but not in OneTrust, sites that only redirect,
// sites whose page loads another OneTrust script, websites shared by several sites, websites
// removed from OneTrust, and onboarding in progress.
import { isOffline, loadHealth, type SiteHealth } from "../scanner/health";
import { liveness, type Liveness } from "../scanner/liveness";
import { newState } from "../scanner/newsites";
import { loadSites } from "../scanner/sites";
import { loadLatest } from "../scanner/store";
import type { Site, SiteScan } from "../scanner/types";
import { unknownPerWebsite } from "./decisions";
import { currentGroups, loadCategoryChanges, loadSnapshot, type Snapshot } from "./jobs";
import { joinSites, loadLinks, MATCH_LABEL, scriptIds, type JoinResult, type SiteLink } from "./join";
import { loadOnboarding, STATE_LABEL, type Onboarding } from "./onboarding";
import { needsMonthlySchedule } from "./schedule";
import { combinedPublishStatus, needsScriptPublish, publishNeedsReason } from "./scripts";

export interface SiteOneTrust {
  link?: SiteLink & { byLabel: string };
  /** The site's page loads a OneTrust script that isn't its website's. */
  scriptMismatch?: { scriptId: string; scriptWebsite?: string };
  removedFromOneTrust?: string;
  sharedWith?: string[];
  script?: { label: string; needsPublish: boolean; reason: string; productionAt: string | null };
  schedule?: { next: string | null; monthly: boolean; lastScanned: string | null };
  unknownCookies?: number;
  onboarding?: { state: Onboarding["state"]; label: string; error?: string; updatedAt: string; unknownLeft?: number; scriptReady: boolean };
  newState?: "checking" | "ready" | null;
  addedFromOneTrust?: boolean;
}

export interface Context {
  snap: Snapshot;
  join: JoinResult;
  onboarding: Record<string, Onboarding>;
  unknown: Record<string, { domainName: string; unknown: number; decided: number }>;
  changes: Record<string, string>;
}

export function oneTrustContext(sites: Site[] = loadSites(), scans: SiteScan[] = loadLatest()): Context {
  const snap = loadSnapshot();
  const join = joinSites(sites, snap.websites?.rows ?? [], scriptIds(scans), loadLinks(), { websitesAt: snap.websites?.at || null });
  let unknown: Context["unknown"] = {};
  try { unknown = unknownPerWebsite(currentGroups(snap)); } catch { /* no snapshot yet */ }
  return { snap, join, onboarding: loadOnboarding(), unknown, changes: loadCategoryChanges() };
}

export function siteOneTrust(site: Site, ctx: Context, h?: SiteHealth): SiteOneTrust {
  const out: SiteOneTrust = { newState: newState(site, h), ...(site.addedFrom ? { addedFromOneTrust: true } : {}) };
  const l = ctx.join.bySite[site.id];
  if (l) {
    out.link = { ...l, byLabel: MATCH_LABEL[l.by] };
    const shared = (ctx.join.byWebsite[l.domainId] ?? []).filter((x) => x !== site.id);
    if (shared.length) out.sharedWith = shared;
    const id = l.domainId.toLowerCase();
    const sr = ctx.snap.scripts?.rows.find((r) => r.domainId.toLowerCase() === id);
    if (sr) {
      const row = { ...sr, categoryChangedAt: ctx.changes[id] ?? null };
      out.script = { label: combinedPublishStatus(row).label, needsPublish: needsScriptPublish(row), reason: publishNeedsReason(row), productionAt: sr.production.publishDate };
    }
    const w = ctx.snap.websites?.rows.find((x) => x.domainId.toLowerCase() === id);
    if (w) out.schedule = { next: w.scheduledDateOfNextScan, monthly: !needsMonthlySchedule(w), lastScanned: w.lastScannedDate };
    out.unknownCookies = ctx.unknown[l.domainId]?.unknown ?? 0;
  }
  const mm = ctx.join.scriptMismatch.find((x) => x.siteId === site.id);
  if (mm) out.scriptMismatch = { scriptId: mm.scriptId, scriptWebsite: mm.scriptWebsite };
  const rm = ctx.join.removed.find((x) => x.siteId === site.id);
  if (rm) out.removedFromOneTrust = rm.domainId;
  const o = ctx.onboarding[site.id];
  if (o) out.onboarding = { state: o.state, label: STATE_LABEL[o.state], error: o.error, updatedAt: o.updatedAt, unknownLeft: o.unknownLeft, scriptReady: o.state === "script-ready" };
  return out;
}

// ---------------------------------------------------------------- the report

export interface CoverageRow {
  siteId: string;
  url: string;
  name: string;
  organization: string;
  owners: string[];
  liveness: Liveness;
  lastOnline: string | null;
  /** The consent banner the scanner found: none, another vendor's, or a OneTrust script not in this organization. */
  banner: string;
  redirectTo?: string;
  onboarding?: SiteOneTrust["onboarding"];
  newState?: "checking" | "ready" | null;
}

export interface Coverage {
  notInOneTrust: CoverageRow[];
  redirected: CoverageRow[];
  scriptMismatch: { siteId: string; name: string; domainName: string; scriptId: string; scriptWebsite?: string }[];
  shared: { domainId: string; domainName: string; sites: { siteId: string; name: string }[] }[];
  domainOnly: { siteId: string; name: string; domainName: string }[];
  removed: { siteId: string; name: string; domainId: string }[];
  onboarding: (Onboarding & { name: string })[];
  websites: number;
  sites: number;
  linked: number;
  /** When the OneTrust website list was loaded (the report is only as fresh as that). */
  websitesAt: string | null;
}

const bannerOf = (scans: SiteScan[]): string => {
  const latest = [...scans].sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
  const s = latest.find((x) => x.cmpVendor && x.cmpVendor !== "none") ?? latest[0];
  if (!s) return "Not scanned yet";
  if (s.cmpVendor === "onetrust") {
    const id = s.scenarios?.map((x) => x.cmp?.onetrust?.domainScriptId).find(Boolean);
    return id ? `OneTrust script not in this organization (${id})` : "OneTrust (no script id seen)";
  }
  return !s.cmpVendor || s.cmpVendor === "none" ? "None found" : `Another vendor's: ${s.cmpVendor}`;
};

export function coverageReport(sites: Site[] = loadSites(), scans: SiteScan[] = loadLatest(), health: Record<string, SiteHealth> = loadHealth()): Coverage {
  const ctx = oneTrustContext(sites, scans);
  const bySite = new Map<string, SiteScan[]>();
  for (const s of scans) bySite.set(s.siteId, [...(bySite.get(s.siteId) ?? []), s]);
  const byId = new Map(sites.map((s) => [s.id, s]));
  const nameOf = (id: string) => byId.get(id)?.name ?? id;
  const notInOneTrust: CoverageRow[] = [];
  const redirected: CoverageRow[] = [];
  for (const s of sites) {
    if (!s.trimbleOwned) continue;
    const l = ctx.join.bySite[s.id];
    if (l && l.by !== "domain") continue;
    if (ctx.onboarding[s.id]?.state === "script-ready") continue;
    const h = health[s.id];
    const results = bySite.get(s.id) ?? [];
    const live = liveness(results, h);
    if (live !== "live" && live !== "redirected") continue;
    if (h && isOffline(h)) continue;
    const lastScanOk = results.filter((r) => r.status !== "not-live").map((r) => r.finishedAt).sort().pop();
    const row: CoverageRow = {
      siteId: s.id, url: s.url, name: s.name, organization: s.businessUnit, owners: s.ownerNames, liveness: live,
      lastOnline: [h?.lastOkAt, lastScanOk].filter((x): x is string => !!x).sort().pop() ?? null,
      banner: bannerOf(results), newState: newState(s, h),
      redirectTo: results.find((r) => r.redirect?.to)?.redirect?.to,
      onboarding: ctx.onboarding[s.id] ? { state: ctx.onboarding[s.id].state, label: STATE_LABEL[ctx.onboarding[s.id].state], error: ctx.onboarding[s.id].error, updatedAt: ctx.onboarding[s.id].updatedAt, unknownLeft: ctx.onboarding[s.id].unknownLeft, scriptReady: false } : undefined,
    };
    (live === "redirected" ? redirected : notInOneTrust).push(row);
  }
  const websites = ctx.snap.websites?.rows ?? [];
  const wName = (id: string) => websites.find((w) => w.domainId === id)?.domainName ?? id;
  return {
    notInOneTrust: notInOneTrust.sort((a, b) => a.name.localeCompare(b.name)),
    redirected: redirected.sort((a, b) => a.name.localeCompare(b.name)),
    scriptMismatch: ctx.join.scriptMismatch.map((m) => ({ siteId: m.siteId, name: nameOf(m.siteId), domainName: wName(m.domainId), scriptId: m.scriptId, scriptWebsite: m.scriptWebsite })),
    shared: Object.entries(ctx.join.byWebsite).filter(([, ids]) => ids.length > 1).map(([domainId, ids]) => ({ domainId, domainName: wName(domainId), sites: ids.map((siteId) => ({ siteId, name: nameOf(siteId) })) })),
    domainOnly: Object.entries(ctx.join.bySite).filter(([, l]) => l.by === "domain").map(([siteId, l]) => ({ siteId, name: nameOf(siteId), domainName: l.domainName })),
    removed: ctx.join.removed.map((r) => ({ siteId: r.siteId, name: nameOf(r.siteId), domainId: r.domainId })),
    onboarding: Object.values(ctx.onboarding).map((o) => ({ ...o, name: nameOf(o.siteId) })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    websites: websites.length, sites: sites.length, linked: Object.keys(ctx.join.bySite).length,
    websitesAt: ctx.snap.websites?.at || null,
  };
}

const cell = (v: unknown) => { const t = String(v ?? ""); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };

export function coverageCsv(c: Coverage): string {
  const head = ["site", "url", "organization", "owners", "list", "last_confirmed_online", "banner_found", "redirects_to", "onboarding"];
  const rows = [
    ...c.notInOneTrust.map((r) => ({ r, list: "online, not in OneTrust" })),
    ...c.redirected.map((r) => ({ r, list: "redirects only" })),
  ].map(({ r, list }) => [r.name, r.url, r.organization, r.owners.join("; "), list, r.lastOnline ?? "", r.banner, r.redirectTo ?? "", r.onboarding?.label ?? ""].map(cell).join(","));
  return [head.join(","), ...rows].join("\n") + "\n";
}
