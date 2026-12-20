import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDomain } from "tldts";
import { SETTINGS } from "./config";
import type { Category } from "./types";

// ../kb next to the source; ./kb from the working directory when bundled into dist/.
const KB_DIR = [path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "kb"), path.resolve("kb")]
  .find((d) => fs.existsSync(path.join(d, "ocd-cookies.json"))) ?? path.resolve("kb");

// n name, w prefix match, c category, p platform, d domain text; ds description, r retention,
// o data controller (owner), u privacy page; why: the Privacy team's note (overrides only).
interface CookieEntry { n: string; w?: boolean; c: Category; p?: string; d?: string; ds?: string; r?: string; o?: string; u?: string; why?: string }
interface TrackerEntry { h: string; v: string; c: Category; loader?: boolean }

function load<T>(file: string): T {
  return JSON.parse(fs.readFileSync(path.join(KB_DIR, file), "utf8"));
}

const ocd = load<{ entries: CookieEntry[] }>("ocd-cookies.json").entries;
const overrides = load<{ cookies: CookieEntry[] }>("overrides.json").cookies;

// Registrable domains named in an entry's domain text, e.g. ".bing.com (3rd party) or .microsoft.com (3rd party)".
function entryDomains(d = ""): string[] {
  const out = new Set<string>();
  for (const m of d.toLowerCase().matchAll(/[a-z0-9\[\]-]+(?:\.[a-z0-9\[\]-]+)+/g)) {
    const dom = getDomain(m[0].replace(/\[[^\]]*\]/g, "x"));
    if (dom) out.add(dom);
  }
  return [...out];
}

interface Indexed extends CookieEntry { domains: string[] }

function index(entries: CookieEntry[]) {
  const exact = new Map<string, Indexed[]>();
  const prefix: Indexed[] = [];
  for (const e of entries) {
    const x = { ...e, domains: entryDomains(e.d) };
    if (e.w) prefix.push(x);
    else exact.set(e.n, [...(exact.get(e.n) ?? []), x]);
  }
  prefix.sort((a, b) => b.n.length - a.n.length); // longest prefix wins
  return { exact, prefix };
}
const OVR = index(overrides);
const OCD = index(ocd);

/**
 * Names too common to identify a vendor on their own. A database entry with one of these
 * names is used only when the cookie's domain is the vendor's domain. (For example, the
 * database's "token" is Adform's cookie on adform.net, not a site's own login token.)
 */
const GENERIC_NAMES = new Set([
  "session", "sessionid", "session_id", "sessid", "sid", "ssid", "token", "access_token", "refresh_token", "auth", "auth_token",
  "authtoken", "uid", "userid", "user_id", "user", "username", "id", "locale", "lang", "language", "country", "region", "currency",
  "csrf", "csrftoken", "csrf_token", "xsrf", "login", "logged_in", "cart", "test", "cookie", "cookies", "visitor", "visitorid",
  "visitor_id", "state", "tz", "timezone", "theme", "device", "deviceid", "device_id", "clientid", "client_id", "guest", "ref",
  "referrer", "source", "campaign", "consent", "preferences", "prefs", "settings", "tracking", "track", "abtest", "ab", "variant",
  "experiment", "s", "t", "v", "c", "ut", "lv", "tp",
]);
const genericName = (n: string) => n.length < 3 || GENERIC_NAMES.has(n.toLowerCase().replace(/^[_.-]+/, ""));
// Prefix entries shorter than 4 characters match too much ("_s" would match "_session"),
// unless they end in a separator, like "mp_".
const usablePrefix = (p: string) => p.length >= 4 || (p.length === 3 && /[_-]$/.test(p));

/**
 * How a category was found:
 * - reviewed: the Privacy team's overrides list.
 * - domain:   database entry whose vendor domain is the cookie's domain.
 * - name:     database entry matched on a distinctive name only.
 * - generic:  only a generic name matched; not used, so the cookie is unclassified.
 * - none:     not in the database.
 */
export type KbMatch = "reviewed" | "domain" | "name" | "generic" | "none";
export interface CookieClass { category: Category; platform?: string; source: "override" | "ocd" | "none"; match: KbMatch; hint?: string }

const NEEDS_CONSENT: Category[] = ["analytics", "marketing", "personalization"];

/** What the knowledge base says about a cookie, for people reading the Cookies page. */
export interface CookieDetails {
  /** The entry that matched, e.g. "_ga_" (prefix) or "_gid". */
  entry: string;
  wildcard: boolean;
  description?: string;
  retention?: string;
  owner?: string;
  privacyUrl?: string;
  vendorDomains?: string;
  /** The Privacy team's note, from kb/overrides.json. */
  reviewNote?: string;
}

const details = (e: Indexed, fromOverride: boolean): CookieDetails => {
  // An override without its own description borrows the database entry's text for the same name.
  const ocd = fromOverride ? (OCD.exact.get(e.n)?.[0] ?? OCD.prefix.find((x) => e.n.startsWith(x.n))) : undefined;
  return {
    entry: e.n, wildcard: !!e.w, description: e.ds ?? ocd?.ds ?? (fromOverride ? e.why : undefined), retention: e.r ?? ocd?.r,
    owner: e.o ?? ocd?.o, privacyUrl: e.u ?? ocd?.u, vendorDomains: e.d || ocd?.d || undefined, reviewNote: fromOverride ? e.why : undefined,
  };
};

/**
 * Categories the OneTrust admin group decided on the Unknown cookies page
 * (DATA_DIR/onetrust/cookie-decisions.json, written by onetrust/decisions.ts), so the Monitor's
 * checks give the same answer as OneTrust. A decision is for a name plus the vendor's domain, or
 * plus "first" for a site's own cookie.
 */
interface DecisionLite { name: string; domain: string; categoryId: string; status: string; vendor?: string }
let decisionCache: { mtime: number; file: string; byName: Map<string, DecisionLite[]> } | null = null;
function decisionsByName(): Map<string, DecisionLite[]> {
  const file = path.join(SETTINGS.dataDir, "onetrust", "cookie-decisions.json");
  let mtime = 0;
  try { mtime = fs.statSync(file).mtimeMs; } catch { return new Map(); }
  if (decisionCache && decisionCache.file === file && decisionCache.mtime === mtime) return decisionCache.byName;
  const byName = new Map<string, DecisionLite[]>();
  try {
    const all = (JSON.parse(fs.readFileSync(file, "utf8")).decisions ?? []) as DecisionLite[];
    for (const d of all) if (d.status === "decided" && d.name) byName.set(d.name, [...(byName.get(d.name) ?? []), d]);
  } catch { /* a torn or missing file: no decisions */ }
  decisionCache = { mtime, file, byName };
  return byName;
}
const DECIDED: Record<string, Category> = { C0001: "necessary", C0002: "analytics", C0003: "functional", C0004: "marketing", C0005: "marketing" };

function decided(name: string, cookieDomain: string): CookieClass | undefined {
  const list = decisionsByName().get(name);
  if (!list) return undefined;
  const dom = getDomain(cookieDomain.replace(/^\./, "")) ?? "";
  const d = list.find((x) => x.domain !== "first" && x.domain === dom) ?? list.find((x) => x.domain === "first");
  const category = d && DECIDED[d.categoryId];
  return category ? { category, platform: d!.vendor, source: "override", match: "reviewed", hint: "Decided by the OneTrust admin group" } : undefined;
}

/** opts.decisions: false leaves out the OneTrust admin group's decisions (the categorizer weighs those itself). */
export function classifyCookie(name: string, cookieDomain = "", opts: { decisions?: boolean } = {}): CookieClass {
  if (opts.decisions !== false) {
    const d = decided(name, cookieDomain);
    if (d && !OVR.exact.get(name) && !OVR.prefix.some((e) => name.startsWith(e.n))) return d;
  }
  return lookupCookie(name, cookieDomain).cls;
}

/** Category plus the matched entry's description, owner and retention (none when the match was too weak to use). */
export function cookieDetails(name: string, cookieDomain = ""): CookieDetails | undefined {
  return lookupCookie(name, cookieDomain).details;
}

function lookupCookie(name: string, cookieDomain: string): { cls: CookieClass; details?: CookieDetails } {
  const ov = OVR.exact.get(name)?.[0] ?? OVR.prefix.find((e) => name.startsWith(e.n));
  if (ov) return { cls: { category: ov.c, platform: ov.p, source: "override", match: "reviewed" }, details: details(ov, true) };

  const dom = getDomain(cookieDomain.replace(/^\./, "")) ?? "";
  const exact = OCD.exact.get(name) ?? [];
  const prefixes = OCD.prefix.filter((e) => name.startsWith(e.n));
  const onDomain = dom ? [...exact, ...prefixes].find((e) => e.domains.includes(dom)) : undefined;
  if (onDomain) return { cls: { category: onDomain.c, platform: onDomain.p, source: "ocd", match: "domain" }, details: details(onDomain, false) };

  const byName = exact[0] ?? prefixes.find((e) => usablePrefix(e.n));
  const fallback = byName ?? prefixes[0];
  if (!fallback) return { cls: { category: "unknown", source: "none", match: "none" } };
  const weak = !byName || (exact.length > 0 && genericName(name));
  // A weak match is still fine when it says the cookie needs no consent.
  if (weak && NEEDS_CONSENT.includes(fallback.c)) {
    const where = fallback.domains.length ? ` on ${fallback.domains.join(" or ")}` : "";
    return { cls: { category: "unknown", source: "none", match: "generic",
      hint: byName
        ? `Name also used by ${fallback.p ?? "a vendor"}${where} (${fallback.c}); too generic to classify from the name alone`
        : `Starts with "${fallback.n}" like ${fallback.p ?? "a vendor"} cookies${where} (${fallback.c}); too short a match to use` } };
  }
  return { cls: { category: fallback.c, platform: fallback.p, source: "ocd", match: weak ? "generic" : "name" }, details: weak ? undefined : details(fallback, false) };
}

/**
 * The knowledge-base wildcard entry a cookie name falls under, e.g. "_ga_" (Google Analytics) for
 * "_ga_ABC123XYZ". None when the name has its own entry for a different platform ("_gat_pro" is
 * Snapwidget's, not one of Google's "_gat*" cookies).
 */
export function kbFamily(name: string): { prefix: string; platform?: string } | undefined {
  const usable = (x: Indexed) => name.startsWith(x.n) && usablePrefix(x.n);
  const e = OVR.prefix.find(usable) ?? OCD.prefix.find(usable);
  if (!e) return undefined;
  const own = OVR.exact.get(name)?.[0] ?? OCD.exact.get(name)?.[0];
  if (own && own.p !== e.p) return undefined;
  return { prefix: e.n, platform: e.p };
}

const trackers: TrackerEntry[] = [
  ...load<{ trackers: TrackerEntry[] }>("trackers.json").trackers,
  // Extra entries for tests or local additions: "host=Vendor:category,..."
  ...(process.env.TRACKER_HOSTS_EXTRA || "").split(",").filter(Boolean).map((s) => {
    const [h, rest = ""] = s.split("=");
    const [v, c = "analytics"] = rest.split(":");
    return { h, v: v || h, c: c as Category };
  }),
].sort((a, b) => b.h.length - a.h.length);

export interface TrackerClass { vendor: string; category: Category; loader: boolean }

/** Classify a request URL as a known tracker, by host suffix (+ optional path prefix). */
export function classifyRequest(url: string): TrackerClass | undefined {
  let u: URL;
  try { u = new URL(url); } catch { return undefined; }
  const host = u.hostname.toLowerCase();
  for (const t of trackers) {
    const slash = t.h.indexOf("/");
    const th = slash >= 0 ? t.h.slice(0, slash) : t.h;
    const tp = slash >= 0 ? t.h.slice(slash) : "";
    if ((host === th || host.endsWith("." + th)) && (!tp || u.pathname.startsWith(tp))) {
      return { vendor: t.v, category: t.c, loader: !!t.loader };
    }
  }
  return undefined;
}

/** Map a OneTrust group (id + name) to a category. Group ids are customizable, so names are used too. */
export function categoryForOneTrustGroup(id: string, name = ""): Category {
  const n = name.toLowerCase();
  if (/strictly|necessary|essential|notwendig|erforderlich/.test(n)) return "necessary";
  if (/performance|analytic|statistic|leistung|statistik/.test(n)) return "analytics";
  if (/functional|funktional|preference|präferenz/.test(n)) return "functional";
  if (/target|advertis|marketing|social|werbung|sale|sell|share/.test(n)) return "marketing";
  if (/personali/.test(n)) return "personalization";
  switch (id) {
    case "C0001": return "necessary";
    case "C0002": return "analytics";
    case "C0003": return "functional";
    case "C0004": case "C0005": return "marketing";
    default: return "unknown";
  }
}

export const KB_STATS = { ocd: ocd.length, overrides: overrides.length, trackers: trackers.length };
