import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Page } from "playwright";
import { inspectPage } from "./blocked";
import { goto, newFileContext } from "./browser";
import { SETTINGS } from "./config";
import type { Site } from "./types";

const PRIORITY = /(privacy|datenschutz|cookie|legal|imprint|impressum|terms|contact|kontakt|about|ueber|product|produkte|solution|loesung|pricing|preise|support|help|login|sign-?in|account|download|trial|demo|buy|shop|store|blog|news|events|careers|karriere|search)/i;
const SKIP_EXT = /\.(pdf|zip|exe|dmg|msi|jpg|jpeg|png|gif|svg|webp|mp4|mp3|mov|avi|docx?|xlsx?|pptx?|csv|xml|json|txt|ics|rss)$/i;

/** Is this URL inside the site's scope (exact host, path prefix, not owned by another site)? */
export function inScope(site: Site, raw: string): string | null {
  let u: URL;
  try { u = new URL(raw, site.url); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  if (u.host.toLowerCase() !== site.host) return null;
  if (!u.pathname.startsWith(site.pathPrefix) && u.pathname + "/" !== site.pathPrefix) return null;
  if (site.excludePaths.some((p) => u.pathname.startsWith(p))) return null;
  if (SKIP_EXT.test(u.pathname)) return null;
  if (/\/(wp-admin|wp-login|logout|signout|sign-out|cart|checkout)\b/i.test(u.pathname)) return null;
  u.hash = "";
  // Drop tracking/query noise; keep the page identity.
  u.search = "";
  return u.toString();
}

/** Template key: pages sharing it are probably the same template (e.g. /blog/post-a, /blog/post-b). */
function templateKey(url: string): string {
  const segs = new URL(url).pathname.split("/").filter(Boolean);
  const norm = segs.map((s) => (/\d/.test(s) || s.length > 30 ? ":id" : s));
  return norm.length <= 1 ? norm.join("/") : `${norm[0]}/*${norm.length}`;
}

function depth(site: Site, url: string): number {
  const rel = new URL(url).pathname.slice(site.pathPrefix.length);
  return rel.split("/").filter(Boolean).length;
}

/** Pick up to maxPages URLs: start page, seed paths, priority pages, then one page per template. Deterministic. */
export function selectPages(site: Site, candidates: string[], maxPages: number): string[] {
  const out: string[] = [];
  const add = (u: string | null) => { if (u && !out.includes(u) && out.length < maxPages) out.push(u); };
  add(inScope(site, site.url));
  for (const s of site.seedPaths) add(inScope(site, s));
  const uniq = [...new Set(candidates.map((c) => inScope(site, c)).filter((x): x is string => !!x))]
    .filter((u) => depth(site, u) <= SETTINGS.maxDepth + 1)
    .sort((a, b) => depth(site, a) - depth(site, b) || a.length - b.length || a.localeCompare(b));
  const seen = new Set(out.map(templateKey));
  const take = (list: string[]) => {
    for (const u of list) {
      const k = templateKey(u);
      if (seen.has(k)) continue;
      seen.add(k);
      add(u);
    }
  };
  take(uniq.filter((u) => PRIORITY.test(new URL(u).pathname)));
  take(uniq);
  for (const u of uniq) add(u); // fill with duplicates of templates if still short
  return out;
}

export async function linksOnPage(page: Page): Promise<string[]> {
  return page.evaluate(() => Array.from(document.querySelectorAll("a[href]")).map((a) => (a as HTMLAnchorElement).href)).catch(() => []);
}

/** A text file loaded in a browser tab (the browser's network and host rules), or null. */
async function browserText(ctx: BrowserContext, url: string, host: string): Promise<string | null> {
  const page = await ctx.newPage();
  try {
    const res = await page.goto(url, { timeout: 10_000, waitUntil: "commit" });
    // A file that redirects to another host isn't this site's.
    return res && res.ok() && new URL(page.url()).host === host ? await res.text() : null;
  } catch { return null; } finally { await page.close().catch(() => undefined); }
}

/**
 * Sitemap URLs, loaded through the same browser (same network and host rules) but in a
 * separate context with JavaScript off, so nothing here touches what the scan records.
 */
export async function sitemapUrls(_scanCtx: BrowserContext, site: Site, limit = 500): Promise<string[]> {
  const ctx = await newFileContext();
  try { return await readSitemaps(ctx, site, limit); } finally { await ctx.close().catch(() => undefined); }
}

async function readSitemaps(ctx: BrowserContext, site: Site, limit: number): Promise<string[]> {
  const origin = new URL(site.url).origin;
  const found: string[] = [];
  const maps: string[] = [];
  const robots = await browserText(ctx, origin + "/robots.txt", site.host);
  if (robots) for (const m of robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)) maps.push(m[1]);
  if (maps.length === 0) maps.push(origin + "/sitemap.xml");
  const queue = maps.slice(0, 3);
  let fetched = 0;
  while (queue.length && fetched < 6 && found.length < limit) {
    const m = queue.shift()!;
    fetched++;
    {
      const xml = await browserText(ctx, m, new URL(m, origin).host);
      if (!xml) continue;
      const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((x) => x[1].replace(/&amp;/g, "&"));
      if (/<sitemapindex/i.test(xml)) {
        // Prefer child sitemaps on our host/prefix.
        queue.push(...locs.filter((l) => l.includes(site.host)).slice(0, 3));
      } else {
        found.push(...locs);
      }
    }
  }
  return found.slice(0, limit);
}

// ---------------------------------------------------------------- cache

interface CrawlCache { siteId: string; createdAt: string; pages: string[]; maxPages: number }
const cacheFile = (siteId: string) => path.join(SETTINGS.dataDir, "crawl", `${siteId}.json`);

export function cachedPages(site: Site, maxPages: number): string[] | null {
  const f = cacheFile(site.id);
  if (!fs.existsSync(f)) return null;
  try {
    const c: CrawlCache = JSON.parse(fs.readFileSync(f, "utf8"));
    const ageDays = (Date.now() - Date.parse(c.createdAt)) / 86_400_000;
    if (ageDays > SETTINGS.crawlListMaxAgeDays || c.maxPages !== maxPages || c.pages[0] !== inScope(site, site.url)) return null;
    return c.pages;
  } catch { return null; }
}

/** The stored crawl list as it is (no age check): the hub sends it with each job; scanners send theirs back. */
export function readCrawlCache(siteId: string): CrawlCache | null {
  try { return JSON.parse(fs.readFileSync(cacheFile(siteId), "utf8")); } catch { return null; }
}
export function writeCrawlCache(siteId: string, c: { createdAt: string; maxPages: number; pages: string[] }) {
  const f = cacheFile(siteId);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ siteId, createdAt: c.createdAt, maxPages: c.maxPages, pages: c.pages }, null, 2));
}

export function savePages(site: Site, maxPages: number, pages: string[]) {
  const f = cacheFile(site.id);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const c: CrawlCache = { siteId: site.id, createdAt: new Date().toISOString(), pages, maxPages };
  fs.writeFileSync(f, JSON.stringify(c, null, 2));
}

/**
 * The start page redirected to another host. Look for a page the host serves itself: the pages
 * found before (`known`) and the sitemap, up to three tries. A page counts when it loads, stays
 * on the host and isn't blocked or dead. Used by the compliance scan and the reachability check.
 */
export async function findOwnPage(ctx: BrowserContext, page: Page, site: Site, known: string[]): Promise<string | undefined> {
  const tried = new Set([site.url]);
  const candidates = [...known, ...await sitemapUrls(ctx, site, 50).catch(() => [] as string[])]
    .map((u) => inScope(site, u)).filter((u): u is string => !!u && !tried.has(u));
  for (const url of [...new Set(candidates)].slice(0, 3)) {
    const { res, err } = await goto(page, url);
    if (err) continue;
    const here = page.url();
    if (new URL(here).host !== site.host || !inScope(site, here)) continue;
    const v = await inspectPage(page, res);
    if (v.live && !v.blocked) return here;
  }
  return undefined;
}
