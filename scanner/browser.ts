import { chromium, type Browser, type BrowserContext, type Page, type Request, type Response } from "playwright";
import type { RedirectHop } from "./types";
import { freemem } from "node:os";
import { CHROME_MAJOR_FALLBACK, SETTINGS } from "./config";
import { errorInfo, logger } from "./log";
import type { Jurisdiction, Site } from "./types";

let browserPromise: Promise<Browser> | null = null;
let userAgent: string | null = null;
let closing = false;

/**
 * One shared browser per process; each scenario gets its own fresh context. If the browser
 * crashes or is killed, the next caller gets a new one (and the crash is logged).
 */
export async function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    const channel = SETTINGS.browserChannel === "bundled" ? undefined : SETTINGS.browserChannel;
    const started = Date.now();
    const p = chromium.launch({
      channel,
      headless: !SETTINGS.headful,
      args: ["--disable-blink-features=AutomationControlled", ...SETTINGS.extraArgs],
    }).then((b) => {
      logger.info("browser.launch", `Browser started: ${channel ?? "bundled Chromium"} ${b.version()}`, { ms: Date.now() - started, data: { channel: channel ?? "bundled", version: b.version(), headless: !SETTINGS.headful } });
      b.on("disconnected", () => {
        if (closing) return;
        logger.error("browser.crash", "The browser closed unexpectedly (crashed, killed or out of memory). Sites in progress fail; the next site starts a new browser.", { data: { version: b.version(), freeMemoryMb: Math.round(freemem() / 1e6) } });
        if (browserPromise === p) browserPromise = null;
      });
      return b;
    }).catch((e) => {
      browserPromise = null;
      logger.error("browser.launch", `The browser did not start: ${String(e?.message || e).split("\n")[0]}`, { ms: Date.now() - started, err: errorInfo(e), data: { channel: channel ?? "bundled" } });
      throw e;
    });
    browserPromise = p;
  }
  return browserPromise;
}

export async function closeBrowser() {
  if (browserPromise) {
    const b = await browserPromise.catch(() => null);
    browserPromise = null;
    closing = true;
    try { await b?.close().catch(() => undefined); } finally { closing = false; }
  }
}

/** A normal desktop Chrome user agent (no "HeadlessChrome"). */
async function realisticUserAgent(browser: Browser): Promise<string> {
  if (userAgent) return userAgent;
  const major = browser.version().split(".")[0] || CHROME_MAJOR_FALLBACK;
  const platform = process.platform === "darwin" ? "Macintosh; Intel Mac OS X 10_15_7"
    : process.platform === "win32" ? "Windows NT 10.0; Win64; x64" : "X11; Linux x86_64";
  userAgent = `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  return userAgent;
}

/**
 * A separate context for fetching files (robots.txt, sitemaps): JavaScript off and only
 * documents loaded, so nothing it opens can set cookies or make requests in a scan's context.
 */
export async function newFileContext(): Promise<BrowserContext> {
  const browser = await getBrowser();
  const ctx = await browser.newContext({ userAgent: await realisticUserAgent(browser), javaScriptEnabled: false });
  await ctx.route("**/*", (route) => (route.request().resourceType() === "document" ? route.continue() : route.abort()));
  return ctx;
}

export interface ContextOptions { gpc?: boolean }

export async function newScanContext(site: Site, j: Jurisdiction, opts: ContextOptions = {}): Promise<BrowserContext> {
  const browser = await getBrowser();
  const ctx = await browser.newContext({
    userAgent: await realisticUserAgent(browser),
    viewport: { width: 1366, height: 900 },
    locale: j.locale,
    timezoneId: j.timezoneId,
    ignoreHTTPSErrors: false,
    extraHTTPHeaders: {
      "Accept-Language": j.acceptLanguage,
      ...(opts.gpc ? { "Sec-GPC": "1" } : {}),
    },
  });
  ctx.setDefaultNavigationTimeout(SETTINGS.navTimeoutMs);
  ctx.setDefaultTimeout(10_000);
  // tsx/esbuild may wrap functions passed to page.evaluate in __name(); make that a no-op in pages.
  await ctx.addInitScript({ content: "globalThis.__name = globalThis.__name || function (f) { return f; };" });
  // Plain string so no build tool rewrites it.
  await ctx.addInitScript({
    content: `(() => {
      try { Object.defineProperty(Navigator.prototype, "webdriver", { get: function () { return undefined; }, configurable: true }); } catch (e) {}
      ${opts.gpc ? 'try { Object.defineProperty(Navigator.prototype, "globalPrivacyControl", { get: function () { return true; }, configurable: true }); } catch (e) {}' : ""}
    })();`,
  });
  if (SETTINGS.markerHeader) {
    // Only on the site's own host, so third parties never see it (and no CORS preflights).
    const host = site.host;
    await ctx.route((url) => url.host === host, (route) =>
      route.continue({ headers: { ...route.request().headers(), [SETTINGS.markerHeaderName.toLowerCase()]: "1" } }),
    );
  }
  return ctx;
}

/** Wait for the network to go quiet, up to ms. */
export async function settle(page: Page, ms: number) {
  await page.waitForLoadState("networkidle", { timeout: ms }).catch(() => undefined);
}

/** Load a page; never throws. */
export async function goto(page: Page, url: string): Promise<{ res: Response | null; err?: unknown; redirects?: RedirectHop[] }> {
  // Watch main-frame navigations so a chain that ends in a failure (no response) is still seen.
  let lastNav: Request | undefined;
  const onReq = (r: Request) => { if (r.isNavigationRequest() && r.frame() === page.mainFrame()) lastNav = r; };
  page.on("request", onReq);
  let res: Response | null = null;
  let err: unknown;
  try {
    res = await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("load", { timeout: 15_000 }).catch(() => undefined);
  } catch (e) { err = e; }
  page.off("request", onReq);
  const redirects = await redirectChain(res?.request() ?? lastNav, page, !!err).catch(() => undefined);
  return { res, err, redirects };
}

/** The HTTP redirect chain ending at `last`, plus a script/meta-refresh hop if the page moved on afterwards. Undefined when nothing redirected. */
async function redirectChain(last: Request | undefined, page: Page, failed: boolean): Promise<RedirectHop[] | undefined> {
  if (!last) return undefined;
  const reqs: Request[] = [last];
  for (let r = last.redirectedFrom(); r; r = r.redirectedFrom()) reqs.unshift(r);
  const hops: RedirectHop[] = [];
  for (const r of reqs) {
    const resp = await r.response().catch(() => null);
    const hop: RedirectHop = { url: r.url(), status: resp?.status(), via: "http" };
    const failure = r.failure()?.errorText;
    if (failure && !resp) hop.error = failure;
    hops.push(hop);
  }
  if (failed && !hops[hops.length - 1].error && !hops[hops.length - 1].status) hops[hops.length - 1].error = "failed to load";
  const now = page.url();
  if (!failed && now && now !== "about:blank" && now !== hops[hops.length - 1].url) hops.push({ url: now, via: "script" });
  return hops.length > 1 ? hops : undefined;
}
