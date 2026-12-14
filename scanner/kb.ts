import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDomain } from "tldts";
import type { Category } from "./types";

// ../kb next to the source; ./kb from the working directory when bundled into dist/.
const KB_DIR = [path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "kb"), path.resolve("kb")]
  .find((d) => fs.existsSync(path.join(d, "ocd-cookies.json"))) ?? path.resolve("kb");

interface CookieEntry { n: string; w?: boolean; c: Category; p?: string; d?: string }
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

export function classifyCookie(name: string, cookieDomain = ""): CookieClass {
  const ov = OVR.exact.get(name)?.[0] ?? OVR.prefix.find((e) => name.startsWith(e.n));
  if (ov) return { category: ov.c, platform: ov.p, source: "override", match: "reviewed" };

  const dom = getDomain(cookieDomain.replace(/^\./, "")) ?? "";
  const exact = OCD.exact.get(name) ?? [];
  const prefixes = OCD.prefix.filter((e) => name.startsWith(e.n));
  const onDomain = dom ? [...exact, ...prefixes].find((e) => e.domains.includes(dom)) : undefined;
  if (onDomain) return { category: onDomain.c, platform: onDomain.p, source: "ocd", match: "domain" };

  const byName = exact[0] ?? prefixes.find((e) => usablePrefix(e.n));
  const fallback = byName ?? prefixes[0];
  if (!fallback) return { category: "unknown", source: "none", match: "none" };
  const weak = !byName || (exact.length > 0 && genericName(name));
  // A weak match is still fine when it says the cookie needs no consent.
  if (weak && NEEDS_CONSENT.includes(fallback.c)) {
    const where = fallback.domains.length ? ` on ${fallback.domains.join(" or ")}` : "";
    return { category: "unknown", source: "none", match: "generic",
      hint: byName
        ? `Name also used by ${fallback.p ?? "a vendor"}${where} (${fallback.c}); too generic to classify from the name alone`
        : `Starts with "${fallback.n}" like ${fallback.p ?? "a vendor"} cookies${where} (${fallback.c}); too short a match to use` };
  }
  return { category: fallback.c, platform: fallback.p, source: "ocd", match: weak ? "generic" : "name" };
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
