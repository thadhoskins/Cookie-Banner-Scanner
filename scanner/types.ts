// Shared types for the scanner, API and dashboard.

export type Category =
  | "necessary"
  | "functional"
  | "analytics"
  | "marketing"
  | "personalization"
  | "unknown";

export type Regime = "opt-in" | "opt-out" | "reference";

export type ScenarioId = "S0" | "S1" | "S2" | "S3";

export type GeoMethod = "egress" | "vpn" | "override";

export type Severity = "critical" | "high" | "medium" | "low" | "info";

export type SiteStatus =
  | "compliant"
  | "at-risk"
  | "non-compliant"
  | "unknown"
  | "not-live"
  | "not-testable"
  /** The start page redirects to another site and the host has no pages of its own: not assessed. */
  | "redirected"
  | "reference"
  /** Only findings that need a human check (confirmed-only counting). */
  | "needs-review";

/**
 * How much a finding can be trusted:
 * - confirmed: seen directly, and any cookie category came from OneTrust, the reviewed overrides or the vendor's own domain.
 * - likely:    seen directly, but a cookie's category was inferred from its name.
 * - check:     depends on the scanner recognising something (a banner, a button, a link); it may have missed it.
 */
export type Confidence = "confirmed" | "likely" | "check";

export interface Site {
  id: string; // stable slug of the normalized URL
  url: string; // normalized start URL (https://host[/path/])
  host: string;
  pathPrefix: string; // "/" for whole-host sites
  name: string;
  businessUnit: string;
  ownerNames: string[];
  environment: "production" | "non-production";
  archivedOrg: boolean;
  trimbleOwned: boolean;
  seedPaths: string[];
  maxPages?: number;
  rejectSelector?: string;
  acceptSelector?: string;
  pairedWith?: string; // site id of the www/apex twin
  excludePaths: string[]; // path prefixes owned by other sites on the same host
  /**
   * Tags. "new": added from OneTrust and not scanned yet; it is checked every other day until it
   * is found online (then scanned) or dead (scanner/newsites.ts).
   */
  tags?: string[];
  /** Added to the list automatically, from a OneTrust website (docs/MERGE-PLAN.md §3.6). */
  addedFrom?: { source: "onetrust"; domainId: string; at: string };
}

export interface Jurisdiction {
  id: string;
  name: string;
  regime: Regime;
  scenarios: ScenarioId[];
  /** Expected location from the egress check. */
  geo: { country: string; state?: string; countries?: string[]; /** US states that fail the check (the US baseline must not be California). */ notStates?: string[] };
  /** OneTrust geolocation override payload for this jurisdiction. */
  otGeo: { country: string; state?: string; stateName?: string; continent: string };
  locale: string;
  timezoneId: string;
  acceptLanguage: string;
  enabled: boolean;
}

export interface PassDef {
  id: string; // "us" | "california" | "eu"
  label: string;
  network: string;
  jurisdiction: string; // jurisdiction id produced by real egress
  geoMethod: GeoMethod;
}

export interface ObservedCookie {
  name: string;
  domain: string;
  path: string;
  expiresDays: number | null; // null = session
  secure: boolean;
  httpOnly: boolean;
  sameSite: string;
  party: "first" | "third";
  firstSeenPage: string;
  valueShape: string; // length + charset class, never the raw value
  valueHash: string; // sha256 prefix of the value
  kbCategory: Category;
  kbPlatform?: string;
  /** How kbCategory was found (see kb.ts). Missing on scans made before this field existed. */
  kbMatch?: "reviewed" | "domain" | "name" | "generic" | "none";
  kbHint?: string;
  otCategory?: string; // OneTrust group id (e.g. C0002) when known
  /** S1/S2: set or changed after the reject/accept click. */
  setAfterAction?: boolean;
  /**
   * What created the cookie: a response's Set-Cookie header, or a script writing document.cookie
   * (inline: a script in the page itself). Host only, never the value. Missing on older scans.
   */
  setBy?: { kind: "response" | "script" | "inline"; host: string; vendor?: string };
}

export interface ObservedRequest {
  url: string; // without query string
  host: string;
  resourceType: string;
  page: string;
  party: "first" | "third";
  tracker?: { vendor: string; category: Category };
  consentMode?: { gcs?: string; gcd?: string };
  /** Tag loaders (e.g. Google Tag Manager) are recorded but not flagged on their own. */
  loader?: boolean;
  /** S1/S2: sent after the reject/accept click. */
  afterAction?: boolean;
}

export interface CmpState {
  vendor: string; // onetrust, cookiebot, usercentrics, ..., generic, none
  bannerShown: boolean;
  rejectFound: boolean;
  acceptFound: boolean;
  rejectMethod?: string; // how the reject control was found
  acceptMethod?: string;
  clicked?: "reject" | "accept";
  clickResult?: string;
  bannerReappearedAfterReload?: boolean;
  onetrust?: OneTrustObservation;
}

export interface OneTrustObservation {
  domainScriptId?: string;
  sdkVersion?: string;
  geoResponse?: Record<string, unknown>;
  geoOverridden?: boolean;
  ruleId?: string;
  ruleName?: string;
  ruleType?: string;
  activeGroups?: string[];
  consentGroups?: Record<string, string>; // from OptanonConsent cookie
  gpcEnabledInRule?: boolean;
  /** Cookie name -> OneTrust group id, from the rule's published config. */
  cookieGroups?: Record<string, string>;
  groupNames?: Record<string, string>;
  /** Cookie name -> the site's own description in its OneTrust cookie list. */
  cookieDescriptions?: Record<string, string>;
  configUrls: string[];
  /** OneTrust's consent model for the served rule, e.g. "opt-in", "implied consent". */
  consentModel?: string;
  /** Banner behaviour settings that are on, e.g. NextPageAcceptAllCookies, CloseShouldAcceptAllCookies. */
  consentFlags?: string[];
}

/** One step of the start page's redirect chain: the first entry is the URL asked for, the last is where it ended. */
export interface RedirectHop {
  url: string;
  /** HTTP status this URL answered with (3xx for a redirect step). */
  status?: number;
  /** Set when this URL failed to load, e.g. net::ERR_NAME_NOT_RESOLVED. */
  error?: string;
  /** "script": reached by a page script or meta refresh, not an HTTP redirect. */
  via?: "http" | "script";
}

export interface ScenarioResult {
  scenario: ScenarioId;
  /** Start page redirect chain (S0 only, and only when it redirected). */
  redirects?: RedirectHop[];
  geoMethod: GeoMethod;
  pages: string[];
  pageErrors: { url: string; error: string }[];
  cookies: ObservedCookie[];
  requests: ObservedRequest[];
  storageKeys: { page: string; local: string[]; session: string[] }[];
  cmp: CmpState;
  links: { dnss: string[]; privacy: string[]; /** S2: controls to change the choice later. */ withdraw?: string[] };
  /** S0: privacy, cookie-policy, Do Not Sell and banner links, fetched and checked. */
  linkChecks?: LinkCheck[];
  screenshots: string[]; // evidence keys
  blocked?: BlockInfo;
  startedAt: string;
  durationMs: number;
}

export type LinkKind = "privacy" | "cookie-policy" | "dnss" | "banner";

export interface LinkCheck {
  kind: LinkKind;
  text: string;
  href: string;
  ok: boolean;
  status?: number;
  finalUrl?: string;
  title?: string;
  /** Why it failed: "HTTP 404", "soft 404 (\"Page not found\")", "timed out", ... */
  problem?: string;
  /** For privacy and cookie-policy links: the page reached doesn't look like one. */
  unexpectedTarget?: boolean;
  /** Bot protection answered instead of the page; not judged. */
  blocked?: boolean;
}

/** How a banner control looks, measured in the page. */
export interface ControlLook {
  text: string;
  width: number;
  height: number;
  fontSize: number;
  fontWeight: number;
  /** Has its own background, unlike the banner around it. */
  filled: boolean;
  bordered: boolean;
  /** Text contrast ratio against the background behind it. */
  contrast: number;
  tag: string;
}

/** Dark-pattern probe: extra page loads in fresh sessions, after the scenarios. */
export interface DesignProbe {
  accept?: ControlLook;
  reject?: ControlLook;
  settings?: ControlLook;
  /** The banner (or an overlay with it) covers the page so it can't be used. */
  blocksPage?: boolean;
  scrollLocked?: boolean;
  /** Wording like "by continuing to browse you agree". */
  impliedWording?: string;
  /** Went to a second page without choosing. */
  navigation?: { toPage: string; bannerGone: boolean; trackers: string[]; cookies: string[] };
  /** Clicked the banner's close (×) button. */
  closeTest?: { method: string; trackers: string[]; cookies: string[]; bannerGone: boolean };
  /** Opened the settings layer without choosing and read its switches. */
  toggles?: { via: string; items: { label: string; checked: boolean; disabled: boolean }[] };
  screenshots: string[];
  errors: string[];
}

export interface BlockInfo {
  kind: "challenge" | "captcha" | "http-403" | "http-429" | "denied" | "timeout" | "error";
  detail: string;
}

export interface Finding {
  checkId: string;
  severity: Severity;
  subject: string; // cookie name, tracker host, or "-"
  scenario?: ScenarioId;
  message: string;
  evidence: Record<string, unknown>;
  source: "rule" | "model";
  confidence?: Confidence;
}

export interface EgressInfo {
  ip?: string;
  country?: string;
  region?: string;
  regionCode?: string;
  city?: string;
  sources: { name: string; ok: boolean; country?: string; region?: string; raw?: unknown; error?: string; attempts?: number; ms?: number; status?: number }[];
  checkedAt: string;
  /** The public IP from the echo service (SETTINGS.ipEchoUrl), used to tell whether this location still holds. */
  echoIp?: string;
  /** Set when this check reused an earlier verified lookup: when that lookup ran. */
  reusedFrom?: string;
}

/** The start page left the listed host. */
export interface Redirect {
  to: string;
  /** The listed host. */
  from?: string;
  /** A page of the host's own, from which the site was assessed. */
  ownStart?: string;
  /** Another host of the same registered domain (apex ↔ www, a subdomain ↔ the main domain). */
  sameDomain?: boolean;
}

export interface SiteScan {
  runId: string;
  siteId: string;
  siteUrl: string;
  jurisdiction: string;
  passId: string;
  geoMethod: GeoMethod;
  egress?: EgressInfo;
  live: { live: boolean; reason?: string; finalUrl?: string; status?: number; redirects?: RedirectHop[] };
  scenarios: ScenarioResult[];
  overrideCheck?: { ruleId?: string; ruleName?: string; ruleType?: string };
  design?: DesignProbe;
  findings: Finding[];
  /** Status counting every finding. */
  status: SiteStatus;
  /** Status counting only confirmed compliance findings; the rest make it needs-review. */
  statusConfirmed?: SiteStatus;
  rescoredAt?: string;
  cmpVendor: string;
  startedAt: string;
  finishedAt: string;
  error?: string;
  ruleSetVersion: string;
  /**
   * The start page redirected to another host. `ownStart` is set when the host still has pages of
   * its own (found in its sitemap); those were scanned and assessed. Without it, the site is
   * Redirected and nothing on the target counts for it.
   */
  redirect?: Redirect;
  /** Set when the quick reachability check skipped the browser scan (no DNS, or connection refused). */
  quickCheck?: { detail: string; failure: string };
}

export interface RunInfo {
  id: string;
  passId: string;
  jurisdiction: string;
  startedAt: string;
  finishedAt?: string;
  state: "running" | "paused" | "done" | "failed" | "cancelled";
  pauseReason?: string;
  egress?: EgressInfo;
  siteIds: string[];
  completed: string[];
  failed: string[];
  progress: { siteId: string; step: string }[];
  log: string[];
  /** Cloud runs: the scanner that runs it, and how it was started (docs/SCANNERS.md). */
  cloud?: {
    scannerId: string;
    /** Runs started together (one per location) share a batch id. */
    batchId: string;
    origin: "schedule" | "manual" | "recheck";
    adhoc: boolean;
    jobs: number;
    tasksStarted: number;
    /** Times the run was resumed (each resume sends the unfinished jobs again). */
    resumes?: number;
    options: { maxPages?: number; freshCrawl: boolean; quickCheck: boolean };
  };
  /** Cloud runs: jobs that ended without a scan (cancelled, expired, refused). */
  skipped?: { siteId: string; outcome: string; detail?: string }[];
}
