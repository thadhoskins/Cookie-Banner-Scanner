import type { CloudMeta, UserT } from "../shell/cloud";
export type Status = "compliant" | "at-risk" | "non-compliant" | "unknown" | "not-live" | "not-testable" | "reference" | "needs-review" | "redirected";
export type Confidence = "confirmed" | "likely" | "check";
export type CountMode = "all" | "confirmed";
export type Severity = "critical" | "high" | "medium" | "low" | "info";
export interface Site { id: string; url: string; host: string; name: string; maxPages?: number; businessUnit: string; ownerNames: string[]; environment: string; archivedOrg: boolean; trimbleOwned: boolean; pairedWith?: string; excludePaths: string[] }
export interface Summary { status: Status; statusConfirmed?: Status; counts: Partial<Record<Severity, number>>; countsConfirmed?: Partial<Record<Severity, number>>; runId: string; passId: string; finishedAt: string; cmpVendor: string; pages: number; liveReason?: string; blocked?: string; redirect?: { to: string; host: string; ownStart?: string; sameDomain?: boolean; siteId?: string } }
export interface Jurisdiction { id: string; name: string; regime: string; scenarios: string[] }
export interface Pass { id: string; label: string; network: string; jurisdiction: string }
export interface HealthEvent { at: string; source: "scan" | "check" | "quick-check" | "recheck" | "manual"; outcome: "ok" | "fail" | "neutral"; jurisdiction?: string; runId?: string; tags: string[]; detail?: string }
export interface Health { siteId?: string; state: "active" | "failing" | "dead"; failures: number; firstFailureAt?: string; lastFailureAt?: string; lastOkAt?: string; deadSince?: string; deadBy?: "auto" | "manual"; deadReason?: string; restoredAt?: string; events?: HealthEvent[] }
export interface Meta { version?: { app: string; build: string | null }; siteCount?: number; deadSites?: number; cookieChecks?: string[]; jurisdictions: Jurisdiction[]; passes: Pass[]; checks: Record<string, { title: string; severity: Severity; help: string; kind?: string }>; ruleSetVersion: string; statusMode?: CountMode; settings: { maxPages: number; concurrency: number; reachabilityCheck?: boolean; dead?: HealthRulesT }; activeRun: string | null; kb: Record<string, number>; localMode?: boolean; cloud?: CloudMeta; user?: UserT }
export interface FlatFinding { cookie?: { pattern: string; platform?: string }; siteId: string; siteUrl: string; businessUnit: string; environment: string; jurisdiction: string; regime: string; runId: string; checkId: string; severity: Severity; subject: string; scenario: string; message: string; confidence: Confidence; counted: boolean }
export interface Finding { checkId: string; severity: Severity; subject: string; scenario?: string; message: string; evidence: Record<string, unknown>; source: string; confidence?: Confidence }
export interface Cookie { name: string; domain: string; expiresDays: number | null; party: string; kbCategory: string; kbPlatform?: string; kbMatch?: string; kbHint?: string; otCategory?: string; setAfterAction?: boolean; firstSeenPage: string; valueShape: string }
export interface Req { url: string; host: string; party: string; tracker?: { vendor: string; category: string }; loader?: boolean; afterAction?: boolean; consentMode?: { gcs?: string }; page: string }
export interface Scenario { scenario: string; pages: string[]; pageErrors: { url: string; error: string }[]; cookies: Cookie[]; requests: Req[]; cmp: any; links: { dnss: string[]; privacy: string[]; withdraw?: string[] }; linkChecks?: LinkCheck[]; screenshots: string[]; blocked?: { kind: string; detail: string }; durationMs: number }
export interface Hop { url: string; status?: number; error?: string; via?: "http" | "script" }
export interface LinkCheck { kind: string; text: string; href: string; ok: boolean; status?: number; finalUrl?: string; title?: string; problem?: string; unexpectedTarget?: boolean; blocked?: boolean }
export interface ControlLook { text: string; width: number; height: number; fontSize: number; fontWeight: number; filled: boolean; bordered: boolean; contrast: number }
export interface DesignProbe { accept?: ControlLook; reject?: ControlLook; settings?: ControlLook; blocksPage?: boolean; scrollLocked?: boolean; impliedWording?: string;
  navigation?: { toPage: string; bannerGone: boolean; trackers: string[]; cookies: string[] }; closeTest?: { method: string; trackers: string[]; cookies: string[]; bannerGone: boolean };
  toggles?: { via: string; items: { label: string; checked: boolean; disabled: boolean }[] }; screenshots: string[]; errors: string[] }
export interface SiteScan { cookiePatterns?: Record<string, string>; design?: DesignProbe; runId: string; siteId: string; siteUrl: string; jurisdiction: string; passId: string; geoMethod: string; egress?: any; live: { live: boolean; reason?: string; finalUrl?: string; status?: number; redirects?: Hop[] }; redirect?: { to: string; from?: string; ownStart?: string; sameDomain?: boolean }; scenarios: Scenario[]; findings: Finding[]; status: Status; statusConfirmed?: Status; cmpVendor: string; startedAt: string; finishedAt: string; error?: string; overrideCheck?: { ruleId?: string }; ruleSetVersion: string }
export interface Run { id: string; passId: string; jurisdiction: string; startedAt: string; finishedAt?: string; state: string; pauseReason?: string; siteIds: string[]; completed: string[]; failed: string[]; progress: { siteId: string; step: string }[]; log?: string[]; logTail?: string[]; egress?: any }
export type HealthRulesT = { failures: number; offline?: number };
export interface PageOf<T> { rows: T[]; total: number; page: number; size: number; pages: number }
export type ListParams = Record<string, string | number | boolean | undefined | null>;
export type Liveness = "live" | "redirected" | "down" | "unknown";
/** A site's OneTrust side (onetrust/coverage.ts siteOneTrust). */
export interface SiteOneTrustT {
  link?: { domainId: string; domainName: string; by: string; byLabel: string };
  scriptMismatch?: { scriptId: string; scriptWebsite?: string };
  removedFromOneTrust?: string;
  sharedWith?: string[];
  script?: { label: string; needsPublish: boolean; reason: string; productionAt: string | null };
  schedule?: { next: string | null; monthly: boolean; lastScanned: string | null };
  unknownCookies?: number;
  onboarding?: { state: string; label: string; error?: string; updatedAt: string; unknownLeft?: number; scriptReady: boolean };
  newState?: "checking" | "ready" | null;
  addedFromOneTrust?: boolean;
}
