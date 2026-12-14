// Dark-pattern probe. Runs after the scenarios, only where a banner was shown, in fresh
// sessions so nothing here affects the scenario results:
//   1. Start page: measure accept / reject / settings controls, page blocking, wording.
//      Then go to a second page without choosing: does the banner vanish and tracking start?
//   2. Fresh session: open the settings layer without choosing and read its switches.
//   3. Fresh session (if the banner has a close button): click close; does tracking start?
// Nothing is saved or accepted on purpose; the browser sessions are thrown away.
import type { BrowserContext } from "playwright";
import { goto, newScanContext, settle } from "./browser";
import { Recorder } from "./capture";
import {
  IMPLIED_TEXT, bannerText, detectBanner, findAccept, findClose, findRejectFirstLayer, measureControl, openSettings,
  pageBlocked, readToggles,
} from "./cmp";
import { NON_ESSENTIAL, SETTINGS } from "./config";
import type { DesignProbe, Jurisdiction, Site } from "./types";

type Shot = (page: import("playwright").Page, name: string) => Promise<string | null>;

/** Non-essential tracking that started after the recorder's phase mark. */
function trackingAfter(rec: Recorder): { trackers: string[]; cookies: string[] } {
  const trackers = [...new Set(rec.requests.filter((r) => r.afterAction && r.tracker && !r.loader && NON_ESSENTIAL.includes(r.tracker.category)
    && r.consentMode?.gcs !== "G100").map((r) => r.tracker!.vendor))];
  const cookies = [...new Set(rec.cookieList().filter((c) => c.setAfterAction && NON_ESSENTIAL.includes(c.kbCategory)).map((c) => c.name))];
  return { trackers, cookies };
}

async function withContext<T>(site: Site, j: Jurisdiction, fn: (ctx: BrowserContext) => Promise<T>): Promise<T> {
  const ctx = await newScanContext(site, j);
  try { return await fn(ctx); } finally { await ctx.close().catch(() => undefined); }
}

export async function probeDesign(site: Site, j: Jurisdiction, pages: string[], shot: Shot, onStep?: (s: string) => void): Promise<DesignProbe> {
  const out: DesignProbe = { screenshots: [], errors: [] };
  const home = pages[0] ?? site.url;
  const note = (where: string, e: unknown) => out.errors.push(`${where}: ${String((e as any)?.message || e).split("\n")[0]}`);

  // 1. Measure, then browse to a second page without choosing.
  onStep?.("Dark patterns: banner design");
  let vendor = "none";
  let bannerSel: string | undefined;
  let hasClose = false;
  await withContext(site, j, async (ctx) => {
    const rec = new Recorder(site);
    rec.attach(ctx);
    const page = await ctx.newPage();
    rec.currentPage = home;
    await goto(page, home);
    const b = await detectBanner(page);
    if (!b.shown) return;
    vendor = b.vendor; bannerSel = b.bannerSel;
    await settle(page, SETTINGS.settleMs);
    const acc = await findAccept(page, vendor, bannerSel, site.acceptSelector);
    const rej = await findRejectFirstLayer(page, vendor, bannerSel, site.rejectSelector);
    if (acc) out.accept = (await measureControl(acc.loc)) ?? undefined;
    if (rej) out.reject = (await measureControl(rej.loc)) ?? undefined;
    const settingsHit = await page.locator("#onetrust-pc-btn-handler").first().isVisible().catch(() => false)
      ? page.locator("#onetrust-pc-btn-handler").first() : null;
    if (settingsHit) out.settings = (await measureControl(settingsHit)) ?? undefined;
    Object.assign(out, await pageBlocked(page));
    const text = (await bannerText(page, vendor, bannerSel)) || b.text || "";
    const m = text.match(IMPLIED_TEXT);
    if (m) out.impliedWording = m[0].slice(0, 160);
    hasClose = !!(await findClose(page, vendor, bannerSel));
    const k = await shot(page, "design-banner");
    if (k) out.screenshots.push(k);

    const next = pages.slice(1).find((u) => u !== home);
    if (next) {
      onStep?.("Dark patterns: browsing without choosing");
      await rec.collectCookies(ctx);
      await rec.snapshotPhaseCookies(ctx);
      rec.markPhase();
      rec.currentPage = next;
      await goto(page, next);
      await settle(page, SETTINGS.settleMs);
      const again = await detectBanner(page, 2500);
      await rec.collectCookies(ctx);
      out.navigation = { toPage: next, bannerGone: !again.shown, ...trackingAfter(rec) };
    }
  }).catch((e) => note("banner design", e));
  if (vendor === "none" && !out.accept) return out;

  // 2. Settings layer: which switches are on before any choice?
  onStep?.("Dark patterns: settings layer");
  await withContext(site, j, async (ctx) => {
    const page = await ctx.newPage();
    await goto(page, home);
    const b = await detectBanner(page);
    if (!b.shown) return;
    const via = await openSettings(page, b.vendor, b.bannerSel);
    if (!via) return;
    out.toggles = { via, items: await readToggles(page) };
    const k = await shot(page, "design-settings");
    if (k) out.screenshots.push(k);
  }).catch((e) => note("settings layer", e));

  // 3. Close button: does closing count as accepting?
  if (hasClose) {
    onStep?.("Dark patterns: close button");
    await withContext(site, j, async (ctx) => {
      const rec = new Recorder(site);
      rec.attach(ctx);
      const page = await ctx.newPage();
      rec.currentPage = home;
      await goto(page, home);
      const b = await detectBanner(page);
      if (!b.shown) return;
      await settle(page, SETTINGS.settleMs);
      const close = await findClose(page, b.vendor, b.bannerSel);
      if (!close) return;
      await rec.collectCookies(ctx);
      await rec.snapshotPhaseCookies(ctx);
      rec.markPhase();
      await close.loc.click({ timeout: 5000 });
      await page.waitForTimeout(1500);
      await settle(page, SETTINGS.settleMs);
      // Load the page again too: some sites only start tracking on the next page view.
      await goto(page, home);
      await settle(page, SETTINGS.settleMs);
      const again = await detectBanner(page, 2500);
      await rec.collectCookies(ctx);
      out.closeTest = { method: close.sel, bannerGone: !again.shown, ...trackingAfter(rec) };
    }).catch((e) => note("close button", e));
  }
  return out;
}
