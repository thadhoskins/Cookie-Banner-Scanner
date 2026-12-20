// Server-side filtering, sorting and paging for the dashboard's long lists, so the browser
// only loads the rows on the page it shows. Pure functions: the routes in server.ts build
// the full rows and pass the request's query string here.
import type { CookieEntry } from "./cookies";
import { REACH_TAGS, type ReachGroup, type UnreachableRow } from "./reachability";
import type { Site } from "./types";

export type Query = Record<string, unknown>;

/** Rows per page the dashboard offers. 0 means all rows. */
export const PAGE_SIZES = [25, 50, 100, 250, 0];
export const DEFAULT_PAGE_SIZE = 50;

export interface Page<T> { rows: T[]; total: number; page: number; size: number; pages: number }

const str = (q: Query, k: string) => (typeof q[k] === "string" ? (q[k] as string) : "");
const list = (q: Query, k: string) => str(q, k).split(",").map((x) => x.trim()).filter(Boolean);

/** Text in natural order (site2 before site10), numbers by value. */
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
export const cmpVal = (a: string | number, b: string | number) =>
  typeof a === "string" && typeof b === "string" ? natural.compare(a, b) : a < b ? -1 : a > b ? 1 : 0;
const byKey = <T>(value: (r: T) => string | number, tie: (r: T) => string, dir: number) =>
  (a: T, b: T) => (cmpVal(value(a), value(b)) || natural.compare(tie(a), tie(b))) * dir;

/** The sort column and direction: ?sort=<column>&dir=1|-1. */
export function sortOf(q: Query, fallback: string): [string, number] {
  return [str(q, "sort") || fallback, str(q, "dir") === "-1" ? -1 : 1];
}

/** A request asks for a page when it names one (?page=, ?size=). Without them, routes keep their old full answer. */
export const wantsPage = (q: Query) => q.page !== undefined || q.size !== undefined;

/**
 * One page of rows. `focus` picks the page that holds a given row (a link to one cookie),
 * and wins over ?page=. A page past the end is clamped to the last page.
 */
export function paginate<T>(rows: T[], q: Query, focus?: (r: T) => boolean, defaultSize = DEFAULT_PAGE_SIZE): Page<T> {
  const asked = Number(q.size);
  const size = q.size !== undefined && q.size !== "" && PAGE_SIZES.includes(asked) ? asked : defaultSize;
  const pages = size ? Math.max(1, Math.ceil(rows.length / size)) : 1;
  let page = Math.min(Math.max(0, Math.floor(Number(q.page) || 0)), pages - 1);
  if (focus && size) {
    const i = rows.findIndex(focus);
    if (i >= 0) page = Math.floor(i / size);
  }
  return { rows: size ? rows.slice(page * size, page * size + size) : rows, total: rows.length, page, size, pages };
}

const uniqueSorted = (xs: (string | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x))].sort(natural.compare);
const has = (text: string, needle: string) => !needle || text.toLowerCase().includes(needle);

// ---------------------------------------------------------------- sites (Sites tab)

export const STATUS_ORDER = ["non-compliant", "at-risk", "needs-review", "compliant", "not-testable", "unknown", "redirected", "not-live", "reference"];

interface Result { status: string; statusConfirmed?: string; counts: Record<string, number>; countsConfirmed?: Record<string, number>; finishedAt: string; cmpVendor: string }
type HealthLike = { state: string; failures: number };
/** What the Sites tab's OneTrust filter (?ot=) looks at: the row's `ot` from onetrust/coverage.ts. */
interface OneTrustLike {
  link?: { by: string };
  script?: { needsPublish: boolean };
  onboarding?: { state: string };
  newState?: "checking" | "ready" | null;
  unknownCookies?: number;
}
export interface SiteRow { site: Site; results: Record<string, Result>; health?: HealthLike; liveness?: string; ot?: OneTrustLike }

/** ?ot= on the Sites tab. "not-in-onetrust": no OneTrust website of its own (none, or only one for its domain). */
export const OT_FILTERS: Record<string, { label: string; keep: (o: OneTrustLike | undefined) => boolean }> = {
  "linked": { label: "In OneTrust", keep: (o) => !!o?.link && o.link.by !== "domain" },
  "not-in-onetrust": { label: "Not in OneTrust", keep: (o) => !o?.link || o.link.by === "domain" },
  "needs-publish": { label: "Script needs publishing", keep: (o) => !!o?.script?.needsPublish },
  "unknown-cookies": { label: "Has unknown cookies", keep: (o) => (o?.unknownCookies ?? 0) > 0 },
  "onboarding": { label: "Onboarding", keep: (o) => !!o?.onboarding && o.onboarding.state !== "script-ready" },
  "new": { label: "New (from OneTrust)", keep: (o) => !!o?.newState },
  "new-checking": { label: "New, not found online yet", keep: (o) => o?.newState === "checking" },
  "new-ready": { label: "New, online", keep: (o) => o?.newState === "ready" },
};

/**
 * The Sites tab's ?online=: live (the default: the latest scan or check found a working page of
 * the site's own) | not-live (only redirects, down, or not checked yet) | online (not offline) | offline | all.
 */
const siteViewFilter = (q: Query, after: number) => {
  const want = str(q, "online") || "live";
  const on = onlineFilter({ online: want === "live" || want === "not-live" ? "all" : want }, after);
  return {
    off: on.off,
    keep: (r: SiteRow) => want === "live" ? r.liveness === "live" && !on.off(r.health) : want === "not-live" ? r.liveness !== "live" || on.off(r.health) : on.keep(r.health),
  };
};

/** ?online=online (the default) | offline | all. Offline: `failures` in a row, or dead. */
const onlineFilter = (q: Query, after: number) => {
  const want = str(q, "online") || "online";
  const off = (h?: HealthLike) => !!h && (h.state === "dead" || h.failures >= after);
  return { off, keep: (h?: HealthLike) => want === "all" || (want === "offline") === off(h) };
};

/**
 * ?q= search, ?bu= organization, ?env=, ?cmp=, ?st= status (or "not-scanned") with ?stJ= jurisdiction,
 * ?online=live|not-live|online|offline|all (live sites only by default), ?ot= OneTrust view (OT_FILTERS), ?mode=confirmed for confirmed-only status, ?sort=&dir=.
 */
export function querySites<T extends SiteRow>(rows: T[], q: Query, jurisdictions: { id: string; regime: string }[], offlineAfter = 3) {
  const online = siteViewFilter(q, offlineAfter);
  const ot = OT_FILTERS[str(q, "ot")];
  const confirmed = str(q, "mode") === "confirmed";
  const shown = (x?: Result) => (x ? (confirmed ? x.statusConfirmed ?? x.status : x.status) : undefined);
  const scored = jurisdictions.filter((j) => j.regime !== "reference").map((j) => j.id);
  const worst = (r: T) => {
    const ss = Object.values(r.results).filter((x) => x.status !== "reference").map((x) => STATUS_ORDER.indexOf(shown(x)!));
    return ss.length ? Math.min(...ss) : 99;
  };
  const sevCount = (r: T, s: string) => scored.reduce((n, j) => { const x = r.results[j]; return n + ((confirmed ? x?.countsConfirmed ?? x?.counts : x?.counts)?.[s] ?? 0); }, 0);
  const needle = str(q, "q").trim().toLowerCase();
  const [bu, env, cmp, st, stJ] = ["bu", "env", "cmp", "st", "stJ"].map((k) => str(q, k));
  const js = stJ ? [stJ] : jurisdictions.map((j) => j.id);
  const filtered = rows.filter((r) => {
    if (!online.keep(r)) return false;
    if (ot && !ot.keep(r.ot)) return false;
    if (!has(`${r.site.url} ${r.site.name} ${r.site.businessUnit} ${r.site.ownerNames.join(" ")}`, needle)) return false;
    if (bu && r.site.businessUnit !== bu) return false;
    if (env && r.site.environment !== env) return false;
    if (cmp && !Object.values(r.results).some((x) => x.cmpVendor === cmp)) return false;
    if (st && (st === "not-scanned" ? !js.some((j) => !r.results[j]) : !js.some((j) => shown(r.results[j]) === st))) return false;
    return true;
  });
  const [k, d] = sortOf(q, "worst");
  const v = (r: T): string | number => k === "site" ? r.site.name : k === "bu" ? r.site.businessUnit : k === "env" ? r.site.environment
    : k === "cmp" ? (Object.values(r.results)[0]?.cmpVendor ?? "") : k === "high" ? -sevCount(r, "high") : k === "medium" ? -sevCount(r, "medium")
    : k === "worst" ? worst(r) : k === "last" ? -Math.max(0, ...Object.values(r.results).map((x) => Date.parse(x.finishedAt)))
    : STATUS_ORDER.indexOf(shown(r.results[k]) ?? "zz") >>> 0;
  filtered.sort(byKey(v, (r) => r.site.name, d));
  return {
    filtered,
    facets: {
      all: rows.length,
      offline: rows.filter((r) => online.off(r.health)).length,
      live: rows.filter((r) => r.liveness === "live" && !online.off(r.health)).length,
      ot: Object.fromEntries(Object.entries(OT_FILTERS).map(([k, f]) => [k, rows.filter((r) => f.keep(r.ot)).length])),
      organizations: uniqueSorted(rows.map((r) => r.site.businessUnit)),
      cmps: uniqueSorted(rows.flatMap((r) => Object.values(r.results).map((x) => x.cmpVendor))),
    },
  };
}

// ---------------------------------------------------------------- site list (Site list tab)

/**
 * ?q= search over URL, name, organization, owners and environment; ?online=online|offline|all
 * (offline sites are hidden by default). The list keeps its stored order.
 */
export function querySiteList(sites: Site[], q: Query, health: Record<string, HealthLike> = {}, offlineAfter = 3) {
  const needle = str(q, "q").trim().toLowerCase();
  const online = onlineFilter(q, offlineAfter);
  return {
    filtered: sites.filter((s) => online.keep(health[s.id]) && has(`${s.url} ${s.name} ${s.businessUnit} ${s.ownerNames.join(" ")} ${s.environment}`, needle)),
    facets: { all: sites.length, offline: sites.filter((s) => online.off(health[s.id])).length },
  };
}

// ---------------------------------------------------------------- unreachable

const GROUP_ORDER: ReachGroup[] = ["dead", "offline", "blocked", "list", "other"];

/**
 * ?q=, ?tags=a,b with ?match=any|all, ?group=, ?org=, ?loc= (failed in), ?src= (scan|list|inventory),
 * ?hs= (active|failing|dead), ?sort=&dir=.
 */
export function queryUnreachable(rows: UnreachableRow[], q: Query) {
  const needle = str(q, "q").trim().toLowerCase();
  const tags = list(q, "tags");
  const all = str(q, "match") === "all";
  const [group, org, loc, src, hs] = ["group", "org", "loc", "src", "hs"].map((k) => str(q, k));
  const filtered = rows.filter((r) => {
    if (!has(`${r.url} ${r.name} ${r.organization} ${r.owners.join(" ")} ${r.reason} ${r.tags.map((t) => REACH_TAGS[t]?.label ?? t).join(" ")}`, needle)) return false;
    if (group && !r.groups.includes(group as ReachGroup)) return false;
    if (tags.length && !(all ? tags.every((t) => r.tags.includes(t as never)) : tags.some((t) => r.tags.includes(t as never)))) return false;
    if (org && r.organization !== org) return false;
    if (src && r.source !== src) return false;
    if (hs && (r.source !== "scan" || (r.health?.state ?? "active") !== hs)) return false;
    if (loc && !r.locations.some((l) => l.jurisdiction === loc && !l.reachable)) return false;
    return true;
  });
  const [k, d] = sortOf(q, "group");
  const v = (r: UnreachableRow): string | number => k === "site" ? (r.url || r.name) : k === "org" ? (r.organization || "~") : k === "tags" ? -r.tags.length
    : k === "last" ? -Date.parse(r.lastChecked ?? "1970")
    : k === "failures" ? -((r.health?.failures ?? 0) * 1000 + (r.health?.failedTotal ?? 0))
    : k === "health" ? ({ dead: 0, failing: 1, active: 2 }[r.health?.state ?? "active"] * 100 - (r.health?.failures ?? 0))
    : Math.min(...r.groups.map((g) => GROUP_ORDER.indexOf(g)));
  filtered.sort(byKey(v, (r) => r.url || r.name, d));
  const tagCounts: Record<string, number> = {};
  const groupCounts: Record<string, number> = {};
  for (const r of rows) {
    for (const t of r.tags) tagCounts[t] = (tagCounts[t] ?? 0) + 1;
    for (const g of r.groups) groupCounts[g] = (groupCounts[g] ?? 0) + 1;
  }
  return {
    filtered,
    facets: { all: rows.length, dead: rows.filter((r) => r.health?.state === "dead").length, organizations: uniqueSorted(rows.map((r) => r.organization)), tagCounts, groupCounts },
  };
}

// ---------------------------------------------------------------- cookies

/**
 * ?q=, ?cat=, ?plat= ("-" for unknown), ?party=, ?when=before|reject|gpc, ?fnd=any|none|<check id>,
 * ?org=, ?jur= (seen in), ?sort=&dir=.
 */
export function queryCookies(entries: CookieEntry[], q: Query) {
  const needle = str(q, "q").trim().toLowerCase();
  const [cat, plat, party, when, fnd, org, jur] = ["cat", "plat", "party", "when", "fnd", "org", "jur"].map((k) => str(q, k));
  const filtered = entries.filter((r) => {
    if (needle && !has(`${r.key} ${r.names.map((n) => n.name).join(" ")} ${r.platform ?? ""} ${r.kb?.owner ?? ""} ${r.kb?.description ?? ""} ${r.oneTrustDescriptions.join(" ")} ${r.domains.join(" ")} ${r.sites.map((s) => s.siteUrl).join(" ")}`, needle)) return false;
    if (cat && r.category !== cat) return false;
    if (plat && (plat === "-" ? !!r.platform : r.platform !== plat)) return false;
    if (party && !r.party.includes(party as never)) return false;
    if (when === "before" && !r.beforeChoice) return false;
    if (when === "reject" && !r.afterReject) return false;
    if (when === "gpc" && !r.withGpc) return false;
    if (fnd === "any" && !r.findings.length) return false;
    if (fnd === "none" && r.findings.length) return false;
    if (fnd && fnd !== "any" && fnd !== "none" && !r.findingCounts[fnd]) return false;
    if (org && !r.sites.some((s) => s.organization === org)) return false;
    if (jur && !r.sites.some((s) => s.seen[jur])) return false;
    return true;
  });
  const [k, d] = sortOf(q, "sites");
  const v = (r: CookieEntry): string | number => k === "name" ? r.key : k === "platform" ? (r.platform ?? "~") : k === "category" ? r.category
    : k === "before" ? -r.beforeChoice : k === "findings" ? -r.findings.length : k === "life" ? -(r.expiresDays.max ?? -1) : -r.sites.length;
  filtered.sort(byKey(v, (r) => r.key, d));
  return {
    filtered,
    facets: {
      all: entries.length,
      names: entries.reduce((n, r) => n + r.names.length, 0),
      platforms: uniqueSorted(entries.map((r) => r.platform)),
      organizations: uniqueSorted(entries.flatMap((r) => r.sites.map((s) => s.organization))),
      checkIds: [...new Set(entries.flatMap((r) => Object.keys(r.findingCounts)))].sort(),
    },
  };
}

// ---------------------------------------------------------------- issues

export interface FlatFinding {
  siteId: string; siteUrl: string; businessUnit: string; jurisdiction: string; checkId: string; severity: string;
  subject: string; confidence: string; counted: boolean; cookie?: { pattern: string; platform?: string };
}

const SEV_ORDER = ["critical", "high", "medium", "low", "info"];

/** ?jf=scored|""|<jurisdiction>, ?sev=, ?bu=, ?conf=counted|confirmed|likely|check, ?info=1 to include scan status. */
function filterFindings<T extends FlatFinding>(findings: T[], q: Query, scoredIds: string[]) {
  const jf = q.jf === undefined ? "scored" : str(q, "jf");
  const [sev, bu, conf] = ["sev", "bu", "conf"].map((k) => str(q, k));
  const info = str(q, "info") === "1";
  return findings.filter((f) => (jf === "scored" ? scoredIds.includes(f.jurisdiction) : jf === "" || f.jurisdiction === jf)
    && (!sev || f.severity === sev) && (!bu || f.businessUnit === bu) && (info || f.severity !== "info")
    && (!conf || (conf === "counted" ? f.counted : f.confidence === conf)));
}

/** ?cg=pattern|platform|name: how cookie findings group (similar names, platform, exact name). */
const groupKey = (q: Query) => {
  const cg = str(q, "cg");
  return (f: FlatFinding) => !f.cookie || cg === "name" ? f.subject : cg === "platform" ? f.cookie.platform || f.cookie.pattern : f.cookie.pattern;
};

/** One line per check: how many sites and findings, worst severity first, then most sites. */
export function issueSummary<T extends FlatFinding>(findings: T[], q: Query, scoredIds: string[]) {
  const list = filterFindings(findings, q, scoredIds);
  const key = groupKey(q);
  const groups = new Map<string, T[]>();
  for (const f of list) groups.set(f.checkId, [...(groups.get(f.checkId) ?? []), f]);
  const rows = [...groups.entries()].map(([id, l]) => {
    const isCookie = l.some((f) => f.cookie);
    return {
      id, sites: new Set(l.map((x) => x.siteId)).size, findings: l.length, isCookie,
      sev: Math.min(...l.map((f) => SEV_ORDER.indexOf(f.severity))),
      subjects: new Set(l.map(key)).size, names: new Set(l.map((f) => f.subject)).size,
    };
  }).sort((a, b) => a.sev - b.sev || b.sites - a.sites);
  return { rows, facets: { organizations: uniqueSorted(findings.map((f) => f.businessUnit)) } };
}

/** The subjects under one check (a cookie, a cookie group, a link…), most sites first, each with where it was found. */
export function issueRows<T extends FlatFinding>(findings: T[], checkId: string, q: Query, scoredIds: string[]) {
  const key = groupKey(q);
  const bySubject = new Map<string, T[]>();
  for (const f of filterFindings(findings, q, scoredIds)) if (f.checkId === checkId) bySubject.set(key(f), [...(bySubject.get(key(f)) ?? []), f]);
  const sitesOf = (fs: T[]) => new Set(fs.map((x) => x.siteId)).size;
  return [...bySubject.entries()].map(([subject, fs]) => {
    // One entry per site and location, however many cookie names it had in this group.
    const where = new Map<string, T[]>();
    for (const f of fs) where.set(`${f.siteId}|${f.jurisdiction}`, [...(where.get(`${f.siteId}|${f.jurisdiction}`) ?? []), f]);
    return {
      subject, sites: sitesOf(fs), cookiePattern: fs[0].cookie?.pattern,
      names: [...new Set(fs.map((f) => f.subject))],
      patterns: [...new Set(fs.map((f) => f.cookie?.pattern).filter(Boolean) as string[])],
      platform: fs.find((f) => f.cookie?.platform)?.cookie?.platform,
      where: [...where.values()].map((w) => ({ siteId: w[0].siteId, siteUrl: w[0].siteUrl, jurisdiction: w[0].jurisdiction, severity: w[0].severity, confidence: w[0].confidence, names: [...new Set(w.map((x) => x.subject))] })),
    };
  }).sort((a, b) => b.sites - a.sites || natural.compare(a.subject, b.subject));
}
