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

// ---------------------------------------------------------------- dark-pattern and link helpers

const CLOSE_LABEL = /^(close|close banner|close cookie banner|dismiss|schließen|schliessen|fermer|cerrar|chiudi|sluiten|×|✕|✖|x)$/i;
const VENDOR_CLOSE: Record<string, string[]> = {
  onetrust: ["#onetrust-close-btn-container button", ".onetrust-close-btn-handler", "#onetrust-banner-sdk .banner-close-button"],
  cookiebot: ["#CybotCookiebotDialogBodyLevelButtonClose", "#CybotCookiebotBannerCloseButtonE2E"],
  didomi: ["#didomi-notice .didomi-notice-close", ".didomi-popup-close"],
  osano: [".osano-cm-dialog__close"],
  cookieyes: [".cky-banner-btn-close"],
  complianz: [".cmplz-close"],
  trustarc: ["#truste-consent-close"],
};

function bannerScopes(vendor: string, bannerSel?: string): string[] {
  const v = VENDORS.find((x) => x.id === vendor);
  return [...(v?.banner ?? []), ...(bannerSel ? [bannerSel] : [])];
}

/** The banner's close (×) control, if it has one. Only looks inside the banner. */
export async function findClose(page: Page, vendor: string, bannerSel?: string): Promise<{ loc: Locator; sel: string } | null> {
  const own = VENDOR_CLOSE[vendor] ? await firstVisible(page, VENDOR_CLOSE[vendor]) : null;
  if (own) return own;
  const scopes = bannerScopes(vendor, bannerSel);
  return scopes.length ? byText(page, CLOSE_LABEL, scopes) : null;
}

/** Open the settings (second) layer without choosing. Returns how, or null. This clicks. */
export async function openSettings(page: Page, vendor: string, bannerSel?: string): Promise<string | null> {
  const v = VENDORS.find((x) => x.id === vendor);
  const hit = (v?.settings ? await firstVisible(page, v.settings) : null) ?? await byText(page, SETTINGS_TEXT, bannerScopes(vendor, bannerSel));
  if (!hit) return null;
  await hit.loc.click({ timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(1500);
  return hit.sel;
}

/** Switches in an open consent dialog: label, on/off, locked. Ignores checkboxes outside consent dialogs. */
export async function readToggles(page: Page): Promise<{ label: string; checked: boolean; disabled: boolean }[]> {
  const out: { label: string; checked: boolean; disabled: boolean }[] = [];
  for (const f of allFrames(page)) {
    const items = await f.evaluate(`(() => {
      const consent = /(cookie|consent|privacy|datenschutz|einwilligung|tracking)/i;
      const inConsentDialog = (el) => {
        for (let p = el; p && p !== document.body; p = p.parentElement) {
          const cs = getComputedStyle(p);
          const dlg = p.getAttribute('role') === 'dialog' || p.getAttribute('aria-modal') === 'true' || p.tagName === 'DIALOG';
          if ((cs.position === 'fixed' || dlg) && consent.test((p.innerText || '').slice(0, 5000))) return true;
        }
        return false;
      };
      const items = [];
      for (const el of Array.from(document.querySelectorAll('input[type="checkbox"], [role="switch"], [role="checkbox"]'))) {
        const lab = el.labels && el.labels[0];
        const holder = lab || el.parentElement;
        if (!holder) continue;
        const r = holder.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (getComputedStyle(holder).visibility === 'hidden') continue;
        if (!inConsentDialog(el)) continue;
        let label = (lab && lab.innerText) || el.getAttribute('aria-label') || '';
        const lb = el.getAttribute('aria-labelledby');
        if (!label && lb) label = lb.split(/\\s+/).map((id) => (document.getElementById(id) || {}).innerText || '').join(' ');
        for (let p = el.parentElement, i = 0; !label.trim() && p && i < 4; i++, p = p.parentElement) label = p.innerText || '';
        label = label.replace(/\\s+/g, ' ').trim().slice(0, 80);
        const isInput = el instanceof HTMLInputElement;
        items.push({ label, checked: isInput ? el.checked : el.getAttribute('aria-checked') === 'true',
          disabled: isInput ? el.disabled : el.getAttribute('aria-disabled') === 'true' });
      }
      return items;
    })()`).catch(() => []) as { label: string; checked: boolean; disabled: boolean }[];
    out.push(...items);
  }
  const seen = new Set<string>();
  return out.filter((t) => { const k = `${t.label}|${t.checked}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** Size, fill, border and text contrast of a control, for comparing accept and reject. */
export async function measureControl(loc: Locator): Promise<import("./types").ControlLook | null> {
  // Built with new Function so Playwright passes the element in (a string would be run as an expression).
  return loc.evaluate(new Function("el", `
    const rgba = (s) => { const m = String(s).match(/rgba?\\(([^)]+)\\)/); if (!m) return [255, 255, 255, 1];
      const p = m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; };
    const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const bgOf = (node) => { for (let p = node; p; p = p.parentElement) { const c = rgba(getComputedStyle(p).backgroundColor); if (c[3] > 0.5) return c; } return [255, 255, 255, 1]; };
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const own = rgba(cs.backgroundColor);
    const around = bgOf(el.parentElement);
    const filled = own[3] > 0.1 && ratio(own, around) > 1.3;
    const bw = parseFloat(cs.borderTopWidth) || 0;
    const bc = rgba(cs.borderTopColor);
    const bordered = bw >= 1 && cs.borderTopStyle !== 'none' && bc[3] > 0.3 && ratio(bc, around) > 1.3;
    const text = ((el.innerText || el.value || el.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim().slice(0, 60);
    return { text, width: Math.round(r.width), height: Math.round(r.height), fontSize: parseFloat(cs.fontSize) || 0,
      fontWeight: Number(cs.fontWeight) || 400, filled, bordered,
      contrast: Math.round(ratio(rgba(cs.color), filled ? own : bgOf(el)) * 10) / 10, tag: el.tagName.toLowerCase() };
  `) as (el: Element) => import("./types").ControlLook).catch(() => null);
}

/** Whether something fixed covers most of the viewport, and whether scrolling is locked. */
export async function pageBlocked(page: Page): Promise<{ blocksPage: boolean; scrollLocked: boolean }> {
  return page.evaluate(`(() => {
    const W = innerWidth, H = innerHeight;
    const pts = [[0.5, 0.5], [0.15, 0.3], [0.85, 0.3], [0.15, 0.7], [0.85, 0.7]];
    let covered = 0;
    for (const [x, y] of pts) {
      for (let el = document.elementFromPoint(W * x, H * y); el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
        if (getComputedStyle(el).position === 'fixed') { covered++; break; }
      }
    }
    const o = getComputedStyle(document.body).overflow + ' ' + getComputedStyle(document.documentElement).overflow;
    return { blocksPage: covered >= 4, scrollLocked: /hidden|clip/.test(o) };
  })()`).catch(() => ({ blocksPage: false, scrollLocked: false })) as Promise<{ blocksPage: boolean; scrollLocked: boolean }>;
}

// "By continuing to browse you agree" (not "by clicking Accept you agree", which is fine).
export const IMPLIED_TEXT = /(by (continuing|using|browsing|staying|navigating|scrolling)[^.]{0,100}(agree|accept|consent)|if you continue[^.]{0,80}(assume|agree|accept|consent|happy)|continued use[^.]{0,80}(consent|accept|agree)|durch (die )?(weitere )?nutzung[^.]{0,100}(stimmen|einverstanden|akzeptieren|zu)|wenn sie (die |diese )?(website|seite|webseite) weiter (nutzen|besuchen)[^.]{0,100}(stimmen|einverstanden|zu)|en poursuivant (votre )?navigation)/i;

/** Visible text of the banner, for wording checks. */
export async function bannerText(page: Page, vendor: string, bannerSel?: string): Promise<string> {
  for (const sel of bannerScopes(vendor, bannerSel)) {
    const hit = await firstVisible(page, [sel]);
    if (hit) return ((await hit.loc.innerText({ timeout: 2000 }).catch(() => "")) || "").replace(/\s+/g, " ").slice(0, 3000);
  }
  return "";
}

const WITHDRAW_TEXT = /(cookie[- ]?(settings|preferences|einstellungen|choices|consent|policy settings)|manage (my )?(cookies|consent|cookie preferences|privacy)|privacy (settings|choices|preferences)|your privacy choices|consent (settings|preferences|manager)|change (my )?(cookie )?(consent|settings|preferences)|datenschutz-?einstellungen|cookie-?zustimmung|einwilligung (ändern|widerrufen|verwalten)|withdraw consent|do not sell|do not share)/i;
const WITHDRAW_SELECTORS = ["#ot-sdk-btn-floating", ".ot-sdk-show-settings", "#ot-sdk-btn", ".optanon-show-settings", "#teconsent", ".cmplz-manage-consent",
  ".cky-btn-revisit-wrapper", ".osano-cm-window__widget", "#CookiebotWidget", "#usercentrics-root", "#usercentrics-cmp-ui", '[data-cookiefirst-action="open-preferences"]'];

/** Controls that let a visitor change their choice later (footer link, floating button). */
export async function withdrawControls(page: Page): Promise<string[]> {
  return page.evaluate(`((sels, re) => {
    const r = new RegExp(re, 'i');
    const out = [];
    for (const sel of sels) for (const el of Array.from(document.querySelectorAll(sel))) {
      if (el.getClientRects().length > 0) { out.push('element ' + sel); break; }
    }
    for (const a of Array.from(document.querySelectorAll('a, button, [role="button"]'))) {
      if (a.getClientRects().length === 0) continue; // hidden, or inside a closed banner
      const t = (a.innerText || a.getAttribute('aria-label') || a.getAttribute('title') || '').replace(/\\s+/g, ' ').trim();
      if (t && t.length <= 60 && r.test(t)) out.push(t);
    }
    return Array.from(new Set(out)).slice(0, 5);
  })(${JSON.stringify(WITHDRAW_SELECTORS)}, ${JSON.stringify(WITHDRAW_TEXT.source)})`).catch(() => []) as Promise<string[]>;
}

export const COOKIE_POLICY_TEXT = /(cookie[- ]?(policy|notice|statement|richtlinie|erklärung|hinweise?|information|declaration)|cookies? policy|politique (de|relative aux) cookies)/i;

/** Links to check: privacy, cookie policy, Do Not Sell, and any link inside the banner. */
export async function linkTargets(page: Page, vendor: string, bannerSel?: string): Promise<{ kind: import("./types").LinkKind; text: string; href: string }[]> {
  const raw = await page.evaluate(`((P, D, C, banners) => {
    const p = new RegExp(P, 'i'), d = new RegExp(D, 'i'), c = new RegExp(C, 'i');
    const bannerEls = banners.flatMap((s) => { try { return Array.from(document.querySelectorAll(s)); } catch (e) { return []; } });
    const out = [];
    for (const a of Array.from(document.querySelectorAll('a[href]'))) {
      const href = a.href;
      if (!/^https?:/i.test(href)) continue;
      const text = (a.innerText || a.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
      const inBanner = bannerEls.some((b) => b.contains(a));
      const kind = d.test(text) ? 'dnss'
        : c.test(text) || /cookie-?(policy|notice|statement|richtlinie|hinweis)/i.test(href) ? 'cookie-policy'
        : p.test(text) || /privacy|datenschutz/i.test(href) ? 'privacy'
        : inBanner ? 'banner' : null;
      if (kind) out.push({ kind, text, href: href.split('#')[0] || href });
    }
    return out;
  })(${JSON.stringify(PRIVACY_TEXT.source)}, ${JSON.stringify(DNSS_TEXT.source)}, ${JSON.stringify(COOKIE_POLICY_TEXT.source)}, ${JSON.stringify(bannerScopes(vendor, bannerSel))})`)
    .catch(() => []) as { kind: import("./types").LinkKind; text: string; href: string }[];
  const order = ["dnss", "privacy", "cookie-policy", "banner"];
  const byHref = new Map<string, { kind: import("./types").LinkKind; text: string; href: string }>();
  for (const l of raw.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))) if (!byHref.has(l.href)) byHref.set(l.href, l);
  return [...byHref.values()].slice(0, 12);
}
