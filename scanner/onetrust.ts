import type { BrowserContext, Page, Response } from "playwright";
import { SETTINGS } from "./config";
import { parseJsonish } from "./egress";
import type { Jurisdiction, OneTrustObservation } from "./types";

/** Collects OneTrust config files and geolocation responses as the page loads them. */
export class OneTrustRecorder {
  ruleSet?: any; // <domainId>.json
  ruleData?: any; // <domainId>/<ruleId>/<lang>.json
  ruleId?: string;
  domainScriptId?: string;
  geoResponse?: Record<string, unknown>;
  configUrls: string[] = [];

  attach(ctx: BrowserContext) {
    ctx.on("response", (r) => { this.onResponse(r).catch(() => undefined); });
  }

  private async onResponse(r: Response) {
    let u: URL;
    try { u = new URL(r.url()); } catch { return; }
    const host = u.hostname;
    if (SETTINGS.oneTrustGeoHosts.includes(host) && u.pathname.includes("/geo/location")) {
      try { this.geoResponse = parseJsonish(await r.text()); } catch { /* ignore */ }
      return;
    }
    if (!SETTINGS.oneTrustCdnHosts.includes(host)) return;
    const m = u.pathname.match(/\/consent\/([0-9a-f-]{20,}(?:-test)?)\/(?:([0-9a-f-]{20,})\/)?([\w-]+)\.json$/i);
    if (!m) return;
    if (!r.ok()) return;
    this.configUrls.push(u.origin + u.pathname);
    let body: any;
    try { body = await r.json(); } catch { return; }
    const [, domainId, ruleId, file] = m;
    this.domainScriptId = this.domainScriptId || domainId;
    if (!ruleId && file.toLowerCase() === domainId.toLowerCase()) this.ruleSet = body;
    else if (ruleId) { this.ruleId = ruleId; this.ruleData = body; }
  }
}

/** Serve a fixed OneTrust geolocation answer for the jurisdiction (the "override" geo method). */
export async function installGeoOverride(ctx: BrowserContext, j: Jurisdiction) {
  const payload = { country: j.otGeo.country, state: j.otGeo.state ?? "", stateName: j.otGeo.stateName ?? "", continent: j.otGeo.continent };
  await ctx.route((url) => SETTINGS.oneTrustGeoHosts.includes(url.hostname) && url.pathname.includes("/geo/location"), (route) => {
    const u = new URL(route.request().url());
    const cb = u.searchParams.get("callback") || "jsonFeed";
    route.fulfill({
      status: 200,
      contentType: "application/javascript",
      headers: { "access-control-allow-origin": "*" },
      body: `${cb.replace(/[^\w$.]/g, "")}(${JSON.stringify(payload)});`,
    });
  });
}

function findKey(o: any, re: RegExp, depth = 0): unknown {
  if (!o || typeof o !== "object" || depth > 3) return undefined;
  for (const [k, v] of Object.entries(o)) {
    if (re.test(k) && (typeof v === "boolean" || typeof v === "string" || typeof v === "number")) return v;
  }
  for (const v of Object.values(o)) {
    if (v && typeof v === "object" && !Array.isArray(v)) { const r = findKey(v, re, depth + 1); if (r !== undefined) return r; }
  }
  return undefined;
}

/** Cookie name → group id and group names, from DomainData (in-page or captured JSON). Parsed defensively. */
export function cookieGroupsFromDomainData(dd: any): { cookieGroups: Record<string, string>; groupNames: Record<string, string>; cookieDescriptions: Record<string, string> } {
  const cookieGroups: Record<string, string> = {};
  const cookieDescriptions: Record<string, string> = {};
  const groupNames: Record<string, string> = {};
  const groups: any[] = dd?.Groups || dd?.DomainData?.Groups || [];
  const walk = (g: any, parentId?: string) => {
    const id = g?.OptanonGroupId || g?.CustomGroupId || parentId;
    if (!id) return;
    if (g.GroupName) groupNames[id] = String(g.GroupName);
    const cookies = [...(g.Cookies || g.FirstPartyCookies || [])];
    for (const h of g.Hosts || []) cookies.push(...(h.Cookies || []));
    for (const c of cookies) {
      const name = c?.Name || c?.name;
      if (name && !cookieGroups[name]) cookieGroups[name] = id;
      const desc = String(c?.description ?? c?.Description ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (name && desc && !cookieDescriptions[name]) cookieDescriptions[name] = desc.slice(0, 400);
    }
    for (const sub of g.SubGroups || g.Children || []) walk(sub, id);
  };
  for (const g of groups) walk(g);
  return { cookieGroups, groupNames, cookieDescriptions };
}

/** Read OneTrust state from the page and combine with captured config. */
export async function observeOneTrust(page: Page, rec: OneTrustRecorder, geoOverridden: boolean): Promise<OneTrustObservation> {
  const inPage: any = await page.evaluate(() => {
    const w = window as any;
    const stub = document.querySelector("script[data-domain-script]") as HTMLScriptElement | null;
    let dd: any = null;
    try { dd = w.OneTrust?.GetDomainData?.() ?? null; } catch { dd = null; }
    // Keep only what we need (DomainData can be large).
    const groups = dd?.Groups?.map((g: any) => ({
      OptanonGroupId: g.OptanonGroupId, CustomGroupId: g.CustomGroupId, GroupName: g.GroupName,
      Cookies: (g.Cookies || g.FirstPartyCookies || []).map((c: any) => ({ Name: c.Name })),
      Hosts: (g.Hosts || []).map((h: any) => ({ Cookies: (h.Cookies || []).map((c: any) => ({ Name: c.Name })) })),
      SubGroups: (g.SubGroups || g.Children || []).map((s: any) => ({
        OptanonGroupId: s.OptanonGroupId, GroupName: s.GroupName,
        Cookies: (s.Cookies || s.FirstPartyCookies || []).map((c: any) => ({ Name: c.Name })),
        Hosts: (s.Hosts || []).map((h: any) => ({ Cookies: (h.Cookies || []).map((c: any) => ({ Name: c.Name })) })),
      })),
    }));
    return {
      domainScript: stub?.getAttribute("data-domain-script") || undefined,
      sdkVersion: w.OneTrust?.version || w.Optanon?.version || (dd && (dd.ScriptVersion || dd.Version)) || undefined,
      activeGroups: typeof w.OnetrustActiveGroups === "string" ? w.OnetrustActiveGroups : typeof w.OptanonActiveGroups === "string" ? w.OptanonActiveGroups : undefined,
      groups,
      gpc: dd ? Object.entries(dd).filter(([k, v]) => /gpc/i.test(k) && typeof v !== "object").map(([k, v]) => [k, v]) : [],
      consentModel: dd?.ConsentModel?.Name ?? (typeof dd?.ConsentModel === "string" ? dd.ConsentModel : undefined),
      consentFlags: dd ? Object.entries(dd).filter(([k, v]) => v === true && /(AcceptAllCookies|CloseShouldAcceptAllCookies)$/.test(k)).map(([k]) => k) : [],
    };
  }).catch(() => ({} as any));

  const obs: OneTrustObservation = { configUrls: [...new Set(rec.configUrls)] };
  obs.domainScriptId = inPage.domainScript || rec.domainScriptId;
  obs.sdkVersion = inPage.sdkVersion ? String(inPage.sdkVersion) : undefined;
  obs.geoResponse = rec.geoResponse;
  obs.geoOverridden = geoOverridden;
  if (inPage.activeGroups) obs.activeGroups = String(inPage.activeGroups).split(",").map((s) => s.trim()).filter(Boolean);

  const ruleId = rec.ruleId;
  if (ruleId) {
    obs.ruleId = ruleId;
    const rules: any[] = rec.ruleSet?.RuleSet || [];
    const rule = rules.find((r) => String(r.Id).toLowerCase() === ruleId.toLowerCase());
    if (rule) { obs.ruleName = rule.Name; obs.ruleType = rule.Type ?? rule.TemplateType; }
  }
  if (!obs.ruleType && rec.ruleData) {
    const t = findKey(rec.ruleData, /^(TemplateType|RuleType|Type)$/);
    if (typeof t === "string") obs.ruleType = t;
  }
  const fromPage = inPage.groups ? cookieGroupsFromDomainData({ Groups: inPage.groups }) : null;
  const fromJson = rec.ruleData ? cookieGroupsFromDomainData(rec.ruleData.DomainData ?? rec.ruleData) : null;
  const best = fromPage && Object.keys(fromPage.cookieGroups).length ? fromPage : fromJson;
  if (best) {
    obs.cookieGroups = best.cookieGroups; obs.groupNames = { ...fromJson?.groupNames, ...best.groupNames };
    const desc = { ...fromJson?.cookieDescriptions, ...best.cookieDescriptions };
    if (Object.keys(desc).length) obs.cookieDescriptions = desc;
  }
  // Banner behaviour: consent model, and whether browsing, scrolling, clicking or closing counts as accepting.
  const dd = rec.ruleData?.DomainData ?? rec.ruleData;
  const model = inPage.consentModel ?? dd?.ConsentModel?.Name ?? (typeof dd?.ConsentModel === "string" ? dd.ConsentModel : undefined);
  if (model) obs.consentModel = String(model);
  const flags: string[] = inPage.consentFlags?.length ? inPage.consentFlags
    : dd && typeof dd === "object" ? Object.entries(dd).filter(([k, v]) => v === true && /(AcceptAllCookies|CloseShouldAcceptAllCookies)$/.test(k)).map(([k]) => k) : [];
  if (flags.length) obs.consentFlags = flags;
  const gpcVal = inPage.gpc?.[0]?.[1] ?? (rec.ruleData ? findKey(rec.ruleData, /gpc/i) : undefined);
  if (gpcVal !== undefined) obs.gpcEnabledInRule = gpcVal === true || gpcVal === "true" || gpcVal === 1;
  return obs;
}

/** Parse the `groups=` part of an OptanonConsent cookie value (only the group flags are kept). */
export function parseOptanonConsent(value: string): Record<string, string> | undefined {
  try {
    const params = new URLSearchParams(value);
    const g = params.get("groups");
    if (!g) return undefined;
    const out: Record<string, string> = {};
    for (const part of g.split(",")) {
      const [id, flag] = part.split(":");
      if (id) out[id] = flag ?? "";
    }
    return out;
  } catch { return undefined; }
}
