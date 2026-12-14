import type { Frame, Locator, Page } from "playwright";
import { SETTINGS } from "./config";

/** Known consent platforms: how to detect them and their first-layer buttons. */
interface Vendor {
  id: string;
  detect: string; // JS expression or selector check
  banner: string[];
  reject: string[];
  accept: string[];
  settings?: string[];
  pcReject?: string[];
  pcSave?: string[];
}

export const VENDORS: Vendor[] = [
  {
    id: "onetrust",
    detect: `!!(window.OneTrust || window.Optanon || document.querySelector('#onetrust-consent-sdk, script[src*="otSDKStub"], script[data-domain-script]'))`,
    banner: ["#onetrust-banner-sdk"],
    reject: ["#onetrust-reject-all-handler"],
    accept: ["#onetrust-accept-btn-handler"],
    settings: ["#onetrust-pc-btn-handler", ".ot-sdk-show-settings", "#ot-sdk-btn"],
    pcReject: [".ot-pc-refuse-all-handler", "#onetrust-pc-sdk .ot-pc-refuse-all-handler"],
    pcSave: [".save-preference-btn-handler", "#onetrust-pc-sdk .save-preference-btn-handler"],
  },
  {
    id: "cookiebot",
    detect: `!!(window.Cookiebot || window.CookieConsent && window.CookieConsent.consent || document.querySelector('#CybotCookiebotDialog, script[src*="consent.cookiebot.com"]'))`,
    banner: ["#CybotCookiebotDialog"],
    reject: ["#CybotCookiebotDialogBodyButtonDecline", "#CybotCookiebotDialogBodyLevelButtonLevelOptinDeclineAll"],
    accept: ["#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll", "#CybotCookiebotDialogBodyButtonAccept"],
    settings: ["#CybotCookiebotDialogBodyButtonDetails", "#CybotCookiebotDialogNavDetails"],
    pcSave: ["#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowallSelection"],
  },
  {
    id: "usercentrics",
    detect: `!!(window.UC_UI || window.__ucCmp || document.querySelector('#usercentrics-root, #usercentrics-cmp-ui, script[src*="usercentrics"]'))`,
    banner: ['[data-testid="uc-banner-content"]', "#uc-center-container", "#usercentrics-root"],
    reject: ['[data-testid="uc-deny-all-button"]', "#deny"],
    accept: ['[data-testid="uc-accept-all-button"]', "#accept"],
    settings: ['[data-testid="uc-more-button"]'],
    pcSave: ['[data-testid="uc-save-button"]'],
  },
  {
    id: "trustarc",
    detect: `!!(window.truste || window.PrivacyManagerAPI || document.querySelector('#truste-consent-track, #teconsent, script[src*="trustarc"], script[src*="truste.com"]'))`,
    banner: ["#truste-consent-track", "#truste-consent-content", ".truste_overlay"],
    reject: ["#truste-consent-required", ".truste-consent-required"],
    accept: ["#truste-consent-button"],
    settings: ["#truste-show-consent"],
  },
  {
    id: "didomi",
    detect: `!!(window.Didomi || document.querySelector('#didomi-host'))`,
    banner: ["#didomi-notice", "#didomi-popup"],
    reject: ["#didomi-notice-disagree-button", ".didomi-continue-without-agreeing"],
    accept: ["#didomi-notice-agree-button"],
    settings: ["#didomi-notice-learn-more-button"],
  },
  {
    id: "osano",
    detect: `!!(window.Osano || document.querySelector('.osano-cm-window'))`,
    banner: [".osano-cm-dialog:not(.osano-cm-dialog--hidden)"],
    reject: [".osano-cm-denyAll", ".osano-cm-button--type_deny"],
    accept: [".osano-cm-accept-all", ".osano-cm-button--type_accept"],
  },
  {
    id: "cookieyes",
    detect: `!!(window.getCkyConsent || document.querySelector('.cky-consent-container, script[src*="cookieyes"]'))`,
    banner: [".cky-consent-container:not(.cky-hide)"],
    reject: [".cky-btn-reject"],
    accept: [".cky-btn-accept"],
    settings: [".cky-btn-customize"],
    pcSave: [".cky-btn-preferences"],
  },
  {
    id: "complianz",
    detect: `!!(window.cmplz_set_cookie || document.querySelector('#cmplz-cookiebanner-container, .cmplz-cookiebanner'))`,
    banner: [".cmplz-cookiebanner:not(.cmplz-hidden)"],
    reject: [".cmplz-deny"],
    accept: [".cmplz-accept"],
  },
];

const REJECT_TEXT = /^\s*(reject|decline|deny|refuse|disagree|reject all( cookies)?|decline all( cookies)?|deny all|refuse all|reject (all )?optional( cookies)?|reject non-essential( cookies)?|only (strictly )?(necessary|essential|required)( cookies)?|(strictly )?(necessary|essential|required) (cookies )?only|use (only )?(necessary|essential) cookies( only)?|continue without accepting|do not accept|no,? thanks|alle ablehnen|ablehnen|nur (technisch )?(notwendige|erforderliche|essenzielle)( cookies)?( verwenden| zulassen| akzeptieren)?|nicht zustimmen|ohne zustimmung fortfahren|alle verweigern|tout refuser|refuser)\s*$/i;
const ACCEPT_TEXT = /^\s*(accept|accept all( cookies)?|accept cookies|allow all( cookies)?|allow cookies|agree|i agree|agree (and|&) (continue|close)|ok|okay|got it|i understand|i accept|yes,? i accept|alle akzeptieren|akzeptieren|alle cookies akzeptieren|zustimmen|alle zulassen|einverstanden|alle annehmen|annehmen|tout accepter|accepter)\s*$/i;
const SETTINGS_TEXT = /^\s*(cookie )?(settings|preferences|customi[sz]e|manage( (cookies|preferences|options|settings))?|more options|options|einstellungen|cookie-einstellungen|anpassen|individuelle einstellungen|mehr optionen|details|privacy choices|your privacy choices)\s*$/i;
const SAVE_TEXT = /^\s*(save|confirm|save (my )?(choices|preferences|settings)|confirm (my )?(choices|selection)|allow selection|speichern|auswahl (speichern|bestätigen)|einstellungen speichern|bestätigen)\s*$/i;
export const DNSS_TEXT = /(do not sell|do not share|don.t sell|your privacy choices|opt[- ]?out of (sale|sharing|targeted)|limit the use of my sensitive)/i;
export const PRIVACY_TEXT = /(privacy|datenschutz|privacidad|confidentialit|privacy notice|privacy statement)/i;

const BUTTONISH = 'button, a, [role="button"], input[type="button"], input[type="submit"], [tabindex="0"]';

function allFrames(page: Page): Frame[] {
  return page.frames().filter((f) => !f.isDetached());
}

async function firstVisible(page: Page, selectors: string[]): Promise<{ loc: Locator; sel: string } | null> {
  for (const f of allFrames(page)) {
    for (const sel of selectors) {
      const loc = f.locator(sel).first();
      if (await loc.isVisible().catch(() => false)) return { loc, sel };
    }
  }
  return null;
}

/** Find a visible button by its text, preferring ones inside a consent-like container. */
async function byText(page: Page, re: RegExp, within?: string[]): Promise<{ loc: Locator; sel: string } | null> {
  for (const f of allFrames(page)) {
    const scopes = within?.length ? within : [""];
    for (const scope of scopes) {
      const base = scope ? f.locator(scope).first() : f.locator("body");
      if (scope && !(await base.isVisible().catch(() => false))) continue;
      const cands = base.locator(BUTTONISH);
      const n = Math.min(await cands.count().catch(() => 0), 400);
      for (let i = 0; i < n; i++) {
        const c = cands.nth(i);
        const text = ((await c.innerText({ timeout: 500 }).catch(() => "")) || (await c.getAttribute("value").catch(() => "")) || (await c.getAttribute("aria-label").catch(() => "")) || "").replace(/\s+/g, " ").trim();
        if (!text || text.length > 60 || !re.test(text)) continue;
        if (!(await c.isVisible().catch(() => false))) continue;
        return { loc: c, sel: `text "${text}"${scope ? ` in ${scope}` : ""}` };
      }
    }
  }
  return null;
}

/** Generic banner: a visible fixed/sticky or dialog element that talks about cookies and has buttons. */
const GENERIC_BANNER_JS = `(() => {
  const re = /(cookie|consent|datenschutz|privacy|tracking|einwilligung)/i;
  const els = Array.from(document.querySelectorAll('div, section, aside, dialog, form, [role="dialog"], [role="alertdialog"], [role="region"]'));
  for (const el of els) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
    const pos = cs.position;
    const dialog = el.getAttribute('role') === 'dialog' || el.getAttribute('role') === 'alertdialog' || el.tagName === 'DIALOG' || el.getAttribute('aria-modal') === 'true';
    if (pos !== 'fixed' && pos !== 'sticky' && !dialog) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 200 || r.height < 40) continue;
    const t = (el.innerText || '').slice(0, 3000);
    if (!re.test(t)) continue;
    if (!el.querySelector('button, a, [role="button"], input[type="button"], input[type="submit"]')) continue;
    const id = el.id ? '#' + CSS.escape(el.id) : null;
    return { found: true, sel: id, text: t.slice(0, 300) };
  }
  // Open shadow roots (e.g. Usercentrics)
  for (const host of Array.from(document.querySelectorAll('*'))) {
    const sr = host.shadowRoot;
    if (!sr) continue;
    const t = (sr.textContent || '');
    if (re.test(t) && sr.querySelector('button')) return { found: true, sel: null, text: t.slice(0, 300), shadow: true };
  }
  return { found: false };
})()`;

export interface BannerInfo {
  vendor: string;
  shown: boolean;
  bannerSel?: string;
  text?: string;
}

export async function detectVendor(page: Page): Promise<string> {
  for (const v of VENDORS) {
    for (const f of allFrames(page)) {
      if (await f.evaluate(v.detect).catch(() => false)) return v.id;
    }
  }
  return "none";
}

/** Wait up to settleMs for a banner to show, then report vendor + whether a banner is visible. */
export async function detectBanner(page: Page, waitMs = SETTINGS.settleMs): Promise<BannerInfo> {
  const deadline = Date.now() + Math.max(waitMs, 1500);
  let vendor = "none";
  while (Date.now() < deadline) {
    vendor = await detectVendor(page);
    const v = VENDORS.find((x) => x.id === vendor);
    if (v) {
      const b = await firstVisible(page, v.banner);
      if (b) return { vendor, shown: true, bannerSel: b.sel };
    }
    await page.waitForTimeout(500);
  }
  vendor = await detectVendor(page);
  const v = VENDORS.find((x) => x.id === vendor);
  if (v) {
    const b = await firstVisible(page, v.banner);
    if (b) return { vendor, shown: true, bannerSel: b.sel };
  }
  for (const f of allFrames(page)) {
    const g: any = await f.evaluate(GENERIC_BANNER_JS).catch(() => ({ found: false }));
    if (g.found) return { vendor: vendor === "none" ? "generic" : vendor, shown: true, bannerSel: g.sel || undefined, text: g.text };
  }
  return { vendor, shown: false };
}

export interface ControlHit { loc: Locator; method: string; layer: "first" | "preference-center" | "dnss-link" }

export async function findAccept(page: Page, vendor: string, bannerSel?: string, custom?: string): Promise<ControlHit | null> {
  if (custom) { const h = await firstVisible(page, [custom]); if (h) return { loc: h.loc, method: `custom ${custom}`, layer: "first" }; }
  const v = VENDORS.find((x) => x.id === vendor);
  if (v) { const h = await firstVisible(page, v.accept); if (h) return { loc: h.loc, method: `${vendor} ${h.sel}`, layer: "first" }; }
  const h = await byText(page, ACCEPT_TEXT, [...(v?.banner ?? []), ...(bannerSel ? [bannerSel] : [])]) ?? await byText(page, ACCEPT_TEXT);
  return h ? { loc: h.loc, method: h.sel, layer: "first" } : null;
}

/** Find the reject control on the first layer only (no clicks). */
export async function findRejectFirstLayer(page: Page, vendor: string, bannerSel?: string, custom?: string): Promise<ControlHit | null> {
  if (custom) { const h = await firstVisible(page, [custom]); if (h) return { loc: h.loc, method: `custom ${custom}`, layer: "first" }; }
  const v = VENDORS.find((x) => x.id === vendor);
  if (v) { const h = await firstVisible(page, v.reject); if (h) return { loc: h.loc, method: `${vendor} ${h.sel}`, layer: "first" }; }
  const scopes = [...(v?.banner ?? []), ...(bannerSel ? [bannerSel] : [])];
  const h = scopes.length ? await byText(page, REJECT_TEXT, scopes) : null;
  const h2 = h ?? await byText(page, REJECT_TEXT);
  return h2 ? { loc: h2.loc, method: h2.sel, layer: "first" } : null;
}

/**
 * Reject through the second layer: open settings, then "reject all", or switch off optional
 * categories and save. Returns how it was done, or null. This clicks.
 */
export async function rejectViaPreferenceCenter(page: Page, vendor: string, bannerSel?: string, opts: { allowDnssLink?: boolean } = {}): Promise<string | null> {
  const v = VENDORS.find((x) => x.id === vendor);
  let opened = v?.settings ? await firstVisible(page, v.settings) : null;
  let via = "settings";
  if (!opened) opened = await byText(page, SETTINGS_TEXT, [...(v?.banner ?? []), ...(bannerSel ? [bannerSel] : [])]);
  if (!opened && opts.allowDnssLink) { opened = await byText(page, DNSS_TEXT); via = "dnss-link"; }
  if (!opened) return null;
  await opened.loc.click({ timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(1500);
  const pcReject = (v?.pcReject && (await firstVisible(page, v.pcReject))) || (await byText(page, REJECT_TEXT));
  if (pcReject) {
    await pcReject.loc.click({ timeout: 5000 });
    return `${via} → ${pcReject.sel}`;
  }
  // Switch off optional categories, then save.
  for (const f of allFrames(page)) {
    await f.evaluate(() => {
      const boxes = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:not([disabled]), [role="switch"][aria-checked="true"]:not([aria-disabled="true"])'));
      for (const b of boxes) {
        if (b instanceof HTMLInputElement) { if (b.checked) b.click(); }
        else (b as HTMLElement).click();
      }
    }).catch(() => undefined);
  }
  const save = (v?.pcSave && (await firstVisible(page, v.pcSave))) || (await byText(page, SAVE_TEXT));
  if (save) {
    await save.loc.click({ timeout: 5000 });
    return `${via} → optional categories off → ${save.sel}`;
  }
  return null;
}

/** Collect footer/header links for DNSS and privacy-policy checks. */
export async function legalLinks(page: Page): Promise<{ dnss: string[]; privacy: string[] }> {
  return page.evaluate(({ dnss, privacy }) => {
    const d = new RegExp(dnss, "i"); const p = new RegExp(privacy, "i");
    const out = { dnss: [] as string[], privacy: [] as string[] };
    for (const a of Array.from(document.querySelectorAll("a, button"))) {
      const text = ((a as HTMLElement).innerText || a.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 80);
      const href = (a as HTMLAnchorElement).href || "";
      const label = `${text} ${href ? "<" + href + ">" : ""}`.trim();
      if (d.test(text) || a.classList.contains("ot-sdk-show-settings") && d.test(text)) out.dnss.push(label);
      if (p.test(text) || /privacy|datenschutz/i.test(href)) out.privacy.push(label);
    }
    out.dnss = [...new Set(out.dnss)].slice(0, 5);
    out.privacy = [...new Set(out.privacy)].slice(0, 5);
    return out;
  }, { dnss: DNSS_TEXT.source, privacy: PRIVACY_TEXT.source }).catch(() => ({ dnss: [], privacy: [] }));
}
