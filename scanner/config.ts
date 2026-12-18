import "dotenv/config";
import path from "node:path";
import type { Category, Jurisdiction, PassDef } from "./types";

const EU_EEA = [
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE",
  "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  "IS", "LI", "NO",
];

/** Rule-set version recorded on every scan (bump when checks/severities change). */
// r2: cookie lookup checks the vendor domain; findings carry a confidence level.
// r4: a site whose start page redirects to another host, with no pages of its own, is Redirected, not assessed.
export const RULE_SET_VERSION = "2026-12-r4";

export const JURISDICTIONS: Jurisdiction[] = [
  {
    id: "EU",
    name: "EU / EEA (GDPR + ePrivacy)",
    regime: "opt-in",
    scenarios: ["S0", "S1", "S2"],
    geo: { country: "DE", countries: EU_EEA },
    otGeo: { country: "DE", continent: "EU" },
    locale: "de-DE",
    timezoneId: "Europe/Berlin",
    acceptLanguage: "de-DE,de;q=0.9,en;q=0.8",
    enabled: true,
  },
  {
    id: "US-CA",
    name: "California (CCPA/CPRA)",
    regime: "opt-out",
    scenarios: ["S0", "S1", "S2", "S3"],
    geo: { country: "US", state: "CA" },
    otGeo: { country: "US", state: "CA", stateName: "California", continent: "NA" },
    locale: "en-US",
    timezoneId: "America/Los_Angeles",
    acceptLanguage: "en-US,en;q=0.9",
    enabled: true,
  },
  {
    id: "US",
    name: "US baseline (outside California)",
    // "reference" = recorded for comparison with California, no compliance status.
    regime: "reference",
    scenarios: ["S0", "S1", "S2", "S3"],
    geo: { country: "US", notStates: ["CA"] },
    otGeo: { country: "US", continent: "NA" },
    locale: "en-US",
    timezoneId: "America/New_York",
    acceptLanguage: "en-US,en;q=0.9",
    enabled: true,
  },
];

export const PASSES: PassDef[] = [
  { id: "us", label: "1. US pass", network: "Normal connection (US, outside California)", jurisdiction: "US", geoMethod: "egress" },
  { id: "california", label: "2. California pass", network: "VPN with a California exit", jurisdiction: "US-CA", geoMethod: "vpn" },
  { id: "eu", label: "3. EU pass", network: "VPN with an EU exit (expected: Germany)", jurisdiction: "EU", geoMethod: "vpn" },
];

export function jurisdiction(id: string): Jurisdiction {
  const j = JURISDICTIONS.find((x) => x.id === (LEGACY_JURISDICTION_IDS[id] ?? id));
  if (!j) throw new Error(`Unknown jurisdiction ${id}`);
  return j;
}

/** Old names still accepted on the command line and in stored data. */
export const LEGACY_PASS_IDS: Record<string, string> = { texas: "us" };
export const LEGACY_JURISDICTION_IDS: Record<string, string> = { "US-TX": "US" };

export function pass(id: string): PassDef {
  const p = PASSES.find((x) => x.id === (LEGACY_PASS_IDS[id] ?? id));
  if (!p) throw new Error(`Unknown pass "${id}". Use one of: ${PASSES.map((x) => x.id).join(", ")}`);
  return p;
}

/** Categories that need consent before being set in opt-in regimes. */
export const NON_ESSENTIAL: Category[] = ["analytics", "marketing", "personalization"];

/** Categories that "Do not sell or share" / GPC must stop in opt-out regimes. */
export const SALE_SHARE: Category[] = ["marketing"];

function bool(v: string | undefined, d: boolean) {
  if (v === undefined || v === "") return d;
  return /^(1|true|yes|on)$/i.test(v);
}

export const SETTINGS = {
  dataDir: path.resolve(process.env.DATA_DIR || "./data"),
  browserChannel: process.env.BROWSER_CHANNEL || "chromium",
  headful: bool(process.env.HEADFUL, false),
  concurrency: Math.max(1, Number(process.env.SCAN_CONCURRENCY || 3)),
  perOriginConcurrency: 1,
  maxPages: Math.max(1, Number(process.env.MAX_PAGES || 10)),
  maxDepth: 2,
  settleMs: Number(process.env.SETTLE_MS || 3000),
  navTimeoutMs: Number(process.env.NAV_TIMEOUT_MS || 45000),
  markerHeader: bool(process.env.SCANNER_MARKER_HEADER, true),
  markerHeaderName: "X-Trimble-Compliance-Scan",
  egressRecheckEvery: 50,
  crawlListMaxAgeDays: 7,
  /** Extra Chromium args (tests use host-resolver rules). */
  extraArgs: (process.env.CHROMIUM_EXTRA_ARGS || "").split(/\s+(?=--)/).map((s) => s.trim()).filter(Boolean),
  /** Hosts treated as OneTrust infrastructure (tests add fixture hosts). */
  oneTrustCdnHosts: ["cdn.cookielaw.org", "cdn-ukwest.onetrust.com", "optanon.blob.core.windows.net",
    ...(process.env.OT_CDN_HOSTS || "").split(",").filter(Boolean)],
  oneTrustGeoHosts: ["geolocation.onetrust.com", ...(process.env.OT_GEO_HOSTS || "").split(",").filter(Boolean)],
  /** Egress-check services; tests point these at fixtures. */
  egressServices: (process.env.EGRESS_SERVICES ||
    `onetrust=https://geolocation.onetrust.com/cookieconsentpub/v1/geo/location,ipinfo=https://ipinfo.io/json${process.env.IPINFO_TOKEN ? `?token=${encodeURIComponent(process.env.IPINFO_TOKEN)}` : ""}`)
    .split(",").filter(Boolean).map((s) => { const i = s.indexOf("="); return { name: s.slice(0, i), url: s.slice(i + 1) }; }),
  /** Plain-text public IP echo. While the IP is unchanged, a verified location is reused. Empty: off. */
  ipEchoUrl: process.env.IP_ECHO_URL ?? "https://checkip.amazonaws.com",
  /** Tries per geolocation service (timeouts, rate limits, server errors), and the wait between them. */
  egressAttempts: Math.max(1, Number(process.env.EGRESS_ATTEMPTS || 3)),
  egressRetryMs: Number(process.env.EGRESS_RETRY_MS ?? 2000),
  /** How long a verified lookup is reused while the public IP is unchanged, before asking the services again. */
  egressReuseMinutes: Number(process.env.EGRESS_REUSE_MINUTES || 60),
  skipEgressCheck: bool(process.env.SKIP_EGRESS_CHECK, false),
  /** Extra page loads per site and jurisdiction to test for dark patterns (button styling, pre-ticked boxes, close = accept, consent by browsing). */
  darkPatterns: bool(process.env.DARK_PATTERN_CHECKS, true),
  /** Fetch privacy, cookie-policy, Do Not Sell and banner links to check they work. */
  linkChecks: bool(process.env.LINK_CHECKS, true),
  /** Run the reachability check (reachcheck.ts) before a compliance scan, and skip the sites it finds down. The scan form can turn it off. QUICK_CHECK is the old name. */
  reachabilityCheck: bool(process.env.REACHABILITY_CHECK ?? process.env.QUICK_CHECK, true),
  quickCheckTimeoutMs: Number(process.env.QUICK_CHECK_TIMEOUT_MS || 12000),
  quickCheckConcurrency: Math.max(1, Number(process.env.QUICK_CHECK_CONCURRENCY || 16)),
  /** A site is marked dead after this many failed scans or checks in a row... */
  deadAfterFailures: Math.max(1, Number(process.env.DEAD_AFTER_FAILURES || 3)),
  /** ...spread over at least this many days (first to last failure). 0 = no minimum. */
  deadAfterDays: Math.max(0, Number(process.env.DEAD_AFTER_DAYS ?? 2)),
  /** A site is tagged offline after this many failed scans or checks in a row (unreachable), and the Sites and Site list hide it by default. Dead sites are offline too. */
  offlineAfterFailures: Math.max(1, Number(process.env.OFFLINE_AFTER_FAILURES || 3)),
};

export const CHROME_MAJOR_FALLBACK = "143";
