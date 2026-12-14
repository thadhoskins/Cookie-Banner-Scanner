// Link validation: open each privacy, cookie-policy, Do Not Sell and banner link and check
// that it works. Uses a tab in the scenario's own browser session (same location and headers), after
// the scenario's cookies have been recorded, so these requests don't affect results.
import type { BrowserContext } from "playwright";
import { COOKIE_POLICY_TEXT, PRIVACY_TEXT } from "./cmp";
import type { LinkCheck, LinkKind } from "./types";

const SOFT_404 = /(page not found|not found|404|seite nicht gefunden|page introuvable|página no encontrada|pagina non trovata|error 404|this page (doesn.t|does not) exist)/i;
const CHALLENGE = /(just a moment|checking your browser|attention required|access denied|verify you are human)/i;

export async function validateLinks(ctx: BrowserContext, targets: { kind: LinkKind; text: string; href: string }[], timeoutMs = 15_000): Promise<LinkCheck[]> {
  const out: LinkCheck[] = [];
  if (!targets.length) return out;
  // A tab of the scenario's own browser: same location, headers, DNS and TLS as a visitor.
  // Images, media and fonts are skipped to keep it quick; scripts run so app-rendered
  // "not found" pages are seen.
  const page = await ctx.newPage();
  await page.route("**/*", (r) => (["image", "media", "font"].includes(r.request().resourceType()) ? r.abort() : r.fallback()));
  try {
    for (const t of targets) {
      const c: LinkCheck = { ...t, ok: false };
      try {
        const res = await page.goto(t.href, { timeout: timeoutMs, waitUntil: "domcontentloaded" });
        await page.waitForLoadState("load", { timeout: 4000 }).catch(() => {});
        c.status = res?.status();
        c.finalUrl = page.url();
        const headers = res?.headers() ?? {};
        const title = ((await page.title().catch(() => "")) || "").replace(/\s+/g, " ").trim().slice(0, 140);
        const h1 = ((await page.locator("h1").first().textContent({ timeout: 500 }).catch(() => "")) || "").replace(/\s+/g, " ").trim().slice(0, 140);
        c.title = title || h1 || undefined;
        const status = c.status ?? 0;
        const challenged = headers["cf-mitigated"] === "challenge" || ((status === 403 || status === 429 || status === 503) && CHALLENGE.test(`${title} ${h1}`));
        if (challenged) { c.ok = true; c.blocked = true; }
        else if (status >= 400) c.problem = `HTTP ${status}`;
        else if (SOFT_404.test(title) || SOFT_404.test(h1)) c.problem = `soft 404 (“${title || h1}”)`;
        else c.ok = true;
        if (c.ok && !c.blocked && (t.kind === "privacy" || t.kind === "cookie-policy")) {
          const want = t.kind === "privacy" ? PRIVACY_TEXT : new RegExp(`${COOKIE_POLICY_TEXT.source}|cookie|privacy|datenschutz`, "i");
          if (!want.test(`${title} ${h1}`) && !/privacy|datenschutz|data-protection|cookie/i.test(c.finalUrl ?? "")) c.unexpectedTarget = true;
        }
      } catch (e: any) {
        const msg = String(e?.message || e).split("\n")[0];
        c.problem = /timeout/i.test(msg) ? "timed out" : /ENOTFOUND|ERR_NAME_NOT_RESOLVED|getaddrinfo/i.test(msg) ? "host does not resolve"
          : /ECONNREFUSED|ERR_CONNECTION_REFUSED/i.test(msg) ? "connection refused" : /certificate|SSL|TLS|ERR_CERT/i.test(msg) ? "certificate problem" : msg.slice(0, 120);
      }
      out.push(c);
    }
  } finally {
    await page.close().catch(() => {});
  }
  return out;
}
