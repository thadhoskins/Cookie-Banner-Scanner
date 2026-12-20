import crypto from "node:crypto";
import type { BrowserContext, Cookie, Page } from "playwright";
import { getDomain } from "tldts";
import { classifyCookie, classifyRequest } from "./kb";
import type { ObservedCookie, ObservedRequest, Site } from "./types";

export function valueShape(v: string): string {
  const classes: string[] = [];
  if (/[a-z]/.test(v)) classes.push("a-z");
  if (/[A-Z]/.test(v)) classes.push("A-Z");
  if (/[0-9]/.test(v)) classes.push("0-9");
  const other = [...new Set(v.replace(/[a-zA-Z0-9]/g, ""))].slice(0, 6).join("");
  return `len=${v.length} [${classes.join(" ")}${other ? " " + other : ""}]`;
}

export function valueHash(v: string): string {
  return crypto.createHash("sha256").update(v).digest("hex").slice(0, 16);
}

function siteDomain(site: Site): string {
  return getDomain(site.host.split(":")[0]) || site.host;
}

function partyOf(site: Site, host: string): "first" | "third" {
  const h = host.replace(/^\./, "").split(":")[0];
  const d = getDomain(h) || h;
  return d === siteDomain(site) ? "first" : "third";
}

/** Records requests and cookies for one scenario (one browser context). */
export class Recorder {
  requests: ObservedRequest[] = [];
  cookies = new Map<string, ObservedCookie & { rawHash: string; rawExpires: number }>();
  currentPage = "";
  phase: "before" | "after" = "before";
  phaseChangedAt = 0;
  /** Request index where the phase changed (e.g. reject click). */
  phaseIndex = 0;
  /** Cookie keys + hash present at the moment of the phase change. */
  cookiesAtPhase = new Map<string, { hash: string; expires: number }>();
  /** Consent groups parsed from OptanonConsent (value itself is never kept). */
  optanonGroups?: Record<string, string>;
  private seen = new Set<string>();
  /** Cookie name → what set it first (a response's Set-Cookie, or a script). */
  setters = new Map<string, NonNullable<ObservedCookie["setBy"]>>();

  constructor(private site: Site, private onOptanon?: (value: string) => Record<string, string> | undefined) {}

  attach(ctx: BrowserContext) {
    ctx.on("request", (req) => {
      let u: URL;
      try { u = new URL(req.url()); } catch { return; }
      if (!/^https?:$/.test(u.protocol)) return;
      const bare = u.origin + u.pathname;
      const key = `${this.phase}|${bare}`;
      const tracker = classifyRequest(req.url());
      // Keep every tracker request (deduped per phase); keep other third-party requests deduped too.
      if (this.seen.has(key)) return;
      this.seen.add(key);
      const gcs = u.searchParams.get("gcs") || undefined;
      const gcd = u.searchParams.get("gcd") || undefined;
      this.requests.push({
        url: bare,
        host: u.host,
        resourceType: req.resourceType(),
        page: this.currentPage,
        party: partyOf(this.site, u.host),
        tracker: tracker ? { vendor: tracker.vendor, category: tracker.category } : undefined,
        consentMode: gcs || gcd ? { gcs, gcd } : undefined,
        ...(tracker?.loader ? { loader: true } : {}),
        ...(this.phase === "after" ? { afterAction: true } : {}),
      });
    });
  }

  /** Note the first setter of each cookie name. Hosts only: values are never kept. */
  noteSetter(name: string, kind: "response" | "script" | "inline", url: string) {
    if (!name || name.length > 256 || this.setters.has(name)) return;
    let host = "";
    try { host = new URL(url).host; } catch { return; }
    const vendor = classifyRequest(url)?.vendor;
    this.setters.set(name, { kind, host, ...(vendor ? { vendor } : {}) });
  }

  /**
   * Record who sets each cookie (docs/COOKIE-CATEGORIZER.md §4): the response that sent a
   * Set-Cookie header, and the script that wrote document.cookie or cookieStore. Call once per
   * browser context, before the first page loads.
   */
  async attachSetters(ctx: BrowserContext) {
    ctx.on("response", (resp) => {
      const url = resp.url();
      if (!/^https?:/i.test(url)) return;
      resp.headersArray().then((hs) => {
        for (const h of hs) if (h.name.toLowerCase() === "set-cookie") for (const line of h.value.split("\n")) this.noteSetter(line.split("=")[0].trim(), "response", url);
      }).catch(() => undefined);
    });
    await ctx.exposeBinding("__ccCookieSet", (src, name: unknown, script: unknown) => {
      const page = src.frame?.url?.() ?? "";
      const at = typeof script === "string" && /^https?:/i.test(script) ? script : page;
      if (typeof name === "string") this.noteSetter(name, at && at.split("#")[0] !== page.split("#")[0] ? "script" : "inline", at || page);
    });
    await ctx.addInitScript({ content: SETTER_SCRIPT });
  }

  markPhase() {
    this.phase = "after";
    this.phaseChangedAt = Date.now();
    this.phaseIndex = this.requests.length;
    this.seen.clear();
  }

  async snapshotPhaseCookies(ctx: BrowserContext) {
    this.cookiesAtPhase.clear();
    for (const c of await ctx.cookies()) this.cookiesAtPhase.set(cookieKey(c), { hash: valueHash(c.value), expires: c.expires });
  }

  /** Pull the cookie jar and add anything new. */
  async collectCookies(ctx: BrowserContext) {
    const now = Date.now() / 1000;
    for (const c of await ctx.cookies()) {
      const key = cookieKey(c);
      const h = valueHash(c.value);
      if (c.name === "OptanonConsent" && this.onOptanon) this.optanonGroups = this.onOptanon(c.value) ?? this.optanonGroups;
      const existing = this.cookies.get(key);
      if (existing) {
        existing.rawHash = h;
        existing.rawExpires = c.expires;
        existing.valueHash = h;
        existing.expiresDays = c.expires > 0 ? Math.round((c.expires - now) / 86400) : null;
        continue;
      }
      const k = classifyCookie(c.name, c.domain);
      this.cookies.set(key, {
        name: c.name,
        domain: c.domain,
        path: c.path,
        expiresDays: c.expires > 0 ? Math.round((c.expires - now) / 86400) : null,
        secure: c.secure,
        httpOnly: c.httpOnly,
        sameSite: c.sameSite,
        party: partyOf(this.site, c.domain),
        firstSeenPage: this.currentPage,
        valueShape: valueShape(c.value),
        valueHash: h,
        rawHash: h,
        rawExpires: c.expires,
        kbCategory: k.category,
        kbPlatform: k.platform,
        kbMatch: k.match,
        kbHint: k.hint,
      });
    }
  }

  /** Cookies (by key) that were set or changed value after the phase change. */
  changedAfterPhase(): Set<string> {
    const out = new Set<string>();
    for (const [k, c] of this.cookies) {
      const before = this.cookiesAtPhase.get(k);
      // New, new value, or re-set (re-setting with the same max-age pushes the expiry forward by the elapsed time).
      if (!before || before.hash !== c.rawHash || (before.expires > 0 && c.rawExpires - before.expires > 2)) out.add(k);
    }
    return out;
  }

  cookieList(): ObservedCookie[] {
    const changed = this.phaseChangedAt ? this.changedAfterPhase() : new Set<string>();
    return [...this.cookies.entries()].map(([k, { rawHash, rawExpires, ...c }]) => {
      const setBy = c.setBy ?? this.setters.get(c.name);
      const out = setBy ? { ...c, setBy } : c;
      return changed.has(k) ? { ...out, setAfterAction: true } : out;
    });
  }
}

// Wraps the document.cookie setter (and cookieStore.set) to report the cookie's name and the
// script URL from the call stack. The value is not reported.
const SETTER_SCRIPT = `(() => {
  const report = (name) => {
    try {
      if (!name || typeof globalThis.__ccCookieSet !== "function") return;
      const urls = (new Error().stack || "").match(/https?:\\/\\/[^\\s)]+/g) || [];
      const src = (urls.map((u) => u.replace(/:\\d+:\\d+$/, "")).find((u) => u.split("#")[0] !== location.href.split("#")[0])) || location.href;
      globalThis.__ccCookieSet(String(name).trim(), src);
    } catch (e) {}
  };
  try {
    const d = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
    if (d && d.set && d.get) Object.defineProperty(Document.prototype, "cookie", { configurable: true, enumerable: d.enumerable,
      get() { return d.get.call(this); }, set(v) { report(String(v).split("=")[0]); return d.set.call(this, v); } });
  } catch (e) {}
  try {
    if (globalThis.cookieStore && typeof cookieStore.set === "function") {
      const set = cookieStore.set.bind(cookieStore);
      cookieStore.set = (a, b) => { report(typeof a === "string" ? a : a && a.name); return set(a, b); };
    }
  } catch (e) {}
})();`;

export function cookieKey(c: Pick<Cookie, "name" | "domain" | "path">): string {
  return `${c.name}|${c.domain}|${c.path}`;
}

export async function storageKeys(page: Page): Promise<{ local: string[]; session: string[] }> {
  return page.evaluate(() => {
    const k = (s: Storage) => { try { return Object.keys(s).slice(0, 100); } catch { return []; } };
    return { local: k(localStorage), session: k(sessionStorage) };
  }).catch(() => ({ local: [], session: [] }));
}
