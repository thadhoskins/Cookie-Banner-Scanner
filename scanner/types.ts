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
}

export interface Jurisdiction {
  id: string;
  name: string;
  regime: Regime;
  scenarios: ScenarioId[];
  /** Expected location from the egress check. */
  geo: { country: string; state?: string; countries?: string[] };
  /** OneTrust geolocation override payload for this jurisdiction. */
  otGeo: { country: string; state?: string; stateName?: string; continent: string };
  locale: string;
  timezoneId: string;
  acceptLanguage: string;
  enabled: boolean;
}

export interface PassDef {
  id: string; // "texas" | "california" | "eu"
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
  configUrls: string[];
}

export interface ScenarioResult {
  scenario: ScenarioId;
  geoMethod: GeoMethod;
  pages: string[];
  pageErrors: { url: string; error: string }[];
  cookies: ObservedCookie[];
  requests: ObservedRequest[];
  storageKeys: { page: string; local: string[]; session: string[] }[];
  cmp: CmpState;
  links: { dnss: string[]; privacy: string[] };
  screenshots: string[]; // evidence keys
  blocked?: BlockInfo;
  startedAt: string;
  durationMs: number;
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
  sources: { name: string; ok: boolean; country?: string; region?: string; raw?: unknown; error?: string }[];
  checkedAt: string;
}

export interface SiteScan {
  runId: string;
  siteId: string;
  siteUrl: string;
  jurisdiction: string;
  passId: string;
  geoMethod: GeoMethod;
  egress?: EgressInfo;
  live: { live: boolean; reason?: string; finalUrl?: string; status?: number };
  scenarios: ScenarioResult[];
  overrideCheck?: { ruleId?: string; ruleName?: string; ruleType?: string };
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
}
