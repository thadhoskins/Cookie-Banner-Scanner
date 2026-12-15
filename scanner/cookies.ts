// Cookie inventory across all sites: one entry per cookie family (name pattern such as "_ga_*")
// or per exact name, with what the knowledge base and OneTrust say about it, where and when it
// was seen, and the findings that name it. Built from each site's latest scan per jurisdiction.
import { COOKIE_CHECKS, withConfidence } from "./checks";
import { cookieFamily } from "./cookiefamily";
import { cookieDetails, type CookieDetails } from "./kb";
import type { Category, Confidence, ScenarioId, Severity, Site, SiteScan } from "./types";

export type CookieGrouping = "pattern" | "name";

export interface CookieSiteUse {
  siteId: string;
  siteUrl: string;
  organization: string;
  /** Jurisdiction -> scenarios the cookie was seen in. */
  seen: Record<string, ScenarioId[]>;
  names: string[];
  /** OneTrust group the site's own config puts it in, with the group's name. */
  otGroup?: string;
  otDescription?: string;
}

export interface CookieFinding {
  checkId: string;
  severity: Severity;
  confidence: Confidence;
  siteId: string;
  siteUrl: string;
  jurisdiction: string;
  subject: string;
  message: string;
}

export interface CookieEntry {
  key: string; // pattern or name; also the link target (#/cookies/<key>)
  pattern: string;
  names: { name: string; sites: number }[];
  platform?: string;
  category: Category;
  /** Other categories some sightings had (for example a weak name match on one domain). */
  otherCategories: Category[];
  kb?: CookieDetails;
  kbMatch: string[];
  domains: string[];
  party: ("first" | "third")[];
  expiresDays: { min: number | null; max: number | null; session: boolean };
  sites: CookieSiteUse[];
  /** Number of sites where it was set before any choice (S0), after reject (S1), with GPC on (S3). */
  beforeChoice: number;
  afterReject: number;
  withGpc: number;
  oneTrustGroups: string[];
  oneTrustDescriptions: string[];
  findings: CookieFinding[];
  findingCounts: Record<string, number>;
}

export interface CookieInventory {
  grouping: CookieGrouping;
  entries: CookieEntry[];
  sitesScanned: number;
}

const most = <T,>(xs: T[]): T | undefined => {
  const n = new Map<T, number>();
  for (const x of xs) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
};

export function keyFor(name: string, platform: string | undefined, grouping: CookieGrouping): string {
  return grouping === "name" ? name : cookieFamily(name, platform).pattern;
}

interface Acc {
  key: string; pattern: string;
  names: Map<string, Set<string>>;
  platforms: string[]; categories: Category[]; matches: Set<string>;
  domains: Set<string>; party: Set<"first" | "third">;
  minDays: number | null; maxDays: number | null; session: boolean;
  sites: Map<string, CookieSiteUse>;
  s0: Set<string>; s1: Set<string>; s3: Set<string>;
  ot: Set<string>; otDesc: Set<string>;
  findings: CookieFinding[];
  sample: { name: string; domain: string };
}

export function buildCookieInventory(sites: Site[], latest: SiteScan[], grouping: CookieGrouping = "pattern"): CookieInventory {
  const siteById = new Map(sites.map((s) => [s.id, s]));
  const acc = new Map<string, Acc>();
  const get = (name: string, platform: string | undefined, domain: string) => {
    const key = keyFor(name, platform, grouping);
    let a = acc.get(key);
    if (!a) {
      a = { key, pattern: cookieFamily(name, platform).pattern, names: new Map(), platforms: [], categories: [], matches: new Set(), domains: new Set(), party: new Set(),
        minDays: null, maxDays: null, session: false, sites: new Map(), s0: new Set(), s1: new Set(), s3: new Set(), ot: new Set(), otDesc: new Set(), findings: [],
        sample: { name, domain } };
      acc.set(key, a);
    }
    return a;
  };
  const scannedSites = new Set<string>();
  for (const scan of latest) {
    const site = siteById.get(scan.siteId);
    if (!site) continue; // removed from the list
    scannedSites.add(scan.siteId);
    const ot = scan.scenarios.find((s) => s.cmp.onetrust?.cookieGroups)?.cmp.onetrust;
    for (const sc of scan.scenarios) {
      for (const c of sc.cookies) {
        const a = get(c.name, c.kbPlatform, c.domain);
        if (!a.names.has(c.name)) a.names.set(c.name, new Set());
        a.names.get(c.name)!.add(scan.siteId);
        if (c.kbPlatform) a.platforms.push(c.kbPlatform);
        a.categories.push(c.kbCategory);
        if (c.kbMatch) a.matches.add(c.kbMatch);
        a.domains.add(c.domain.replace(/^\./, ""));
        a.party.add(c.party);
        if (c.expiresDays === null) a.session = true;
        else { a.minDays = a.minDays === null ? c.expiresDays : Math.min(a.minDays, c.expiresDays); a.maxDays = a.maxDays === null ? c.expiresDays : Math.max(a.maxDays, c.expiresDays); }
        if (sc.scenario === "S0") a.s0.add(scan.siteId);
        if (sc.scenario === "S1" && c.setAfterAction) a.s1.add(scan.siteId);
        if (sc.scenario === "S3") a.s3.add(scan.siteId);
        let use = a.sites.get(scan.siteId);
        if (!use) { use = { siteId: scan.siteId, siteUrl: scan.siteUrl, organization: site.businessUnit, seen: {}, names: [] }; a.sites.set(scan.siteId, use); }
        const seen = (use.seen[scan.jurisdiction] ??= []);
        if (!seen.includes(sc.scenario)) seen.push(sc.scenario);
        if (!use.names.includes(c.name)) use.names.push(c.name);
        const group = c.otCategory ?? ot?.cookieGroups?.[c.name];
        if (group) {
          const label = `${group}${ot?.groupNames?.[group] ? ` (${ot.groupNames[group]})` : ""}`;
          use.otGroup = label; a.ot.add(label);
        }
        const d = ot?.cookieDescriptions?.[c.name];
        if (d) { use.otDescription = d; a.otDesc.add(d); }
      }
    }
    for (const f of scan.findings) {
      if (!COOKIE_CHECKS.has(f.checkId) || !f.subject || f.subject === "-") continue;
      const platform = typeof f.evidence?.kbPlatform === "string" ? f.evidence.kbPlatform : undefined;
      const a = acc.get(keyFor(f.subject, platform, grouping)) ?? get(f.subject, platform, String((f.evidence?.domains as string[] | undefined)?.[0] ?? ""));
      a.findings.push({ checkId: f.checkId, severity: f.severity, confidence: withConfidence(f).confidence!, siteId: scan.siteId, siteUrl: scan.siteUrl,
        jurisdiction: scan.jurisdiction, subject: f.subject, message: f.message });
    }
  }
  const entries: CookieEntry[] = [...acc.values()].map((a) => {
    const category: Category = most(a.categories.filter((c) => c !== "unknown")) ?? "unknown";
    const findingCounts: Record<string, number> = {};
    for (const f of a.findings) findingCounts[f.checkId] = (findingCounts[f.checkId] ?? 0) + 1;
    const platform = most(a.platforms) ?? cookieFamily(a.sample.name).platform;
    return {
      key: a.key, pattern: a.pattern,
      names: [...a.names.entries()].map(([name, s]) => ({ name, sites: s.size })).sort((x, y) => y.sites - x.sites || x.name.localeCompare(y.name)),
      platform, category, otherCategories: [...new Set(a.categories)].filter((c) => c !== category),
      kb: cookieDetails(a.sample.name, a.sample.domain) ?? cookieDetails(a.sample.name),
      kbMatch: [...a.matches], domains: [...a.domains].sort(), party: [...a.party].sort(),
      expiresDays: { min: a.minDays, max: a.maxDays, session: a.session },
      sites: [...a.sites.values()].sort((x, y) => x.siteUrl.localeCompare(y.siteUrl)),
      beforeChoice: a.s0.size, afterReject: a.s1.size, withGpc: a.s3.size,
      oneTrustGroups: [...a.ot].sort(), oneTrustDescriptions: [...a.otDesc].slice(0, 5),
      findings: a.findings, findingCounts,
    };
  }).sort((x, y) => y.sites.length - x.sites.length || x.key.localeCompare(y.key));
  return { grouping, entries, sitesScanned: scannedSites.size };
}
