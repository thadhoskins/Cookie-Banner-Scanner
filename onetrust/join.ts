// Joining the site inventory and OneTrust's websites (docs/MERGE-PLAN.md §3.5, §3.6).
//
// A site matches a website, in this order:
//   manual      set or corrected by a OneTrust admin on the site page (also "no website")
//   onboarding  the website the app created for it (onboarding.ts)
//   script      its page loads the OneTrust script whose id is the website's id
//   host        the website's domain name is the site's host
//   www         the website is the site's www/apex twin
//   domain      the website is the apex (or www) of the site's registrable domain, and nothing
//               closer matched: listed as "check", since the website may not cover the site
// One website may cover several sites. Every OneTrust refresh adds the websites that match no
// site as new sites (tagged "new", source OneTrust), through the importer's merge; it never deletes.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDomain } from "tldts";
import { SETTINGS } from "../scanner/config";
import { NEW_TAG } from "../scanner/newsites";
import { loadSites, parseSitesCsv, planImport, readRemovedList, recordImport, saveSites } from "../scanner/sites";
import type { Site, SiteScan } from "../scanner/types";
import type { Website } from "./client";

export type MatchBy = "manual" | "onboarding" | "script" | "host" | "www" | "domain";
export const MATCH_LABEL: Record<MatchBy, string> = {
  manual: "set by hand", onboarding: "created by onboarding", script: "by the OneTrust script its page loads", host: "by host name", www: "by its www/apex twin",
  domain: "by registrable domain only (check)",
};

export interface SiteLink {
  domainId: string;
  domainName: string;
  orgName: string;
  externalOrgId: string;
  by: MatchBy;
}

/** A link set by hand (domainId null: "this site has no OneTrust website"), or by onboarding. */
export interface ManualLink { domainId: string | null; by: string; at: string; kind?: "manual" | "onboarding" }

export interface JoinResult {
  bySite: Record<string, SiteLink>;
  /** domainId → the sites it covers. */
  byWebsite: Record<string, string[]>;
  /** Websites no site matches. */
  unmatched: Website[];
  /** Sites whose page loads a OneTrust script other than the website matched to them. */
  scriptMismatch: { siteId: string; domainId: string; scriptId: string; scriptWebsite?: string }[];
  /** Sites linked (by hand or added from OneTrust) to a website that is no longer in OneTrust. */
  removed: { siteId: string; domainId: string }[];
}

const bare = (h: string) => h.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "").replace(/\.$/, "");
const twin = (h: string) => (h.startsWith("www.") ? h.slice(4) : `www.${h}`);

/** The OneTrust script id a site's latest scans saw (domainScriptId, without "-test"). */
export function scriptIds(scans: SiteScan[]): Map<string, string> {
  const out = new Map<string, { id: string; at: string }>();
  for (const s of scans) {
    const id = s.scenarios?.find((x) => x.scenario === "S0")?.cmp?.onetrust?.domainScriptId ?? s.scenarios?.map((x) => x.cmp?.onetrust?.domainScriptId).find(Boolean);
    if (!id) continue;
    const prev = out.get(s.siteId);
    if (!prev || prev.at < s.finishedAt) out.set(s.siteId, { id: id.replace(/-test$/i, "").toLowerCase(), at: s.finishedAt });
  }
  return new Map([...out].map(([k, v]) => [k, v.id]));
}

/**
 * opts.websitesAt: when the website list was loaded. A website onboarding created after that is
 * not in the list yet: its link still counts (as "onboarding"), not as removed from OneTrust.
 */
export function joinSites(sites: Site[], websites: Website[], scripts: Map<string, string> = new Map(), manual: Record<string, ManualLink> = {}, opts: { websitesAt?: string | null } = {}): JoinResult {
  const byId = new Map(websites.map((w) => [w.domainId.toLowerCase(), w]));
  const byHost = new Map<string, Website>();
  for (const w of websites) { const h = bare(w.domainName); if (!byHost.has(h)) byHost.set(h, w); }
  const link = (w: Website, by: MatchBy): SiteLink => ({ domainId: w.domainId, domainName: w.domainName, orgName: w.orgName, externalOrgId: w.externalOrgId, by });
  const r: JoinResult = { bySite: {}, byWebsite: {}, unmatched: [], scriptMismatch: [], removed: [] };

  for (const s of sites) {
    const host = bare(s.host.split(":")[0]);
    const m = manual[s.id];
    let l: SiteLink | undefined;
    if (m) {
      if (m.domainId) {
        const w = byId.get(m.domainId.toLowerCase());
        if (w) l = link(w, m.kind === "onboarding" ? "onboarding" : "manual");
        else if (m.kind === "onboarding" && (!opts.websitesAt || m.at > opts.websitesAt)) l = { domainId: m.domainId, domainName: s.host, orgName: "", externalOrgId: "", by: "onboarding" };
        else r.removed.push({ siteId: s.id, domainId: m.domainId });
      }
      if (!l && m.domainId === null) continue; // "no OneTrust website", set by hand
    }
    const sid = scripts.get(s.id);
    if (!l && sid && byId.get(sid)) l = link(byId.get(sid)!, "script");
    // A path-scoped site (host/docs/) is covered by its host's website too.
    if (!l && byHost.get(host)) l = link(byHost.get(host)!, "host");
    if (!l && byHost.get(twin(host))) l = link(byHost.get(twin(host))!, "www");
    if (!l) {
      const dom = getDomain(host) ?? "";
      const w = dom && dom !== host && twin(host) !== dom ? byHost.get(dom) ?? byHost.get(`www.${dom}`) : undefined;
      if (w) l = link(w, "domain");
    }
    if (s.addedFrom?.source === "onetrust" && !byId.has(s.addedFrom.domainId.toLowerCase()) && !r.removed.some((x) => x.siteId === s.id)) {
      r.removed.push({ siteId: s.id, domainId: s.addedFrom.domainId });
    }
    if (!l) continue;
    r.bySite[s.id] = l;
    (r.byWebsite[l.domainId] ??= []).push(s.id);
    if (sid && sid !== l.domainId.toLowerCase()) r.scriptMismatch.push({ siteId: s.id, domainId: l.domainId, scriptId: sid, scriptWebsite: byId.get(sid)?.domainName });
  }
  // A website counts as matched only by a link that names it (not by "domain", which is a guess).
  const covered = new Set(Object.values(r.bySite).filter((l) => l.by !== "domain").map((l) => l.domainId));
  r.unmatched = websites.filter((w) => !covered.has(w.domainId));
  return r;
}

// ---------------------------------------------------------------- manual links

const linksFile = () => path.join(SETTINGS.dataDir, "onetrust", "links.json");
export function loadLinks(): Record<string, ManualLink> {
  try { return JSON.parse(fs.readFileSync(linksFile(), "utf8")); } catch { return {}; }
}
export function setLink(siteId: string, l: ManualLink | null) {
  const all = loadLinks();
  if (l) all[siteId] = l; else delete all[siteId];
  const p = linksFile();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 1));
  fs.renameSync(tmp, p);
}

// ---------------------------------------------------------------- OneTrust → site inventory

const cell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/**
 * Add the OneTrust websites that match no site to the inventory: company sites, tagged "new",
 * organization from OneTrust, through the importer's merge (no duplicates, nothing removed).
 * Websites matched only "by registrable domain" are added too: the guess is not a match.
 */
export function syncFromOneTrust(websites: Website[], opts: { by?: string; scans?: SiteScan[]; now?: string } = {}): { added: string[]; linked: number } {
  const sites = loadSites();
  const join = joinSites(sites, websites, scriptIds(opts.scans ?? []), loadLinks(), { websitesAt: opts.now ?? new Date().toISOString() });
  const existing = new Set(sites.map((s) => s.id));
  const toAdd = join.unmatched.filter((w) => bare(w.domainName).includes("."));
  if (!toAdd.length) return { added: [], linked: Object.keys(join.bySite).length };
  const csv = ["url,name,organization,trimble_owned", ...toAdd.map((w) => [`https://${bare(w.domainName)}/`, bare(w.domainName), w.orgName || "", "yes"].map(cell).join(","))].join("\n");
  const { sites: incoming, given } = parseSitesCsv(csv, readRemovedList());
  const at = opts.now ?? new Date().toISOString();
  const fresh = incoming.filter((s) => !existing.has(s.id)).map((s) => {
    const w = toAdd.find((x) => bare(x.domainName) === s.host)!;
    return { ...s, tags: [NEW_TAG], addedFrom: { source: "onetrust" as const, domainId: w.domainId, at } };
  });
  if (!fresh.length) return { added: [], linked: Object.keys(join.bySite).length };
  const plan = planImport(sites, fresh, given, "merge");
  saveSites(plan.sites);
  recordImport({ source: "onetrust", mode: "merge", added: plan.added.length, updated: 0, removed: 0, by: opts.by, note: "Websites in OneTrust that matched no site", sites: plan.added }, at);
  return { added: plan.added, linked: Object.keys(join.bySite).length };
}
