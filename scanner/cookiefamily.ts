// Cookie families: one name pattern for cookies that differ only by an ID, so reports can show
// "_ga_* on 40 sites" instead of 40 rows like "_ga_ABC123XYZ", "_ga_Q7W8E9R0T1", ...
// The pattern comes from the knowledge base's wildcard entries where there is one, otherwise
// from replacing ID-like parts of the name (numbers, hashes, tag IDs) with "*".
import { classifyCookie, kbFamily } from "./kb";

export interface CookieFamily {
  /** Name pattern, e.g. "_ga_*". Equal to the name when nothing in it looks like an ID. */
  pattern: string;
  /** Vendor or platform, e.g. "Google Analytics", when the knowledge base knows it. */
  platform?: string;
}

// Tag and container IDs that contain separators, so they are replaced before splitting.
const ID_SHAPES = [
  // Bounded by anything but a letter or digit ("_" counts as a boundary here, unlike \b).
  /(?<![A-Za-z0-9])UA-\d{4,}-\d+(?![A-Za-z0-9])/g, // Universal Analytics property
  /(?<![A-Za-z0-9])G-[A-Z0-9]{6,}(?![A-Za-z0-9])/g, // GA4 measurement ID
  /(?<![A-Za-z0-9])(GTM-[A-Z0-9]{4,}|AW-\d{6,}|DC-\d{5,})(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi, // UUID
];
const SEP = /([_\-.:|@])/;
const HOLE = "\u0000";

function idLike(part: string, first: boolean): boolean {
  if (!part) return false;
  if (part === HOLE) return true;
  if (/^\d+$/.test(part)) return !first; // property / site numbers after the first part
  if (/^[0-9a-f]{6,}$/i.test(part) && /\d/.test(part) && /[a-f]/i.test(part)) return true; // hashes
  const digits = part.match(/\d/g)?.length ?? 0;
  // Mixed IDs like "ABC123XYZ", but not words with a version number like "session2".
  if (/^[A-Za-z0-9]{8,}$/.test(part) && digits >= 2 && /[A-Za-z]/.test(part) && !/^[A-Za-z]+\d{1,3}$/.test(part)) return true;
  if (/^[A-Za-z0-9+/=]{24,}$/.test(part)) return true; // long tokens
  return false;
}

/** Pattern from the name alone: ID-like parts become "*". */
export function namePattern(name: string): string {
  let s = name;
  try { s = decodeURIComponent(name); } catch { /* keep as is */ }
  for (const re of ID_SHAPES) s = s.replace(re, HOLE);
  const parts = s.split(SEP);
  const out = parts.map((p, i) => (i % 2 === 0 && idLike(p, i === 0) ? "*" : p)).join("")
    .replace(/\*(?:[_\-.:|@]\*)+/g, "*");
  // Keep the name when too little of it would be left to recognise.
  if (out === s || out.replace(/[*_\-.:|@]/g, "").length < 2) return name;
  return out;
}

const cache = new Map<string, CookieFamily>();

/** Family of a cookie name. `platform` from the scan (which knew the cookie's domain) wins over a name-only lookup. */
export function cookieFamily(name: string, platform?: string): CookieFamily {
  const key = `${name}\u0001${platform ?? ""}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const kb = kbFamily(name);
  const fam: CookieFamily = {
    pattern: kb ? `${kb.prefix}*` : namePattern(name),
    platform: platform || kb?.platform || classifyCookie(name).platform || undefined,
  };
  if (cache.size > 20_000) cache.clear();
  cache.set(key, fam);
  return fam;
}
