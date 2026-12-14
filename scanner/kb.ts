import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Category } from "./types";

// ../kb next to the source; ./kb from the working directory when bundled into dist/.
const KB_DIR = [path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "kb"), path.resolve("kb")]
  .find((d) => fs.existsSync(path.join(d, "ocd-cookies.json"))) ?? path.resolve("kb");

interface CookieEntry { n: string; w?: boolean; c: Category; p?: string }
interface TrackerEntry { h: string; v: string; c: Category; loader?: boolean }

function load<T>(file: string): T {
  return JSON.parse(fs.readFileSync(path.join(KB_DIR, file), "utf8"));
}

const ocd = load<{ entries: CookieEntry[] }>("ocd-cookies.json").entries;
const overrides = load<{ cookies: CookieEntry[] }>("overrides.json").cookies;

function index(entries: CookieEntry[]) {
  const exact = new Map<string, CookieEntry>();
  const prefix: CookieEntry[] = [];
  for (const e of entries) {
    if (e.w) prefix.push(e);
    else if (!exact.has(e.n)) exact.set(e.n, e);
  }
  prefix.sort((a, b) => b.n.length - a.n.length); // longest prefix wins
  return { exact, prefix };
}
const OVR = index(overrides);
const OCD = index(ocd);

function lookup(ix: ReturnType<typeof index>, name: string): CookieEntry | undefined {
  return ix.exact.get(name) ?? ix.prefix.find((e) => name.startsWith(e.n));
}

export interface CookieClass { category: Category; platform?: string; source: "override" | "ocd" | "none" }

export function classifyCookie(name: string): CookieClass {
  const o = lookup(OVR, name);
  if (o) return { category: o.c, platform: o.p, source: "override" };
  const e = lookup(OCD, name);
  if (e) return { category: e.c, platform: e.p, source: "ocd" };
  return { category: "unknown", source: "none" };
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
