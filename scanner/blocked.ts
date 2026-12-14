import type { Page, Response } from "playwright";
import type { BlockInfo } from "./types";

export interface PageVerdict {
  live: boolean;
  notLiveReason?: string;
  blocked?: BlockInfo;
  status?: number;
  finalUrl?: string;
}

const PARKED = /(this domain (name )?(is|may be) for sale|buy this domain|domain is parked|parked free|parkingcrew|sedoparking|hugedomains|dan\.com)/i;
const PLATFORM_NOT_FOUND = [
  /There isn't a GitHub Pages site here/i,
  /Site not found\s*[·|-]\s*Netlify/i,
  /404 Web Site not found/i, // Azure App Service
  /The resource you are looking for has been removed/i,
  /Error 1001|DNS resolution error/i, // Cloudflare
  /NoSuchBucket|The specified bucket does not exist/i,
  /Heroku \| No such app/i,
  /DEPLOYMENT_NOT_FOUND/i,
  /This site can.t be reached/i,
  /Sorry, this shop is currently unavailable/i,
];

const NAV_DEAD = /ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_REFUSED|ERR_ADDRESS_UNREACHABLE|ERR_CONNECTION_TIMED_OUT|ERR_CERT_|ERR_SSL_|ERR_TUNNEL_CONNECTION_FAILED|ENOTFOUND/;

/** Classify a navigation error. */
export function classifyNavError(err: unknown): PageVerdict {
  const msg = String((err as any)?.message || err);
  if (NAV_DEAD.test(msg)) {
    const code = msg.match(/ERR_[A-Z_]+/)?.[0] || "navigation failed";
    return { live: false, notLiveReason: code };
  }
  if (/Timeout/i.test(msg)) return { live: true, blocked: { kind: "timeout", detail: msg.split("\n")[0] } };
  return { live: true, blocked: { kind: "error", detail: msg.split("\n")[0] } };
}

async function pageText(page: Page): Promise<{ title: string; text: string; hasCaptcha: boolean; linkCount: number }> {
  return page.evaluate(() => {
    const text = (document.body?.innerText || "").slice(0, 5000);
    const hasCaptcha = !!document.querySelector(
      'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], .g-recaptcha, .h-captcha, #px-captcha, [id^="cf-chl"]',
    );
    return { title: document.title || "", text, hasCaptcha, linkCount: document.querySelectorAll("a[href]").length };
  }).catch(() => ({ title: "", text: "", hasCaptcha: false, linkCount: 0 }));
}

function isChallenge(title: string, text: string, headers: Record<string, string>): string | undefined {
  if (headers["cf-mitigated"] === "challenge") return "Cloudflare challenge";
  if (/^just a moment/i.test(title) || /checking your browser|verify you are human|Verifying you are human/i.test(text)) return "Bot challenge page";
  if (/attention required.*cloudflare/i.test(title)) return "Cloudflare block";
  if (/^access denied/i.test(title) && /reference\s*#/i.test(text)) return "Akamai access denied";
  if (/request unsuccessful\. incapsula/i.test(text) || /_Incapsula_Resource/i.test(text)) return "Imperva block";
  if (/pardon our interruption/i.test(title)) return "Bot protection page";
  return undefined;
}

/** Inspect a loaded page: is it live, and are we being blocked? Waits briefly for self-resolving JS challenges. */
export async function inspectPage(page: Page, res: Response | null): Promise<PageVerdict> {
  const status = res?.status();
  const headers = res ? await res.allHeaders().catch(() => ({} as Record<string, string>)) : {};
  let t = await pageText(page);
  let challenge = isChallenge(t.title, t.text, headers);
  if (challenge) {
    // Non-interactive challenges clear themselves; never solve CAPTCHAs.
    for (let i = 0; i < 4 && challenge; i++) {
      await page.waitForTimeout(3000);
      t = await pageText(page);
      challenge = isChallenge(t.title, t.text, {});
    }
  }
  const finalUrl = page.url();
  if (challenge) return { live: true, status, finalUrl, blocked: { kind: "challenge", detail: challenge } };
  if (t.hasCaptcha && t.linkCount < 5) return { live: true, status, finalUrl, blocked: { kind: "captcha", detail: "CAPTCHA shown instead of the page" } };
  if (status === 429) return { live: true, status, finalUrl, blocked: { kind: "http-429", detail: "Too many requests" } };
  if (status === 403) return { live: true, status, finalUrl, blocked: { kind: "http-403", detail: "Forbidden" } };
  if (status === 401) return { live: true, status, finalUrl, blocked: { kind: "denied", detail: "Sign-in required (401)" } };
  if (status === 404 || status === 410) return { live: false, status, finalUrl, notLiveReason: `HTTP ${status} on start page` };
  if (status && status >= 500) return { live: true, status, finalUrl, blocked: { kind: "error", detail: `HTTP ${status}` } };
  if (PARKED.test(t.title + " " + t.text.slice(0, 1500))) return { live: false, status, finalUrl, notLiveReason: "Parked domain" };
  for (const re of PLATFORM_NOT_FOUND) if (re.test(t.title + " " + t.text.slice(0, 2000))) return { live: false, status, finalUrl, notLiveReason: "Hosting platform says the site does not exist" };
  return { live: true, status, finalUrl };
}
