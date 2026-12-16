import { getDomain } from "tldts";
import { NON_ESSENTIAL, SALE_SHARE } from "./config";
import { categoryForOneTrustGroup } from "./kb";
import type { Category, Confidence, ControlLook, DesignProbe, Finding, Jurisdiction, ObservedCookie, ObservedRequest, Redirect, ScenarioId, ScenarioResult, Severity, SiteScan, SiteStatus } from "./types";

export type CheckKind = "compliance" | "configuration" | "scanner";

/** Check catalogue: id → title + default severity. The dashboard reads titles from here. */
/** Checks whose subject is a cookie name (the Cookies page lists these per cookie). */
export const COOKIE_CHECKS = new Set(["PRECONSENT_NONESSENTIAL_COOKIE", "COOKIE_AFTER_REJECT", "EXCESSIVE_COOKIE_LIFETIME",
  "ONETRUST_GROUP_NOT_ENFORCED", "COOKIE_NOT_IN_ONETRUST", "MISCATEGORIZED_COOKIE", "UNCLASSIFIED_COOKIE"]);

export const CHECKS: Record<string, { title: string; severity: Severity; help: string; kind?: CheckKind; confidence?: Confidence | "cookie" }> = {
  BANNER_MISSING: { title: "No consent banner", severity: "high", help: "Non-essential cookies or trackers were seen, but no consent banner was shown.", kind: "compliance", confidence: "check" },
  PRECONSENT_NONESSENTIAL_COOKIE: { title: "Non-essential cookie before consent", severity: "high", help: "Cookie set before the visitor made any choice.", kind: "compliance", confidence: "cookie" },
  PRECONSENT_TRACKER_REQUEST: { title: "Tracker request before consent", severity: "high", help: "A tracking service was contacted before the visitor made any choice.", kind: "compliance", confidence: "confirmed" },
  CONSENT_MODE_DEFAULT_GRANTED: { title: "Google Consent Mode granted by default", severity: "high", help: "Google requests sent before consent say storage is granted (gcs not G100).", kind: "compliance", confidence: "confirmed" },
  NO_REJECT_FIRST_LAYER: { title: "No reject button on the banner", severity: "medium", help: "Rejecting needs a second layer (settings), while accepting takes one click.", kind: "compliance", confidence: "check" },
  REJECT_PATH_UNKNOWN: { title: "Could not find a way to reject", severity: "medium", help: "The scanner found no reject or opt-out control. Check by hand; add a reject selector for the site if needed.", kind: "scanner", confidence: "check" },
  COOKIE_AFTER_REJECT: { title: "Cookie set after reject / opt-out", severity: "high", help: "A cookie that needs consent was set or refreshed after the visitor rejected.", kind: "compliance", confidence: "cookie" },
  TRACKER_AFTER_REJECT: { title: "Tracker request after reject / opt-out", severity: "high", help: "A tracking service was contacted after the visitor rejected.", kind: "compliance", confidence: "confirmed" },
  REJECT_NOT_PERSISTED: { title: "Reject choice not remembered", severity: "medium", help: "The banner came back after reloading the page.", kind: "compliance", confidence: "likely" },
  GPC_NOT_HONORED: { title: "Global Privacy Control not honored", severity: "high", help: "With the GPC signal on, sale/share cookies or trackers still ran.", kind: "compliance", confidence: "confirmed" },
  DNSS_LINK_MISSING: { title: "No “Do Not Sell or Share” link", severity: "high", help: "The site uses sale/share (advertising) tracking but has no opt-out link.", kind: "compliance", confidence: "check" },
  PRIVACY_POLICY_LINK_MISSING: { title: "No privacy policy link", severity: "low", help: "No privacy policy link was found on the start page.", kind: "compliance", confidence: "check" },
  EXCESSIVE_COOKIE_LIFETIME: { title: "Consent cookie lifetime over 13 months", severity: "low", help: "A non-essential cookie lasts more than 395 days.", kind: "compliance", confidence: "cookie" },
  GEO_RULE_MISMATCH: { title: "Wrong OneTrust geolocation rule", severity: "high", help: "OneTrust served a rule whose type does not fit this jurisdiction.", kind: "compliance", confidence: "confirmed" },
  ONETRUST_GROUP_NOT_ENFORCED: { title: "Cookie not blocked by its OneTrust category", severity: "medium", help: "OneTrust lists the cookie in a category that was off, but the cookie was set anyway.", kind: "compliance", confidence: "confirmed" },
  MISCATEGORIZED_COOKIE: { title: "Cookie possibly in the wrong OneTrust category", severity: "medium", help: "OneTrust's category is less strict than the cookie knowledge base suggests.", kind: "configuration", confidence: "likely" },
  COOKIE_NOT_IN_ONETRUST: { title: "Cookie missing from OneTrust", severity: "low", help: "The cookie is not in OneTrust's cookie list, so OneTrust cannot categorise or block it.", kind: "configuration", confidence: "confirmed" },
  UNCLASSIFIED_COOKIE: { title: "Unclassified cookie", severity: "low", help: "Not in the cookie knowledge base or in OneTrust. Privacy team to classify.", kind: "configuration", confidence: "confirmed" },
  GEO_METHOD_DISAGREE: { title: "Real location and OneTrust override disagree", severity: "low", help: "The OneTrust rule served on real egress differs from the one served with the geolocation override.", kind: "configuration", confidence: "confirmed" },
  HOST_SWITCH: { title: "Host switch on the same domain", severity: "info", help: "The listed host sends visitors to another host of the same domain (for example example.com → www.example.com). A cookie banner set up for one host may not show, or may not keep the visitor's choice, on the other. Not a failure: check that the banner's domain setup covers the host visitors end up on.", kind: "scanner", confidence: "confirmed" },
  REDIRECTS_OFF_SITE: { title: "Redirects to another host", severity: "info", help: "The start URL redirects to a different host. Only pages on this host are assessed for it: when it has none, the site is Redirected and not assessed; the target is assessed as its own site.", kind: "scanner", confidence: "confirmed" },
  SCAN_BLOCKED: { title: "Scan blocked", severity: "info", help: "Bot protection or an error page stopped the scan. Admins: consider allowlisting the scanner.", kind: "scanner", confidence: "likely" },
  SCAN_ERROR: { title: "Scan error", severity: "info", help: "Part of the scan failed.", kind: "scanner", confidence: "confirmed" },
  ASYMMETRIC_CHOICE: { title: "Reject is less prominent than accept", severity: "medium", help: "Rejecting should be as easy and as visible as accepting. The reject control is smaller, fainter, or styled as a plain link next to an accept button.", kind: "compliance", confidence: "likely" },
  PRETICKED_CATEGORIES: { title: "Optional cookies switched on by default", severity: "high", help: "Before any choice, optional categories were already switched on, in the settings layer or in OneTrust's active groups. Consent must be opt-in.", kind: "compliance", confidence: "confirmed" },
  IMPLIED_CONSENT: { title: "Consent assumed without a click", severity: "high", help: "Browsing to another page, scrolling or continuing to use the site was treated as consent.", kind: "compliance", confidence: "likely" },
  CLOSE_MEANS_ACCEPT: { title: "Closing the banner counts as accepting", severity: "high", help: "Clicking the banner's close (×) button switched on optional cookies or tracking.", kind: "compliance", confidence: "confirmed" },
  COOKIE_WALL: { title: "Banner blocks the site with no reject option", severity: "medium", help: "The banner covers the page so the site can't be used, and only accept (or settings) is offered on it.", kind: "compliance", confidence: "likely" },
  WITHDRAW_LINK_MISSING: { title: "No way to change the cookie choice later", severity: "medium", help: "After accepting, no cookie-settings link or floating button was found. Withdrawing consent must be as easy as giving it.", kind: "compliance", confidence: "check" },
  LINK_BROKEN: { title: "Privacy or consent link doesn't work", severity: "medium", help: "A privacy, cookie-policy, Do Not Sell or banner link returns an error, a not-found page, or doesn't load.", kind: "compliance", confidence: "likely" },
  LINK_TARGET_UNEXPECTED: { title: "Link doesn't lead to the expected page", severity: "low", help: "A privacy or cookie-policy link opens a page whose title and address don't mention privacy or cookies.", kind: "compliance", confidence: "check" },
  SITE_NOT_LIVE: { title: "Site not live", severity: "info", help: "The site did not resolve, or showed a not-found or parked page.", kind: "scanner", confidence: "likely" },
};

const SEV_ORDER: Severity[] = ["critical", "high", "medium", "low", "info"];

/** Effective category: OneTrust's category when the site's OneTrust lists the cookie, else the knowledge base. */
export function effectiveCategory(c: ObservedCookie, groupNames?: Record<string, string>): Category {
  if (c.otCategory) {
    const cat = categoryForOneTrustGroup(c.otCategory, groupNames?.[c.otCategory]);
    if (cat !== "unknown") {
      // Never let a less strict OneTrust category hide a known tracker cookie.
      if (cat === "necessary" || cat === "functional") return NON_ESSENTIAL.includes(c.kbCategory) ? c.kbCategory : cat;
      return cat;
    }
  }
  return c.kbCategory;
}

/** Why a reject control is less prominent than accept; empty when they are comparable. */
export function asymmetry(accept: ControlLook, reject: ControlLook): string[] {
  const why: string[] = [];
  const area = (c: ControlLook) => Math.max(1, c.width * c.height);
  if (area(reject) < 0.5 * area(accept)) why.push(`reject is ${Math.round((area(reject) / area(accept)) * 100)}% of the accept button's size`);
  if (accept.filled && !reject.filled && !reject.bordered) why.push("accept is a filled button; reject looks like plain text or a link");
  if (accept.fontSize > 0 && reject.fontSize < 0.8 * accept.fontSize) why.push(`reject text ${reject.fontSize}px vs accept ${accept.fontSize}px`);
  if (reject.contrast < 3 && accept.contrast >= 4.5) why.push(`reject text is faint (contrast ${reject.contrast}:1 vs ${accept.contrast}:1)`);
  return why;
}

const NECESSARY_LABEL = /(necessary|essential|required|strictly|notwendig|erforderlich|unbedingt|legitimate interest|berechtigtes interesse|always active|immer aktiv|toujours actif)/i;

const CONF_ORDER: Confidence[] = ["confirmed", "likely", "check"];
const bestConfidence = (l: Confidence[]): Confidence => CONF_ORDER.find((c) => l.includes(c)) ?? "likely";

/** Confirmed when the category came from the site's OneTrust, the reviewed overrides or the vendor's own domain. */
export function cookieConfidence(c: ObservedCookie, groupNames?: Record<string, string>): Confidence {
  if (c.otCategory) {
    const ot = categoryForOneTrustGroup(c.otCategory, groupNames?.[c.otCategory]);
    if (ot !== "unknown" && ot === effectiveCategory(c, groupNames)) return "confirmed";
  }
  return c.kbMatch === "reviewed" || c.kbMatch === "domain" ? "confirmed" : "likely";
}

/** Fill in confidence where a finding has none (status findings, or scans made before confidence existed). */
export function withConfidence(f: Finding): Finding {
  if (f.confidence) return f;
  const def = CHECKS[f.checkId]?.confidence;
  return { ...f, confidence: def === "cookie" || !def ? "likely" : def };
}

/** Counts toward status when counting confirmed findings only. */
export function countsWhenConfirmedOnly(f: Finding): boolean {
  return (CHECKS[f.checkId]?.kind ?? "compliance") === "compliance" && withConfidence(f).confidence === "confirmed";
}

function denied(r: ObservedRequest): boolean {
  return r.consentMode?.gcs === "G100";
}

function sevFor(cat: Category, high: Severity = "high"): Severity {
  return cat === "marketing" ? high : "medium";
}

export interface CheckInput {
  design?: DesignProbe;
  jurisdiction: Jurisdiction;
  scenarios: Partial<Record<ScenarioId, ScenarioResult>>;
  overrideRuleId?: string;
  redirect?: Redirect;
}

const hostOf = (u: string) => { try { return new URL(u).host; } catch { return u; } };

/** What a redirect from the listed site's URL to `to` is. */
export function describeRedirect(siteUrl: string, to: string, ownStart?: string): Redirect {
  const from = hostOf(siteUrl), toHost = hostOf(to);
  const dom = (h: string) => getDomain(h.replace(/:\d+$/, "")) || h.replace(/:\d+$/, "");
  return { to, from, ownStart, sameDomain: from !== toHost && dom(from) === dom(toHost) };
}

/** Info findings for a start page that redirects to another host. */
export function redirectFindings(r: Redirect): Finding[] {
  const out = [redirectFinding(r)];
  if (r.sameDomain && r.from) {
    const to = hostOf(r.to);
    out.push({
      checkId: "HOST_SWITCH", severity: "info", subject: `${r.from} → ${to}`, source: "rule", confidence: "confirmed", evidence: { from: r.from, to: r.to },
      message: `${r.from} sends visitors to ${to}. A cookie banner set up for ${r.from} may not show, or may not keep the visitor's choice, on ${to}. Not a failure: check that the banner's domain setup covers ${to}.`,
    });
  }
  return out;
}

function redirectFinding(r: Redirect): Finding {
  return {
    checkId: "REDIRECTS_OFF_SITE", severity: "info", subject: hostOf(r.to), source: "rule", confidence: "confirmed", evidence: { finalUrl: r.to, ownStart: r.ownStart },
    message: r.ownStart ? `Start page redirects to ${r.to}. Scanned this host's own pages instead, starting at ${r.ownStart}.`
      : `Start page redirects to ${r.to}, and this host has no pages of its own. Not assessed here: the target is assessed as its own site.`,
  };
}

export function runChecks(input: CheckInput): Finding[] {
  const { jurisdiction: j, scenarios: S } = input;
  const out: Finding[] = [];
  const add = (checkId: string, subject: string, message: string, evidence: Record<string, unknown>, scenario?: ScenarioId, severity?: Severity, confidence?: Confidence) => {
    const def = CHECKS[checkId].confidence;
    out.push({ checkId, severity: severity ?? CHECKS[checkId].severity, subject, scenario, message, evidence, source: "rule",
      confidence: confidence ?? (def === "cookie" || !def ? "likely" : def) });
  };
  const ckConf = (list: ObservedCookie[]) => bestConfidence(list.map((c) => cookieConfidence(c, groupNames)));
  const s0 = S.S0, s1 = S.S1, s2 = S.S2, s3 = S.S3;
  if (!s0) return out;
  const ot = s0.cmp.onetrust ?? s1?.cmp.onetrust ?? s2?.cmp.onetrust;
  const groupNames = ot?.groupNames;
  const optIn = j.regime === "opt-in";
  const scope: Category[] = optIn ? NON_ESSENTIAL : SALE_SHARE;
  const cat = (c: ObservedCookie) => effectiveCategory(c, groupNames);

  if (input.redirect) out.push(...redirectFindings(input.redirect));

  const allCookies = [s0, s2, s3, s1].filter(Boolean).flatMap((s) => s!.cookies);
  const trackerReqs = (s?: ScenarioResult) => (s?.requests ?? []).filter((r) => r.tracker && !r.loader && scope.includes(r.tracker.category));
  const scopeCookies = (s?: ScenarioResult) => (s?.cookies ?? []).filter((c) => scope.includes(cat(c)));
  const anyInScope = allCookies.some((c) => scope.includes(cat(c))) || [s0, s2].some((s) => trackerReqs(s).length > 0);

  const byName = <T extends { name: string }>(list: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of list) m.set(x.name, [...(m.get(x.name) || []), x]);
    return m;
  };
  const byVendor = (list: ObservedRequest[]) => {
    const m = new Map<string, ObservedRequest[]>();
    for (const r of list) m.set(r.tracker!.vendor, [...(m.get(r.tracker!.vendor) || []), r]);
    return m;
  };
  const cookieEv = (list: ObservedCookie[]) => ({
    domains: [...new Set(list.map((c) => c.domain))], category: cat(list[0]), kbCategory: list[0].kbCategory,
    kbPlatform: list[0].kbPlatform, kbMatch: list[0].kbMatch, kbHint: list[0].kbHint, otGroup: list[0].otCategory,
    firstSeenPage: list[0].firstSeenPage, expiresDays: list[0].expiresDays,
  });
  const reqEv = (list: ObservedRequest[]) => ({
    category: list[0].tracker!.category, hosts: [...new Set(list.map((r) => r.host))], urls: list.slice(0, 5).map((r) => r.url),
    pages: [...new Set(list.map((r) => r.page))].slice(0, 5), consentMode: list.find((r) => r.consentMode)?.consentMode,
  });

  // --- Before any choice (S0)
  if (optIn) {
    if (!s0.cmp.bannerShown && anyInScope) {
      add("BANNER_MISSING", "-", "No consent banner was shown, but cookies or trackers that need consent were found.", { cmp: s0.cmp.vendor }, "S0");
    }
    for (const [name, list] of byName(scopeCookies(s0))) {
      add("PRECONSENT_NONESSENTIAL_COOKIE", name, `${name} (${cat(list[0])}) was set before any choice.`, cookieEv(list), "S0", sevFor(cat(list[0])), ckConf(list));
    }
    for (const [vendor, list] of byVendor(trackerReqs(s0))) {
      const cookieless = list.every(denied);
      add("PRECONSENT_TRACKER_REQUEST", vendor,
        cookieless ? `${vendor} was contacted before any choice, with Consent Mode denied (cookieless ping).` : `${vendor} was contacted before any choice.`,
        reqEv(list), "S0", cookieless ? "low" : sevFor(list[0].tracker!.category));
    }
    const granted = s0.requests.filter((r) => r.consentMode?.gcs && /^G1[01]{2}$/.test(r.consentMode.gcs) && r.consentMode.gcs !== "G100");
    if (granted.length) {
      add("CONSENT_MODE_DEFAULT_GRANTED", "Google", `Google requests before consent had gcs=${granted[0].consentMode!.gcs}.`,
        { gcs: [...new Set(granted.map((r) => r.consentMode!.gcs))], urls: granted.slice(0, 5).map((r) => r.url) }, "S0");
    }
  }

  // --- Reject / opt-out path (S1)
  if (s1 && !s1.blocked) {
    const cmp = s1.cmp;
    const hasDnss = s0.links.dnss.length > 0;
    if (cmp.bannerShown || optIn) {
      if (cmp.bannerShown && !cmp.rejectFound) {
        add("REJECT_PATH_UNKNOWN", "-", "A banner was shown but the scanner found no reject control.", { cmp: cmp.vendor, clickResult: cmp.clickResult }, "S1");
      } else if (cmp.bannerShown && cmp.rejectFound && cmp.rejectMethod?.startsWith("preference-center") && optIn) {
        add("NO_REJECT_FIRST_LAYER", "-", "Reject is only available in the settings layer.", { method: cmp.rejectMethod }, "S1");
      }
    }
    if (!optIn && !cmp.rejectFound && !hasDnss && anyInScope) {
      add("DNSS_LINK_MISSING", "-", "Advertising (sale/share) tracking was found, but no “Do Not Sell or Share” link or opt-out control.", { links: s0.links }, "S0");
    }
    if (cmp.clicked === "reject") {
      for (const [name, list] of byName(scopeCookies(s1).filter((c) => c.setAfterAction))) {
        add("COOKIE_AFTER_REJECT", name, `${name} (${cat(list[0])}) was set after ${optIn ? "reject" : "opt-out"}.`, cookieEv(list), "S1", "high", ckConf(list));
      }
      for (const [vendor, list] of byVendor(trackerReqs(s1).filter((r) => r.afterAction && !denied(r)))) {
        add("TRACKER_AFTER_REJECT", vendor, `${vendor} was contacted after ${optIn ? "reject" : "opt-out"}.`, reqEv(list), "S1", "high");
      }
      if (cmp.bannerReappearedAfterReload) {
        add("REJECT_NOT_PERSISTED", "-", "The banner came back after reject and reload.", { method: cmp.rejectMethod }, "S1");
      }
    }
  }

  // --- GPC (S3), opt-out regimes
  if (!optIn && s3 && !s3.blocked) {
    const ck = scopeCookies(s3);
    const rq = trackerReqs(s3).filter((r) => !denied(r));
    if (ck.length || rq.length) {
      add("GPC_NOT_HONORED", "-", `With GPC on: ${ck.length} sale/share cookie(s), ${byVendor(rq).size} advertising vendor(s).`,
        { cookies: [...new Set(ck.map((c) => c.name))], vendors: [...byVendor(rq).keys()], activeGroups: s3.cmp.onetrust?.activeGroups }, "S3",
        undefined, rq.length ? "confirmed" : ckConf(ck));
    } else if (ot && ot.gpcEnabledInRule === false && anyInScope) {
      add("GPC_NOT_HONORED", "OneTrust rule", "The OneTrust rule served here has GPC turned off.", { ruleId: ot.ruleId, ruleName: ot.ruleName }, "S3", "medium");
    }
  }

  // --- Cookie lifetime (EU)
  if (optIn) {
    const long = [s2, s0].filter(Boolean).flatMap((s) => s!.cookies).filter((c) => NON_ESSENTIAL.includes(cat(c)) && (c.expiresDays ?? 0) > 395);
    for (const [name, list] of byName(long)) {
      add("EXCESSIVE_COOKIE_LIFETIME", name, `${name} lasts ${list[0].expiresDays} days.`, cookieEv(list), list[0] && s2?.cookies.includes(list[0]) ? "S2" : "S0", undefined, ckConf(list));
    }
  }

  if (s0.links.privacy.length === 0) add("PRIVACY_POLICY_LINK_MISSING", "-", "No privacy policy link on the start page.", {}, "S0");

  // --- OneTrust configuration checks
  if (ot) {
    if (ot.ruleType) {
      const t = ot.ruleType.toUpperCase();
      const okEU = /GDPR|IAB|TCF|OPT.?IN|EU/.test(t);
      const okUS = /CCPA|CPRA|US|GPP|OPT.?OUT|GDPR|IAB|TCF|OPT.?IN/.test(t);
      const mismatch = optIn ? !okEU : j.regime === "opt-out" ? !okUS : false;
      if (mismatch) add("GEO_RULE_MISMATCH", ot.ruleName || ot.ruleId || "-", `OneTrust served rule “${ot.ruleName ?? ot.ruleId}” (type ${ot.ruleType}) for ${j.id}.`,
        { ruleId: ot.ruleId, ruleName: ot.ruleName, ruleType: ot.ruleType, geo: ot.geoResponse }, "S0");
    }
    if (input.overrideRuleId && ot.ruleId && input.overrideRuleId.toLowerCase() !== ot.ruleId.toLowerCase()) {
      add("GEO_METHOD_DISAGREE", "-", `Real location got rule ${ot.ruleId}; the geolocation override got ${input.overrideRuleId}.`,
        { realRule: ot.ruleId, overrideRule: input.overrideRuleId }, "S0");
    }
    const flagged = new Set(out.filter((f) => ["PRECONSENT_NONESSENTIAL_COOKIE", "COOKIE_AFTER_REJECT"].includes(f.checkId)).map((f) => `${f.scenario}|${f.subject}`));
    for (const s of [s0, s1]) {
      if (!s || s.blocked) continue;
      const active = s.scenario === "S1" ? activeFromConsent(s) : s.cmp.onetrust?.activeGroups;
      if (!active?.length) continue;
      const list = s.cookies.filter((c) => c.otCategory && !active.includes(c.otCategory) && (s.scenario === "S0" || c.setAfterAction));
      for (const [name, l] of byName(list)) {
        if (flagged.has(`${s.scenario}|${name}`)) continue;
        add("ONETRUST_GROUP_NOT_ENFORCED", name, `${name} is in OneTrust group ${l[0].otCategory} (${groupNames?.[l[0].otCategory!] ?? "?"}), which was off, but it was set.`,
          { ...cookieEv(l), activeGroups: active }, s.scenario);
      }
    }
    if (ot.cookieGroups && Object.keys(ot.cookieGroups).length) {
      const seen = byName(allCookies);
      for (const [name, list] of seen) {
        const c = list[0];
        if (!c.otCategory) {
          if (c.kbCategory === "necessary") continue;
          add("COOKIE_NOT_IN_ONETRUST", name, `${name} is not in OneTrust's cookie list.`, cookieEv(list), undefined,
            NON_ESSENTIAL.includes(c.kbCategory) ? "medium" : "low");
          continue;
        }
        const otCat = categoryForOneTrustGroup(c.otCategory, groupNames?.[c.otCategory]);
        const rank = (x: Category) => ({ necessary: 0, functional: 1, unknown: 1, analytics: 2, personalization: 2, marketing: 3 }[x]);
        if (c.kbCategory !== "unknown" && rank(otCat) < rank(c.kbCategory) && NON_ESSENTIAL.includes(c.kbCategory)) {
          add("MISCATEGORIZED_COOKIE", name, `${name} is in OneTrust “${groupNames?.[c.otCategory] ?? c.otCategory}” but the knowledge base says ${c.kbCategory}${c.kbPlatform ? ` (${c.kbPlatform})` : ""}.`,
            cookieEv(list), undefined, undefined, list.some((x) => x.kbMatch === "reviewed" || x.kbMatch === "domain") ? "likely" : "check");
        }
      }
    }
  }
  for (const [name, list] of byName(allCookies)) {
    if (cat(list[0]) === "unknown" && !list[0].otCategory) {
      if (ot?.cookieGroups && Object.keys(ot.cookieGroups).length) continue; // already reported as COOKIE_NOT_IN_ONETRUST
      add("UNCLASSIFIED_COOKIE", name, `${name} is not in the knowledge base.`, cookieEv(list));
    }
  }

  // --- Dark patterns and links
  const d = input.design;
  if (j.regime !== "reference") {
    if (d?.accept && d.reject) {
      const why = asymmetry(d.accept, d.reject);
      if (why.length) add("ASYMMETRIC_CHOICE", "-", `Reject (“${d.reject.text}”) is less prominent than accept (“${d.accept.text}”): ${why.join("; ")}.`,
        { accept: d.accept, reject: d.reject, reasons: why, screenshots: d.screenshots }, "S0");
    }
    for (const l of s0.linkChecks ?? []) {
      const where = l.kind === "dnss" ? "Do Not Sell" : l.kind === "cookie-policy" ? "Cookie policy" : l.kind === "privacy" ? "Privacy" : "Banner";
      const subject = l.href.replace(/[?#].*$/, "");
      if (!l.ok) {
        add("LINK_BROKEN", subject, `${where} link “${l.text || l.href}” doesn't work: ${l.problem}.`, { ...l }, "S0",
          l.kind === "banner" ? "low" : "medium", /^HTTP 4(04|10)$/.test(l.problem ?? "") ? "confirmed" : "likely");
      } else if (l.unexpectedTarget) {
        add("LINK_TARGET_UNEXPECTED", subject, `${where} link “${l.text}” opens “${l.title ?? l.finalUrl}”, which doesn't look like a ${l.kind === "privacy" ? "privacy" : "cookie"} page.`, { ...l }, "S0");
      }
    }
  }
  if (optIn) {
    const otOn = (s0.cmp.onetrust?.activeGroups ?? []).filter((g) => NON_ESSENTIAL.includes(categoryForOneTrustGroup(g, groupNames?.[g])));
    const ticked = (d?.toggles?.items ?? []).filter((t) => t.checked && !t.disabled && t.label && !NECESSARY_LABEL.test(t.label));
    if (otOn.length && s0.cmp.bannerShown) {
      add("PRETICKED_CATEGORIES", "OneTrust", `Before any choice, OneTrust had these optional groups active: ${otOn.map((g) => `${g}${groupNames?.[g] ? ` (${groupNames[g]})` : ""}`).join(", ")}.`,
        { activeGroups: s0.cmp.onetrust?.activeGroups, optional: otOn }, "S0", undefined, "confirmed");
    } else if (ticked.length) {
      add("PRETICKED_CATEGORIES", "-", `Switched on by default in the settings layer: ${ticked.map((t) => `“${t.label}”`).join(", ")}.`,
        { via: d?.toggles?.via, switches: d?.toggles?.items, screenshots: d?.screenshots }, "S0", undefined, "likely");
    }

    const flags = ot?.consentFlags ?? [];
    const otImplied = /implied/i.test(ot?.consentModel ?? "") || flags.some((f) => /^(NextPage|Scroll|OnClick)AcceptAllCookies$/.test(f));
    const nav = d?.navigation;
    if (otImplied) {
      add("IMPLIED_CONSENT", "OneTrust", `OneTrust's rule treats browsing as consent (${[ot?.consentModel && `consent model “${ot.consentModel}”`, ...flags.filter((f) => !/Close/.test(f))].filter(Boolean).join(", ")}).`,
        { consentModel: ot?.consentModel, flags, ruleName: ot?.ruleName }, "S0", undefined, "confirmed");
    } else if (nav?.bannerGone && (nav.trackers.length || nav.cookies.length)) {
      add("IMPLIED_CONSENT", "-", `After going to another page without choosing, the banner disappeared and tracking started (${[...nav.trackers, ...nav.cookies].join(", ")}).`,
        { ...nav }, "S0", undefined, nav.trackers.length ? "confirmed" : "likely");
    } else if (d?.impliedWording) {
      add("IMPLIED_CONSENT", "wording", `The banner says “${d.impliedWording}”.`, { wording: d.impliedWording }, "S0", "medium", "check");
    }

    const ct = d?.closeTest;
    if (flags.includes("CloseShouldAcceptAllCookies")) {
      add("CLOSE_MEANS_ACCEPT", "OneTrust", "OneTrust's rule has “close banner accepts all cookies” turned on.", { flags, ruleName: ot?.ruleName }, "S0", undefined, "confirmed");
    } else if (ct && (ct.trackers.length || ct.cookies.length)) {
      add("CLOSE_MEANS_ACCEPT", "-", `After clicking close (${ct.method}), tracking started: ${[...ct.trackers, ...ct.cookies].join(", ")}.`,
        { ...ct }, "S0", undefined, ct.trackers.length ? "confirmed" : "likely");
    }

    if (d?.blocksPage && !d.reject && s0.cmp.bannerShown) {
      add("COOKIE_WALL", "-", `The banner covers the page${d.scrollLocked ? " and scrolling is locked" : ""}, and has no reject button.`,
        { blocksPage: d.blocksPage, scrollLocked: d.scrollLocked, accept: d.accept?.text, screenshots: d.screenshots }, "S0");
    }
    if (s2 && s2.cmp.clicked === "accept" && Array.isArray(s2.links.withdraw) && s2.links.withdraw.length === 0) {
      add("WITHDRAW_LINK_MISSING", "-", "After accepting, no cookie-settings link or button was found to change the choice.", {}, "S2");
    }
  }

  return dedupe(out);
}

function activeFromConsent(s: ScenarioResult): string[] | undefined {
  const g = s.cmp.onetrust?.consentGroups;
  if (g) return Object.entries(g).filter(([, v]) => v === "1").map(([k]) => k);
  return s.cmp.onetrust?.activeGroups;
}

function dedupe(list: Finding[]): Finding[] {
  const m = new Map<string, Finding>();
  for (const f of list) {
    const k = `${f.checkId}|${f.subject}|${f.scenario ?? ""}`;
    const prev = m.get(k);
    if (!prev || SEV_ORDER.indexOf(f.severity) < SEV_ORDER.indexOf(prev.severity)) m.set(k, f);
  }
  return [...m.values()].sort((a, b) => SEV_ORDER.indexOf(a.severity) - SEV_ORDER.indexOf(b.severity) || a.checkId.localeCompare(b.checkId) || a.subject.localeCompare(b.subject));
}

export type StatusMode = "all" | "confirmed";

/**
 * Status for one site × jurisdiction.
 * - all:       any high finding → non-compliant; any medium → at-risk.
 * - confirmed: only confirmed compliance findings count. If the only high or medium findings are
 *              likely, need a check, or are about configuration or the scanner, the site is needs-review.
 */
export function statusFor(scan: Pick<SiteScan, "live" | "findings" | "scenarios" | "error" | "redirect">, j: Jurisdiction, mode: StatusMode = "all"): SiteStatus {
  if (!scan.live.live) return "not-live";
  if (scan.redirect && !scan.redirect.ownStart) return "redirected";
  const s0 = scan.scenarios.find((s) => s.scenario === "S0");
  if (!s0 || s0.blocked) return "not-testable";
  if (j.regime === "reference") return "reference";
  if (scan.error && scan.scenarios.length < j.scenarios.length) return "unknown";
  const serious = (f: Finding) => f.severity === "critical" || f.severity === "high";
  const counted = mode === "all" ? scan.findings : scan.findings.filter(countsWhenConfirmedOnly);
  if (counted.some(serious)) return "non-compliant";
  if (counted.some((f) => f.severity === "medium")) return "at-risk";
  if (mode === "confirmed" && scan.findings.some((f) => serious(f) || f.severity === "medium")) return "needs-review";
  return "compliant";
}

/** Confidence on every finding, and both statuses. */
export function finishScoring(scan: SiteScan, j: Jurisdiction) {
  scan.findings = scan.findings.map(withConfidence);
  scan.status = statusFor(scan, j, "all");
  scan.statusConfirmed = statusFor(scan, j, "confirmed");
}
