import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Page } from "playwright";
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

/** Sitemap URLs, fetched through the browser context (same network, same headers). */
export async function sitemapUrls(ctx: BrowserContext, site: Site, limit = 500): Promise<string[]> {
  const origin = new URL(site.url).origin;
  const found: string[] = [];
  const maps: string[] = [];
  try {
    const r = await ctx.request.get(origin + "/robots.txt", { timeout: 10_000 });
    if (r.ok()) for (const m of (await r.text()).matchAll(/^\s*sitemap:\s*(\S+)/gim)) maps.push(m[1]);
  } catch { /* ignore */ }
  if (maps.length === 0) maps.push(origin + "/sitemap.xml");
  const queue = maps.slice(0, 3);
  let fetched = 0;
  while (queue.length && fetched < 6 && found.length < limit) {
    const m = queue.shift()!;
    fetched++;
    try {
      const r = await ctx.request.get(m, { timeout: 10_000 });
      if (!r.ok()) continue;
      const xml = await r.text();
      const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((x) => x[1].replace(/&amp;/g, "&"));
      if (/<sitemapindex/i.test(xml)) {
        // Prefer child sitemaps on our host/prefix.
        queue.push(...locs.filter((l) => l.includes(site.host)).slice(0, 3));
      } else {
        found.push(...locs);
      }
    } catch { /* ignore */ }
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

export function savePages(site: Site, maxPages: number, pages: string[]) {
  const f = cacheFile(site.id);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const c: CrawlCache = { siteId: site.id, createdAt: new Date().toISOString(), pages, maxPages };
  fs.writeFileSync(f, JSON.stringify(c, null, 2));
}
