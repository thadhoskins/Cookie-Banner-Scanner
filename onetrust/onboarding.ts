// Onboarding a site to OneTrust from the app (docs/MERGE-PLAN.md §3.6, step 5).
//
// A OneTrust admin reviews and applies the onboarding of chosen sites, with per-site settings
// (OneTrust organization, scanner region, banner template and geolocation rules for the first
// publish). Because a OneTrust scan can take hours, onboarding is a tracked state per site, moved
// along by a job that runs after each apply and on a schedule:
//
//   requested → website created → OneTrust scan running → scanned, cookies to review → published → script ready
//
// The first publish waits until every cookie the scan found on the website is categorized in
// OneTrust (decided and written, or no longer Unknown there). Every step is in the audit trail.
// Files: DATA_DIR/onetrust/onboarding.json.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SETTINGS } from "../scanner/config";
import { loadSites } from "../scanner/sites";
import {
  createWebsite,
  createWebsiteRequest,
  getLatestCompletedScan,
  getScanDelta,
  getScriptTag,
  publishOneScript,
  scheduleWebsites,
  type OneTrustConfig,
} from "./client";
import { isUnknownCookie, toUnknownCookieRow, type UnknownCookieRow } from "./cookies";
import type { CookieGroup } from "./decisions";
import { isScanRegion, type ScanRegion, type SchedulePayloadItem } from "./schedule";
import { parseInstant } from "./scripts";

export const ONBOARD_STATES = ["requested", "website-created", "scanning", "cookies-to-review", "published", "script-ready"] as const;
export type OnboardState = (typeof ONBOARD_STATES)[number] | "failed";
export const STATE_LABEL: Record<OnboardState, string> = {
  requested: "Requested", "website-created": "Website created", scanning: "OneTrust scan running", "cookies-to-review": "Scanned, cookies to review",
  published: "Published", "script-ready": "Script ready", failed: "Failed",
};
/** Tries of one step before onboarding stops as failed (a OneTrust admin can retry it). */
export const MAX_ATTEMPTS = 5;

export interface OnboardSettings {
  externalOrgId: string;
  orgName: string;
  geoLocation: ScanRegion;
  /** For the first publish; sent with it when set (to confirm against the live API). */
  templateId?: string;
  geolocationRuleGroupId?: string;
}

export interface OnboardStep { at: string; state: OnboardState; message: string; by: string; ok: boolean }

export interface Onboarding {
  siteId: string;
  host: string;
  url: string;
  state: OnboardState;
  settings: OnboardSettings;
  domainId?: string;
  scanRequestedAt?: string;
  scannedAt?: string;
  /** Cookies the first scan found that are still Unknown in OneTrust. */
  unknownLeft?: number;
  scriptTag?: string;
  scriptFrom?: "onetrust" | "built";
  /** The step that keeps failing, and how many times in a row. */
  failedStep?: OnboardState;
  attempts?: number;
  error?: string;
  requestedBy: string;
  requestedAt: string;
  updatedAt: string;
  steps: OnboardStep[];
}

const file = () => path.join(SETTINGS.dataDir, "onetrust", "onboarding.json");
export function loadOnboarding(): Record<string, Onboarding> {
  try { return JSON.parse(fs.readFileSync(file(), "utf8")); } catch { return {}; }
}
function saveOnboarding(all: Record<string, Onboarding>) {
  const p = file();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 1));
  fs.renameSync(tmp, p);
}
export const isActive = (o: Onboarding) => o.state !== "script-ready" && o.state !== "failed";

// ---------------------------------------------------------------- review input

export interface OnboardSiteInput extends OnboardSettings { siteId: string; host: string }
export interface OnboardInput { domains: { domainId: string; domainName: string }[]; sites: OnboardSiteInput[]; dryRun: boolean; confirm: boolean }

const text = (v: unknown, max = 200) => (typeof v === "string" ? v.replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, max) : "");

/** Check the body: the sites exist, aren't being onboarded, and have an organization and region. */
export function parseOnboardBody(body: unknown, opts: { linked?: Set<string> } = {}): { ok: true; value: OnboardInput } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.dryRun !== "boolean" || typeof b.confirm !== "boolean") return { ok: false, error: "dryRun and confirm must be true or false." };
  if (!Array.isArray(b.sites) || !b.sites.length) return { ok: false, error: "Choose at least one site to onboard." };
  if (b.sites.length > 50) return { ok: false, error: "Onboard at most 50 sites at a time." };
  const sites = new Map(loadSites().map((s) => [s.id, s]));
  const current = loadOnboarding();
  const out: OnboardSiteInput[] = [];
  for (const raw of b.sites) {
    const x = (raw ?? {}) as Record<string, unknown>;
    const site = typeof x.siteId === "string" ? sites.get(x.siteId) : undefined;
    if (!site) return { ok: false, error: `Not in the site list: ${text(x.siteId) || "(no site)"}` };
    if (site.pathPrefix !== "/") return { ok: false, error: `${site.url} is part of a host (a path); onboard the whole host instead.` };
    if (current[site.id] && isActive(current[site.id])) return { ok: false, error: `${site.host} is already being onboarded (${STATE_LABEL[current[site.id].state]}).` };
    if (opts.linked?.has(site.id)) return { ok: false, error: `${site.host} already matches a OneTrust website.` };
    const externalOrgId = text(x.externalOrgId, 100);
    if (!externalOrgId) return { ok: false, error: `Choose a OneTrust organization for ${site.host}.` };
    const geo = x.geoLocation ?? "eastus";
    if (!isScanRegion(geo)) return { ok: false, error: "The scanner region must be eastus or northeurope." };
    out.push({
      siteId: site.id, host: site.host, externalOrgId, orgName: text(x.orgName, 200), geoLocation: geo,
      ...(text(x.templateId, 100) ? { templateId: text(x.templateId, 100) } : {}),
      ...(text(x.geolocationRuleGroupId, 100) ? { geolocationRuleGroupId: text(x.geolocationRuleGroupId, 100) } : {}),
    });
  }
  out.sort((a, c) => a.siteId.localeCompare(c.siteId));
  return { ok: true, value: { sites: out, domains: out.map((s) => ({ domainId: s.siteId, domainName: s.host })), dryRun: b.dryRun, confirm: b.confirm } };
}

/** What the review shows per site: every call, in order (the later ones wait for the scan and the cookies). */
export function onboardRequests(input: OnboardInput, now = new Date()) {
  return input.sites.map((s) => ({
    siteId: s.siteId,
    host: s.host,
    orgName: s.orgName,
    externalOrgId: s.externalOrgId,
    geoLocation: s.geoLocation,
    steps: [
      { step: "Create the website", ...createWebsiteRequest({ domainName: s.host, externalOrgId: s.externalOrgId }) },
      { step: "Scan now and monthly", method: "POST", path: "/api/cmp/v1/webscans/domains/schedule", body: [scanNowItem("(the new website's id)", s.geoLocation, now)] },
      { step: "Wait for the scan, then for every cookie it finds to be categorized", method: "", path: "", body: null },
      { step: "Publish test, then production", method: "PUT", path: "/api/cmp/v1/domains/publish?scriptType=test|production", body: publishSettings(s) },
      { step: "Fetch the production script tag", method: "GET", path: "/api/cmp/v1/domains/scripts", body: null },
    ],
  }));
}

const scanNowItem = (domainId: string, geoLocation: ScanRegion, now: Date): SchedulePayloadItem => ({
  domainId, geoLocation, intervalType: "MONTH", timeInterval: 1, nextScanDate: new Date(now.getTime() + 5 * 60_000).toISOString().slice(0, 19),
});
const publishSettings = (s: OnboardSettings): Record<string, unknown> => ({
  ...(s.templateId ? { templateId: s.templateId } : {}),
  ...(s.geolocationRuleGroupId ? { geolocationRuleGroupId: s.geolocationRuleGroupId } : {}),
});

/** Start onboarding the reviewed sites (state "requested"). */
export function requestOnboarding(input: OnboardInput, by: string, now = new Date().toISOString()): Onboarding[] {
  const all = loadOnboarding();
  const sites = new Map(loadSites().map((s) => [s.id, s]));
  const out: Onboarding[] = [];
  for (const s of input.sites) {
    const { siteId, host, ...settings } = s;
    const o: Onboarding = {
      siteId, host, url: sites.get(siteId)?.url ?? `https://${host}/`, state: "requested", settings, requestedBy: by, requestedAt: now, updatedAt: now,
      steps: [{ at: now, state: "requested", message: `Onboarding requested: ${settings.orgName || settings.externalOrgId}, scanner region ${settings.geoLocation}`, by, ok: true }],
    };
    all[siteId] = o;
    out.push(o);
  }
  saveOnboarding(all);
  return out;
}

/** A OneTrust admin retries onboarding that stopped as failed. */
export function retryOnboarding(siteId: string, by: string, now = new Date().toISOString()): Onboarding | null {
  const all = loadOnboarding();
  const o = all[siteId];
  if (!o || o.state !== "failed") return null;
  o.state = o.failedStep ?? "requested";
  o.attempts = 0;
  o.error = undefined;
  o.updatedAt = now;
  o.steps.push({ at: now, state: o.state, message: "Retry requested", by, ok: true });
  saveOnboarding(all);
  return o;
}

// ---------------------------------------------------------------- moving sites along

export interface AdvanceDeps {
  cfg: OneTrustConfig;
  fetch: typeof fetch;
  /** The categorized state of the snapshot's unknown cookies (decisions applied). */
  groups: () => CookieGroup[];
  /** Add a website's Unknown cookies to the snapshot (so they show on the Unknown cookies page). */
  addCookies: (domainId: string, rows: UnknownCookieRow[]) => void;
  /** Link the site to the website the app created. */
  link: (siteId: string, domainId: string) => void;
  audit: (o: Onboarding, step: OnboardStep) => void;
  now?: () => Date;
}

export interface AdvanceResult { siteId: string; host: string; from: OnboardState; to: OnboardState; ok: boolean; message: string }

/** Unknown cookies left on a website: in groups not yet categorized in OneTrust. */
export function unknownLeftOn(domainId: string, groups: CookieGroup[]): { left: number; waitingWrite: number } {
  let left = 0;
  let waitingWrite = 0;
  for (const g of groups) {
    for (const w of g.websites) {
      if (w.domainId?.toLowerCase() !== domainId.toLowerCase()) continue;
      if (w.written?.ok) continue;
      if (g.status === "decided") waitingWrite++;
      else left++;
    }
  }
  return { left, waitingWrite };
}

/** One step for every active onboarding (or the ones named). Each site moves at most one state per run, except the publish and the tag. */
export async function advanceOnboarding(d: AdvanceDeps, opts: { siteIds?: string[]; by?: string; onProgress?: (done: number, total: number) => void } = {}): Promise<AdvanceResult[]> {
  const now = () => (d.now ? d.now() : new Date());
  const by = opts.by ?? "schedule";
  const all = loadOnboarding();
  const todo = Object.values(all).filter((o) => isActive(o) && (!opts.siteIds || opts.siteIds.includes(o.siteId)));
  const results: AdvanceResult[] = [];
  let i = 0;
  for (const o of todo) {
    const from = o.state;
    const step = (state: OnboardState, message: string, ok = true) => {
      const s: OnboardStep = { at: now().toISOString(), state, message, by, ok };
      o.steps.push(s);
      o.steps = o.steps.slice(-60);
      o.updatedAt = s.at;
      d.audit(o, s);
    };
    const move = (state: OnboardState, message: string) => { o.state = state; o.attempts = 0; o.failedStep = undefined; o.error = undefined; step(state, message); };
    try {
      if (o.state === "requested") {
        const { domainId } = await createWebsite(d.cfg, { domainName: o.host, externalOrgId: o.settings.externalOrgId }, d.fetch);
        o.domainId = domainId;
        d.link(o.siteId, domainId);
        move("website-created", `Website created in OneTrust (${domainId})`);
      }
      if (o.state === "website-created" && o.domainId) {
        const r = await scheduleWebsites(d.cfg, { domains: [{ domainId: o.domainId, domainName: o.host }], geoLocation: o.settings.geoLocation, stagger: false, emailRecipient: "", dryRun: false, confirm: true, scanNow: true }, d.fetch, now());
        const out = r.outcomes[0];
        if (!out?.success) throw new Error(out?.message || "OneTrust did not confirm the scan.");
        o.scanRequestedAt = now().toISOString();
        move("scanning", `OneTrust scan requested now, then monthly (${o.settings.geoLocation})`);
      } else if (o.state === "scanning" && o.domainId) {
        const latest = await getLatestCompletedScan(d.cfg, o.domainId, d.fetch);
        const done = latest && (parseInstant(latest.crawlEndDt) ?? 0) >= (parseInstant(o.scanRequestedAt) ?? 0) - 60 * 60_000;
        if (done) {
          const delta = await getScanDelta(d.cfg, o.domainId, latest.scanId, d.fetch);
          const unknown = delta.addedCookies.filter((c) => isUnknownCookie(c));
          d.addCookies(o.domainId, unknown.map((c) => ({ ...toUnknownCookieRow(c, null, { domainId: o.domainId!, domainName: o.host, discoveredAt: latest.crawlEndDt }), elsewhere: [] })));
          o.scannedAt = latest.crawlEndDt ?? now().toISOString();
          o.unknownLeft = unknown.length;
          move("cookies-to-review", `OneTrust scan finished: ${delta.addedCookies.length} cookie(s), ${unknown.length} Unknown`);
        }
      }
      if (o.state === "cookies-to-review" && o.domainId) {
        const { left, waitingWrite } = unknownLeftOn(o.domainId, d.groups());
        o.unknownLeft = left + waitingWrite;
        if (left + waitingWrite === 0) {
          await publishOneScript(d.cfg, o.domainId, "test", d.fetch, publishSettings(o.settings));
          await publishOneScript(d.cfg, o.domainId, "production", d.fetch, publishSettings(o.settings));
          move("published", "Published the test script, then production");
        } else {
          results.push({ siteId: o.siteId, host: o.host, from, to: o.state, ok: true, message: `Waiting: ${left} cookie(s) to categorize${waitingWrite ? `, ${waitingWrite} decided but not yet in OneTrust` : ""}` });
        }
      }
      if (o.state === "published" && o.domainId) {
        const t = await getScriptTag(d.cfg, { domainId: o.domainId, domainName: o.host }, d.fetch);
        o.scriptTag = t.tag;
        o.scriptFrom = t.from;
        move("script-ready", t.from === "onetrust" ? "Script tag ready, from OneTrust" : "Script tag ready (OneTrust's standard tag for this website's id)");
      }
      if (!results.some((r) => r.siteId === o.siteId)) results.push({ siteId: o.siteId, host: o.host, from, to: o.state, ok: true, message: o.state === from ? (o.state === "scanning" ? "OneTrust scan still running" : "No change") : STATE_LABEL[o.state] });
    } catch (e: any) {
      const message = String(e?.message ?? e).slice(0, 300);
      o.attempts = (o.failedStep === o.state ? o.attempts ?? 0 : 0) + 1;
      o.failedStep = o.state;
      o.error = message;
      if (o.attempts >= MAX_ATTEMPTS) { step("failed", `${STATE_LABEL[o.state]}: failed ${o.attempts} times in a row: ${message}`, false); o.state = "failed"; }
      else step(o.state, `${STATE_LABEL[o.state]}: ${message} (try ${o.attempts} of ${MAX_ATTEMPTS})`, false);
      results.push({ siteId: o.siteId, host: o.host, from, to: o.state, ok: false, message });
    }
    all[o.siteId] = o;
    saveOnboarding(all);
    opts.onProgress?.(++i, todo.length);
  }
  return results;
}
