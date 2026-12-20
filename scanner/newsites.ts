// Sites added from OneTrust start tagged "new" (docs/MERGE-PLAN.md §3.6). A new site gets no
// compliance scan until a reachability check has found it online. It is checked every other day,
// with the usual health rules: an online result flags it ready to scan, and the third failure in a
// row (DEAD_AFTER_FAILURES) marks it dead. The tag comes off after its first compliance scan, or
// when it is dead.
import type { SiteHealth } from "./health";
import { loadSites, saveSites } from "./sites";
import type { Site, SiteScan } from "./types";

export const NEW_TAG = "new";
/** Days between checks of a new site. */
export const NEW_CHECK_DAYS = 2;

export const isNew = (s: Pick<Site, "tags">) => !!s.tags?.includes(NEW_TAG);

/** checking: not found online yet · ready: found online, waiting for its first scan · null: not new (or dead). */
export function newState(s: Pick<Site, "tags">, h?: Pick<SiteHealth, "state" | "lastOkAt">): "checking" | "ready" | null {
  if (!isNew(s) || h?.state === "dead") return null;
  return h?.lastOkAt ? "ready" : "checking";
}

/** New sites not found online yet: passes leave them out. */
export function awaitingCheck(sites: Site[], health: Record<string, SiteHealth>): Set<string> {
  return new Set(sites.filter((s) => newState(s, health[s.id]) === "checking").map((s) => s.id));
}

/** New sites due for their every-other-day check: never checked, or last checked two or more days ago. */
export function dueForNewCheck(sites: Site[], health: Record<string, SiteHealth>, now = Date.now()): Site[] {
  // An hour's slack, so a daily job that runs a little earlier each day still checks every other day.
  const gap = NEW_CHECK_DAYS * 86_400_000 - 3_600_000;
  return sites.filter((s) => {
    if (newState(s, health[s.id]) !== "checking" || !s.trimbleOwned) return false;
    const last = [...(health[s.id]?.events ?? [])].reverse().find((e) => e.source === "check" || e.source === "scan");
    return !last || now - Date.parse(last.at) >= gap;
  });
}

const untag = (s: Site): Site => {
  const tags = (s.tags ?? []).filter((t) => t !== NEW_TAG);
  const { tags: _t, ...rest } = s;
  return tags.length ? { ...rest, tags } : rest;
};

/** After a compliance scan (not a skipped one): the site is no longer new. */
export function afterScan(scan: Pick<SiteScan, "siteId" | "quickCheck" | "status">) {
  if (scan.quickCheck || scan.status === "not-live" || scan.status === "redirected") return;
  const sites = loadSites();
  const i = sites.findIndex((s) => s.id === scan.siteId);
  if (i < 0 || !isNew(sites[i])) return;
  sites[i] = untag(sites[i]);
  saveSites(sites);
}

/** Take the tag off new sites that are dead. Returns how many. */
export function untagDead(health: Record<string, SiteHealth>): number {
  const sites = loadSites();
  let n = 0;
  const out = sites.map((s) => (isNew(s) && health[s.id]?.state === "dead" ? (n++, untag(s)) : s));
  if (n) saveSites(out);
  return n;
}
