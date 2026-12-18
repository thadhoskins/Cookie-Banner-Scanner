import express from "express";
import path from "path";
import fs from "fs";
import { randomUUID } from "crypto";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type } from "@google/genai";
import * as dotenv from "dotenv";

dotenv.config();

function sanitizeDomainForFile(domain: string): string {
  return domain.replace(/[^a-zA-Z0-9.-]/g, "_");
}

function getDomainHistoryFile(domain: string): string {
  return path.join(process.cwd(), "data", "scans", `${sanitizeDomainForFile(domain)}.json`);
}

function readDomainHistory(domain: string): any[] {
  const domainFile = getDomainHistoryFile(domain);
  if (!fs.existsSync(domainFile)) return [];
  try {
    const content = fs.readFileSync(domainFile, "utf-8");
    const history = JSON.parse(content);
    return Array.isArray(history) ? history : [];
  } catch {
    return [];
  }
}

function writeDomainHistory(domain: string, historyList: any[]): void {
  const historyDir = path.join(process.cwd(), "data", "scans");
  fs.mkdirSync(historyDir, { recursive: true });
  const domainFile = getDomainHistoryFile(domain);

  if (historyList.length === 0) {
    if (fs.existsSync(domainFile)) {
      fs.unlinkSync(domainFile);
    }
    return;
  }

  fs.writeFileSync(domainFile, JSON.stringify(historyList, null, 2), "utf-8");
}

function getPrimaryRegionData(scan: any) {
  if (scan?.regions?.US) return scan.regions.US;
  return scan;
}

function matchesScanIdentifier(run: any, scanId: string): boolean {
  return run.id === scanId || run.scannedAt === scanId;
}

// Helper to generate rich simulated scans for sandbox testing and backup
function generateSimulatedScan(domain: string, region: "US" | "EU" | "CA" = "US"): any {
  const isTrimble = domain.toLowerCase().includes("trimble") || domain.toLowerCase().includes("trimble.com");
  const isGoogle = domain.toLowerCase().includes("google") || domain.toLowerCase().includes("google.com");
  const isWikipedia = domain.toLowerCase().includes("wikipedia") || domain.toLowerCase().includes("wikipedia.org");

  // Add random variation to simulate live differences in consecutive scans
  const randScoreOffset = Math.floor(Math.random() * 5) - 2; // -2 to +2
  const randExpiry = Math.random() > 0.5 ? "2 Years" : "1 Year";

  let bannerDetected = true;
  let bannerType = "OneTrust";
  let bannerTitle = "";
  let bannerDesc = "";
  let gdpr = 80;
  let ccpa = 80;
  let eprivacy = 75;
  let rating = "B";

  // Determine banners and scores based on region and domain
  if (region === "EU") {
    bannerTitle = "Your Privacy, Your Choice (EEA)";
    bannerDesc = `${domain} requires your consent to load performance analytics and targeted advertising scripts in compliance with the ePrivacy Directive and GDPR. Please choose to Accept All, Reject All, or adjust your settings.`;
    gdpr = 92 + randScoreOffset;
    ccpa = 95;
    eprivacy = 88 + randScoreOffset;
    rating = "A";
  } else if (region === "US") {
    bannerTitle = "Cookie Preferences (US)";
    bannerDesc = `This website utilizes cookies to deliver personalized advertising and enhance user experience. By continuing to browse, you agree to our terms. Under CCPA, you may opt out of data sharing using the Cookie Settings.`;
    gdpr = 76 + randScoreOffset;
    ccpa = 92 + randScoreOffset;
    eprivacy = 70 + randScoreOffset;
    rating = "B";
  } else {
    // California (CA) CCPA/CPRA
    bannerTitle = "Do Not Sell/Share My Personal Info (California CCPA/CPRA)";
    bannerDesc = `This website utilizes cookies to customize content and advertisements. Under California's CCPA/CPRA, you have the right to opt-out of the selling or sharing of your personal information.`;
    gdpr = 82 + randScoreOffset;
    ccpa = 96 + randScoreOffset;
    eprivacy = 78 + randScoreOffset;
    rating = "A";
  }

  if (isGoogle) {
    bannerType = "Google Consent Banner";
    bannerTitle = region === "EU" ? "Before you continue to Google (EU)" : "Privacy Notice (US/CA)";
    bannerDesc = "We use cookies and data to deliver and maintain services, track outages, and protect against spam and abuse.";
    gdpr = region === "EU" ? 95 : 82;
    ccpa = 95;
    eprivacy = region === "EU" ? 92 : 78;
    rating = "A";
  } else if (isWikipedia) {
    bannerDetected = false;
    bannerType = "None";
    bannerTitle = "No Consent Banner Detected";
    bannerDesc = "Wikipedia operates with a minimal privacy layout. Essential cookies are set without a banner.";
    gdpr = 98;
    ccpa = 100;
    eprivacy = 95;
    rating = "A";
  } else if (!isTrimble && bannerDetected) {
    bannerType = "Cookiebot";
  }

  gdpr = Math.max(40, Math.min(100, gdpr));
  ccpa = Math.max(40, Math.min(100, ccpa));
  eprivacy = Math.max(40, Math.min(100, eprivacy));

  // Determine cookie drop based on region!
  const cookies: any[] = [];

  // Strictly necessary cookies are ALWAYS dropped in all regions
  cookies.push({
    name: bannerType === "OneTrust" ? "OptanonConsent" : "CookieConsent",
    value: "isIABGlobal=false&dat...",
    domain: `.${domain}`,
    path: "/",
    expiry: "1 Year",
    secure: true,
    httpOnly: false,
    sameSite: "Lax",
    classification: "strictly_necessary",
    purpose: `Stores user's cookie consent choices and categories enabled for ${bannerType || "OneTrust"}.`,
    source: "predicted_script"
  });

  if (bannerDetected && bannerType === "OneTrust") {
    cookies.push({
      name: "OptanonAlertBoxClosed",
      value: new Date().toISOString(),
      domain: `.${domain}`,
      path: "/",
      expiry: "1 Year",
      secure: true,
      httpOnly: false,
      sameSite: "Lax",
      classification: "strictly_necessary",
      purpose: "Stores confirmation that the banner was acknowledged by the user.",
      source: "predicted_script"
    });
  }

  // Analytics and Marketing cookies
  // IN THE EU: These are NOT dropped prior to consent! So they should only be present if they are classified as predicted BUT marked as "blocked before consent" or omitted.
  // Therefore, in the EU, analytics and marketing cookies should NOT be dropped initially!
  if (region !== "EU" || isWikipedia) {
    // Drop analytics cookies immediately
    cookies.push({
      name: "_ga",
      value: "GA1.1." + Math.floor(Math.random() * 10000000) + "." + Math.floor(Math.random() * 10000000),
      domain: `.${domain}`,
      path: "/",
      expiry: randExpiry,
      secure: false,
      httpOnly: false,
      sameSite: "Lax",
      classification: "performance",
      purpose: "Used by Google Analytics to distinguish users and track general session patterns.",
      source: "predicted_script"
    });

    cookies.push({
      name: "_gid",
      value: "GA1.1." + Math.floor(Math.random() * 10000000),
      domain: `.${domain}`,
      path: "/",
      expiry: "24 Hours",
      secure: false,
      httpOnly: false,
      sameSite: "Lax",
      classification: "performance",
      purpose: "Used by Google Analytics to group user sessions and track page interactions.",
      source: "predicted_script"
    });

    // Marketing pixel
    cookies.push({
      name: "_fbp",
      value: "fb.1." + Math.floor(Math.random() * 10000000),
      domain: `.${domain}`,
      path: "/",
      expiry: "3 Months",
      secure: true,
      httpOnly: false,
      sameSite: "Lax",
      classification: "targeting",
      purpose: "Used by Meta Pixel to deliver relevant marketing campaigns and track user actions.",
      source: "predicted_script"
    });

    if (isTrimble) {
      cookies.push({
        name: "hubspotutk",
        value: "3b1859c2e" + Math.floor(Math.random() * 1000000),
        domain: `.${domain}`,
        path: "/",
        expiry: "6 Months",
        secure: true,
        httpOnly: false,
        sameSite: "Lax",
        classification: "targeting",
        purpose: "Set by HubSpot marketing systems to track visitors and link lead submissions.",
        source: "predicted_script"
      });
    }
  }

  // Define scripts
  const scripts = [
    {
      name: "Google Tag Manager",
      type: "essential",
      description: "Coordinates analytics and marketing conversion scripts loaded on the page."
    }
  ];

  if (bannerDetected) {
    scripts.unshift({
      name: `${bannerType} Consent Management`,
      type: "consent",
      description: "Serves as the Cookie Consent Banner and synchronizes consent states across scripts."
    });
  }

  scripts.push({
    name: "Google Analytics (gtag.js)",
    type: "analytics",
    description: "Registers traffic analytics, visitor click paths, and session statistics."
  });

  if (isTrimble || region !== "EU") {
    scripts.push({
      name: "Meta Pixel",
      type: "marketing",
      description: "Allows retargeting campaigns on Facebook and Instagram and tracks marketing conversion."
    });
  }

  if (isTrimble) {
    scripts.push({
      name: "HubSpot CRM Analytics",
      type: "marketing",
      description: "Tracks visitor sessions and correlates landing interactions with Lead Forms."
    });
  }

  // Compliance checklist rules
  const complianceChecklist = {
    explicitConsentBeforeCookies: region === "EU",
    clearCookiePolicyLink: true,
    granularConsentOptions: bannerDetected && (region === "EU" || region === "US" || region === "CA"),
    easyToWithdrawConsent: bannerDetected && (region === "EU" || region === "CA"),
    noPreCheckedBoxes: region === "EU"
  };

  // Security headers
  const securityHeaders = {
    csp: isGoogle || isWikipedia,
    hsts: true,
    xContentTypeOptions: true,
    referrerPolicy: true
  };

  // Recommendations
  const recommendations: any[] = [];
  if (region !== "EU" && !isWikipedia) {
    recommendations.push({
      category: "Consent Mechanics",
      severity: "warning",
      issue: `Non-essential cookies (_ga, _gid, _fbp) are dropped immediately without waiting for prior explicit consent.`,
      fix: `Under strict EU regulations or international best practices, modify tag configurations to hold all non-essential scripts until affirmative action is detected.`
    });
  }
  const hasRejectAll = bannerDetected && region === "EU";

  if (region === "EU" && !isWikipedia && hasRejectAll) {
    recommendations.push({
      category: "Transparency",
      severity: "info",
      issue: `'Reject All' button is present on the primary banner layer. Verify it is equally prominent to 'Accept All' per GDPR guidance.`,
      fix: `Validate design system properties inside CMP templates to ensure identical background contrast and text height on both decision CTA buttons.`
    });
  } else if (region === "EU" && !isWikipedia && !hasRejectAll) {
    recommendations.push({
      category: "Transparency",
      severity: "critical",
      issue: `The cookie notice lacks an explicit 'Reject All' button on the primary banner layer, which is required for GDPR compliance in the EEA.`,
      fix: `Configure your CMP template to display 'Reject All' with equivalent prominence directly alongside 'Accept All' for EEA visitors.`
    });
  }
  if (region === "CA" && !isWikipedia) {
    recommendations.push({
      category: "Control",
      severity: "warning",
      issue: `No active 'Do Not Sell/Share My Personal Information' link or GPC signal processing discovered for California.`,
      fix: `Implement a conspicuous link in the website footer or within the banner enabling California residents to opt-out of selling/sharing of personal data under CCPA/CPRA.`
    });
  }

  return {
    bannerDetected,
    bannerType,
    bannerDetails: {
      title: bannerTitle,
      description: bannerDesc,
      hasAcceptAll: bannerDetected,
      hasRejectAll,
      hasPreferenceCenter: bannerDetected && (region === "EU" || region === "US" || region === "CA")
    },
    cookies,
    complianceScores: {
      gdpr,
      ccpa,
      eprivacy,
      overallRating: rating
    },
    complianceChecklist,
    scriptsFound: scripts,
    securityHeaders,
    recommendations,
    privacyComplianceStatement: region === "EU" 
      ? `This GDPR audit for ${domain} was compiled under EU/EEA parameters. Data controllers must block trackers prior to opt-in.`
      : region === "US"
      ? `This privacy audit for ${domain} incorporates general US federal / multi-state standards, allowing instant collecting with opt-out mechanisms.`
      : `This California CCPA/CPRA audit for ${domain} evaluates notice and opt-out compliance under CPRA standards, including 'Do Not Sell/Share' requirements.`
  };
}

const app = express();
const PORT = 3000;

app.use(express.json());

// Initialize Gemini SDK with User-Agent for telemetry
const apiKey = process.env.GEMINI_API_KEY;
const ai = apiKey
  ? new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    })
  : null;

// Helper to parse cookies from Set-Cookie headers
function parseSetCookies(cookieHeaders: string[], defaultDomain: string) {
  const parsedCookies: any[] = [];
  
  for (const cookieStr of cookieHeaders) {
    const parts = cookieStr.split(";").map(p => p.trim());
    if (parts.length === 0 || !parts[0]) continue;
    
    const firstPart = parts[0];
    const eqIdx = firstPart.indexOf("=");
    if (eqIdx === -1) continue;
    
    const name = firstPart.slice(0, eqIdx);
    const value = firstPart.slice(eqIdx + 1);
    
    const cookieObj: any = {
      name,
      value: value.length > 15 ? value.substring(0, 12) + "..." : value, // Mask for privacy
      domain: defaultDomain,
      path: "/",
      expiry: "Session",
      secure: false,
      httpOnly: false,
      sameSite: "Lax",
      classification: "unknown",
      purpose: "Analyzed from HTTP response headers.",
      source: "http_header"
    };
    
    for (let i = 1; i < parts.length; i++) {
      const attr = parts[i];
      const eqIdxAttr = attr.indexOf("=");
      const key = (eqIdxAttr === -1 ? attr : attr.slice(0, eqIdxAttr)).toLowerCase().trim();
      const val = eqIdxAttr === -1 ? "" : attr.slice(eqIdxAttr + 1).trim();
      
      if (key === "domain") cookieObj.domain = val;
      else if (key === "path") cookieObj.path = val;
      else if (key === "expires") cookieObj.expiry = val;
      else if (key === "max-age") cookieObj.expiry = `Max-Age=${val}s`;
      else if (key === "secure") cookieObj.secure = true;
      else if (key === "httponly") cookieObj.httpOnly = true;
      else if (key === "samesite") cookieObj.sameSite = val;
    }
    
    parsedCookies.push(cookieObj);
  }
  
  return parsedCookies;
}

// Extract essential HTML signals to fit comfortably into the context window
function extractHtmlSignals(html: string) {
  const signals: any = {
    title: "",
    scripts: [] as string[],
    metaTags: [] as string[],
    potentialBannerElements: [] as string[],
    cmpKeywords: [] as string[],
    htmlLength: html.length
  };

  // Extract Title
  const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
  if (titleMatch) signals.title = titleMatch[1].trim();

  // Extract script elements, both external source references and short inline snippets
  const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  let scriptCount = 0;
  while ((match = scriptRegex.exec(html)) !== null && scriptCount < 40) {
    const fullScriptTag = match[0];
    const scriptContent = match[1];
    const srcMatch = fullScriptTag.match(/src=["']([^"']+)["']/i);
    
    if (srcMatch) {
      signals.scripts.push(`src: ${srcMatch[1]}`);
    } else if (scriptContent && scriptContent.trim().length > 0) {
      const cleaned = scriptContent.trim();
      if (cleaned.length < 500) {
        signals.scripts.push(`inline: ${cleaned}`);
      } else {
        signals.scripts.push(`inline (truncated): ${cleaned.substring(0, 200)}...`);
      }
    }
    scriptCount++;
  }

  // Extract meta elements related to privacy, tracking or verification
  const metaRegex = /<meta\b[^>]*>/gi;
  let metaCount = 0;
  while ((match = metaRegex.exec(html)) !== null && metaCount < 25) {
    const tag = match[0];
    const lowerTag = tag.toLowerCase();
    if (
      lowerTag.includes("google") || 
      lowerTag.includes("verify") || 
      lowerTag.includes("privacy") || 
      lowerTag.includes("consent") ||
      lowerTag.includes("csp")
    ) {
      signals.metaTags.push(tag.replace(/\s+/g, " "));
    }
    metaCount++;
  }

  // Extract potential banner tags (matching classes or IDs containing privacy keywords)
  const bannerRegex = /<[^>]+(?:id|class)=["'][^"']*(?:cookie|consent|banner|notice|onetrust|cookiebot|usercentrics|privacy)[^"']*["'][^>]*>/gi;
  let bannerElemCount = 0;
  while ((match = bannerRegex.exec(html)) !== null && bannerElemCount < 20) {
    const fullTag = match[0];
    signals.potentialBannerElements.push(fullTag.replace(/\s+/g, " "));
    bannerElemCount++;
  }

  // Common Consent Management keywords search
  const cmpKeywordsList = [
    "onetrust", "cookiebot", "cookieyes", "usercentrics", "evidon", "trustarc", 
    "optanon", "consent-banner", "cookie-consent", "accept cookies", 
    "reject cookies", "manage cookies", "privacy preferences", "coppa", "gdpr", "ccpa"
  ];
  for (const kw of cmpKeywordsList) {
    if (html.toLowerCase().includes(kw)) {
      signals.cmpKeywords.push(kw);
    }
  }

  signals.hasRejectAllButton = detectRejectAllInHtml(html);

  return signals;
}

const REJECT_ALL_PATTERNS = [
  /reject\s+all/i,
  /decline\s+all/i,
  /refuse\s+all/i,
  /deny\s+all/i,
  /reject\s+cookies/i,
  /reject\s+non[- ]essential/i,
];

function detectRejectAllInHtml(html: string): boolean {
  return REJECT_ALL_PATTERNS.some((pattern) => pattern.test(html));
}

function isMissingRejectAllRecommendation(rec: { category?: string; issue?: string }): boolean {
  const issue = rec.issue?.toLowerCase() || "";
  return (
    rec.category === "Transparency" &&
    issue.includes("reject all") &&
    (issue.includes("lacks") ||
      issue.includes("missing") ||
      issue.includes("no ") ||
      issue.includes("without") ||
      issue.includes("does not have") ||
      issue.includes("doesn't have"))
  );
}

function normalizeRegionReport(
  region: any,
  regionCode: "US" | "EU" | "CA",
  htmlSignals?: { hasRejectAllButton?: boolean }
): any {
  if (!region?.bannerDetails) return region;

  if (htmlSignals?.hasRejectAllButton && region.bannerDetected) {
    region.bannerDetails.hasRejectAll = true;
  }

  const hasRejectAll = !!region.bannerDetails.hasRejectAll;

  if (Array.isArray(region.recommendations)) {
    region.recommendations = region.recommendations.filter(
      (rec: any) => !(isMissingRejectAllRecommendation(rec) && hasRejectAll)
    );
  } else {
    region.recommendations = [];
  }

  if (regionCode === "EU" && region.bannerDetected && !hasRejectAll) {
    const alreadyHasRejectAllRec = region.recommendations.some(
      (rec: any) => rec.category === "Transparency" && rec.issue?.toLowerCase().includes("reject all")
    );
    if (!alreadyHasRejectAllRec) {
      region.recommendations.push({
        category: "Transparency",
        severity: "critical",
        issue:
          "The cookie notice lacks an explicit 'Reject All' button on the primary banner layer, which is required for GDPR compliance in the EEA.",
        fix: "Configure your CMP template to display 'Reject All' with equivalent prominence directly alongside 'Accept All' for EEA visitors."
      });
    }
  }

  return region;
}

function normalizeScanReport(report: any, htmlSignals?: { hasRejectAllButton?: boolean }) {
  if (!report?.regions) return report;

  for (const regionCode of ["US", "EU", "CA"] as const) {
    if (report.regions[regionCode]) {
      report.regions[regionCode] = normalizeRegionReport(
        report.regions[regionCode],
        regionCode,
        htmlSignals
      );
    }
  }

  return report;
}

// API: Check Scanner status/key presence
app.get("/api/status", (req, res) => {
  res.json({
    hasApiKey: !!process.env.GEMINI_API_KEY,
    message: process.env.GEMINI_API_KEY
      ? "API Key is configured successfully."
      : "No Gemini API Key found. Please configure GEMINI_API_KEY in the Secrets panel."
  });
});

// API: Primary scanner endpoint
app.post("/api/scan", async (req, res) => {
  try {
    let { url } = req.body;
    
    if (!url) {
      return res.status(400).json({ error: "URL is required for scanning." });
    }

    // Ensure URL has protocol
    if (!/^https?:\/\//i.test(url)) {
      url = "https://" + url;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      return res.status(400).json({ error: "Invalid URL format provided." });
    }

    const domain = parsedUrl.hostname;
    let finalReport: any;
    let htmlSignals: { hasRejectAllButton?: boolean } | undefined;

    if (!ai) {
      console.log(`[Scanner] No Gemini API Key. Running multi-region sandbox scan simulation for ${domain}...`);
      finalReport = {
        url,
        domain,
        scannedAt: new Date().toISOString(),
        statusCode: 200,
        regions: {
          US: generateSimulatedScan(domain, "US"),
          EU: generateSimulatedScan(domain, "EU"),
          CA: generateSimulatedScan(domain, "CA")
        }
      };
    } else {
      console.log(`[Scanner] Fetching URL: ${url}`);
      
      let fetchResponse;
      try {
        fetchResponse = await fetch(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36 ComplianceScanner/1.0",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.5",
          },
          redirect: "follow",
          // Setup simple timeout
          signal: AbortSignal.timeout(10000)
        });
      } catch (err: any) {
        console.error(`[Scanner] Fetch error for ${url}:`, err);
        return res.status(500).json({
          error: "Failed to connect to the target website.",
          details: err.message || "Unknown connection error. Verify that the website is online and allows incoming HTTP requests."
        });
      }

      const statusCode = fetchResponse.status;
      const finalUrl = fetchResponse.url;
      
      // Read Set-Cookie headers
      let rawSetCookies: string[] = [];
      if (typeof fetchResponse.headers.getSetCookie === "function") {
        rawSetCookies = fetchResponse.headers.getSetCookie();
      } else {
        const sc = fetchResponse.headers.get("set-cookie");
        if (sc) {
          rawSetCookies = sc.split(",").map(c => c.trim());
        }
      }

      // Parse HTTP headers for security posture evaluation
      const headers = fetchResponse.headers;
      const securityHeaders = {
        csp: !!(headers.get("content-security-policy") || headers.get("x-webkit-csp")),
        hsts: !!headers.get("strict-transport-security"),
        xContentTypeOptions: headers.get("x-content-type-options")?.toLowerCase() === "nosniff",
        referrerPolicy: !!headers.get("referrer-policy")
      };

      const initialCookies = parseSetCookies(rawSetCookies, domain);

      // Read HTML content (capped to 250KB to protect tokens)
      const rawText = await fetchResponse.text();
      const truncatedHtml = rawText.substring(0, 250 * 1024);
      
      // Extract logical signals
      const signals = extractHtmlSignals(truncatedHtml);
      htmlSignals = signals;

      console.log(`[Scanner] Extracted signals. Starting Gemini Analysis for ${domain}...`);

      const regionSchema = {
        type: Type.OBJECT,
        required: [
          "bannerDetected",
          "bannerType",
          "bannerDetails",
          "cookies",
          "complianceScores",
          "complianceChecklist",
          "scriptsFound",
          "recommendations",
          "privacyComplianceStatement"
        ],
        properties: {
          bannerDetected: {
            type: Type.BOOLEAN,
            description: "True if a cookie consent banner, consent script, or consent layout is identified."
          },
          bannerType: {
            type: Type.STRING,
            description: "The provider name (e.g. OneTrust, Cookiebot, CookieYes, Usercentrics, Evidon, Custom, None)."
          },
          bannerDetails: {
            type: Type.OBJECT,
            required: ["title", "description", "hasAcceptAll", "hasRejectAll", "hasPreferenceCenter"],
            properties: {
              title: { type: Type.STRING, description: "Simulated or extracted title of the cookie banner." },
              description: { type: Type.STRING, description: "Summary text of what the cookie banner discloses." },
              hasAcceptAll: { type: Type.BOOLEAN, description: "Whether the banner has an explicit Accept All or Agree button." },
              hasRejectAll: { type: Type.BOOLEAN, description: "Whether the banner has an explicit Reject All, Decline, or Refuse button." },
              hasPreferenceCenter: { type: Type.BOOLEAN, description: "Whether the banner provides granular preference adjustment settings." }
            }
          },
          cookies: {
            type: Type.ARRAY,
            description: "Array of both actual HTTP Set-Cookie items and predicted cookies from loaded scripts. Note that in the EU, non-essential tracking cookies must NOT drop prior to explicit user action, whereas in the US and AU they often do.",
            items: {
              type: Type.OBJECT,
              required: ["name", "value", "domain", "path", "expiry", "secure", "httpOnly", "sameSite", "classification", "purpose", "source"],
              properties: {
                name: { type: Type.STRING },
                value: { type: Type.STRING },
                domain: { type: Type.STRING },
                path: { type: Type.STRING },
                expiry: { type: Type.STRING },
                secure: { type: Type.BOOLEAN },
                httpOnly: { type: Type.BOOLEAN },
                sameSite: { type: Type.STRING },
                classification: {
                  type: Type.STRING,
                  description: "Classification: strictly_necessary, performance, functional, targeting, or unknown."
                },
                purpose: { type: Type.STRING, description: "Human-readable purpose explanation of this specific cookie." },
                source: {
                  type: Type.STRING,
                  description: "Set to 'http_header' if found in initial response headers, or 'predicted_script' if predicted from a loaded tracking/consent script."
                }
              }
            }
          },
          complianceScores: {
            type: Type.OBJECT,
            required: ["gdpr", "ccpa", "eprivacy", "overallRating"],
            properties: {
              gdpr: { type: Type.INTEGER, description: "GDPR Score (0-100)" },
              ccpa: { type: Type.INTEGER, description: "CCPA Score (0-100)" },
              eprivacy: { type: Type.INTEGER, description: "ePrivacy Directive Score (0-100)" },
              overallRating: { type: Type.STRING, description: "Overall grade letter: A, B, C, D, or F." }
            }
          },
          complianceChecklist: {
            type: Type.OBJECT,
            required: [
              "explicitConsentBeforeCookies",
              "clearCookiePolicyLink",
              "granularConsentOptions",
              "easyToWithdrawConsent",
              "noPreCheckedBoxes"
            ],
            properties: {
              explicitConsentBeforeCookies: { type: Type.BOOLEAN, description: "True if non-essential cookies appear blocked before consent." },
              clearCookiePolicyLink: { type: Type.BOOLEAN, description: "True if a visible link to cookie policy exists." },
              granularConsentOptions: { type: Type.BOOLEAN, description: "True if users can opt in to specific categories of cookies." },
              easyToWithdrawConsent: { type: Type.BOOLEAN, description: "True if a permanent button or option exists to change choices." },
              noPreCheckedBoxes: { type: Type.BOOLEAN, description: "True if preference settings do not have non-necessary toggles pre-enabled." }
            }
          },
          scriptsFound: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              required: ["name", "type", "description"],
              properties: {
                name: { type: Type.STRING, description: "e.g. Google Analytics, Facebook Pixel, OneTrust SDK" },
                type: { type: Type.STRING, description: "analytics, marketing, functional, or consent" },
                description: { type: Type.STRING, description: "Brief role of this script." }
              }
            }
          },
          recommendations: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              required: ["category", "severity", "issue", "fix"],
              properties: {
                category: { type: Type.STRING, description: "Transparency, Control, Consent Mechanics, or Security." },
                severity: { type: Type.STRING, description: "critical, warning, or info" },
                issue: { type: Type.STRING, description: "Description of the non-compliant setup or leak." },
                fix: { type: Type.STRING, description: "Detailed guide on how to resolve this specific issue." }
              }
            }
          },
          privacyComplianceStatement: {
            type: Type.STRING,
            description: "A summary legal statement regarding compliance with international privacy laws specifically for this scanning region."
          }
        }
      };

      // Setup detailed Prompt and Structure for the Gemini API
      const systemInstruction = `You are a professional Data Privacy and Cookie Consent Compliance Auditor.
Your task is to review technical indicators of a scanned web page and audit its consent status, cookies, and regulatory compliance across three distinct jurisdictions (regions):
1. "US" (United States Federal / Multi-state general guidelines)
2. "EU" (European Union GDPR & ePrivacy Directive)
3. "CA" (California CCPA/CPRA strict opt-out standards)

You are given:
- Scanned Target URL: ${url}
- Redirected Final URL: ${finalUrl}
- HTTP Response Status Code: ${statusCode}
- Initial cookies detected directly in Set-Cookie response headers: ${JSON.stringify(initialCookies)}
- Security Header Presence: ${JSON.stringify(securityHeaders)}
- HTML structural metadata and tracking scripts: ${JSON.stringify(signals)}

For each of the three regions (US, EU, CA), generate a specific authoritative audit report. Your analysis must adapt to regional compliance expectations:
- EU is extremely strict: GDPR requires prior consent. Non-essential cookies (such as tracking, analytics, and marketing cookies like _ga, _fbp, hubspotutk) MUST NOT be listed as dropped on first-load. Only strictly necessary cookies should be dropped initially. If the page currently drops them on header inspection, list them in cookies for US and CA, but for EU, simulate that a compliant CMP would block them, or if the page is non-compliant, you can list them but give a low GDPR/ePrivacy score and a Critical recommendation.
- US focuses on general federal guidelines / COPPA / multi-state standard opt-outs: cookies can be dropped immediately with a generic choice notice.
- CA focuses specifically on the strict California Consumer Privacy Act (CCPA) and CPRA: It requires a conspicuous "Do Not Sell or Share My Personal Information" link or alternative opt-out mechanism (including Global Privacy Control signals) and yields high scores only when explicit opt-out toggles are present.

You MUST respond strictly with a single JSON object containing a "regions" field with properties "US", "EU", and "CA", conforming to the schema. Do not include markdown codeblocks or outer text, only pure JSON.`;

      const response = await ai.models.generateContent({
        model: "gemini-3.6-flash",
        contents: "Run the privacy and cookie consent audit on the website signals provided.",
        config: {
          systemInstruction,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            required: ["regions"],
            properties: {
              regions: {
                type: Type.OBJECT,
                required: ["US", "EU", "CA"],
                properties: {
                  US: regionSchema,
                  EU: regionSchema,
                  CA: regionSchema
                }
              }
            }
          }
        }
      });

      const resultText = response.text;
      if (!resultText) {
        throw new Error("Empty response returned from the Gemini AI auditor model.");
      }

      const parsedResult = JSON.parse(resultText.trim());

      // Enrich report with server data
      finalReport = {
        url,
        domain,
        scannedAt: new Date().toISOString(),
        statusCode,
        regions: parsedResult.regions
      };

      // Ensure actual set-cookies are merged correctly if AI missed them
      if (initialCookies.length > 0) {
        for (const r of ["US", "CA"] as const) {
          if (finalReport.regions[r]) {
            for (const ic of initialCookies) {
              const alreadyExists = finalReport.regions[r].cookies.some((c: any) => c.name === ic.name);
              if (!alreadyExists) {
                finalReport.regions[r].cookies.unshift(ic);
              }
            }
          }
        }
      }
    }

    // --- Scan History Retrieval, Comparison, and Storage ---
    let previousScan: any = null;
    try {
      const historyList = readDomainHistory(domain);
      if (historyList.length > 0) {
        previousScan = historyList[0];
      }
    } catch (err) {
      console.error("[Scanner] Error checking previous scan history:", err);
    }

    // Calculate Comparison
    const comparison: any = {
      previousScanTime: previousScan ? previousScan.scannedAt : null,
      hasChanges: false,
      bannerChanged: false,
      bannerDetails: null,
      gdprScoreChanged: false,
      gdprScoreDetails: null,
      cookieChanges: []
    };

    if (previousScan) {
      const prevData = getPrimaryRegionData(previousScan);
      const currData = getPrimaryRegionData(finalReport);

      // 1. Compare Banner Presence
      const prevBanner = !!prevData.bannerDetected;
      const currBanner = !!currData.bannerDetected;
      const prevType = prevData.bannerType || "None";
      const currType = currData.bannerType || "None";

      if (prevBanner !== currBanner || prevType !== currType) {
        comparison.bannerChanged = true;
        comparison.hasChanges = true;
        comparison.bannerDetails = `Banner status adjusted. Previously: [${prevBanner ? "Detected (" + prevType + ")" : "Not Detected"}], Currently: [${currBanner ? "Detected (" + currType + ")" : "Not Detected"}].`;
      }

      // 2. Compare GDPR Compliance Scores
      const prevScore = prevData.complianceScores?.gdpr ?? 0;
      const currScore = currData.complianceScores?.gdpr ?? 0;
      if (prevScore !== currScore) {
        comparison.gdprScoreChanged = true;
        comparison.hasChanges = true;
        const diff = currScore - prevScore;
        comparison.gdprScoreDetails = `GDPR compliance rating changed from ${prevScore}% to ${currScore}% (${diff > 0 ? "+" : ""}${diff}% change).`;
      }

      // 3. Compare Cookies List
      const prevCookies = prevData.cookies || [];
      const currCookies = currData.cookies || [];

      const prevCookieNames = prevCookies.map((c: any) => c.name);
      const currCookieNames = currCookies.map((c: any) => c.name);

      // Added cookies
      for (const curr of currCookies) {
        if (!prevCookieNames.includes(curr.name)) {
          comparison.cookieChanges.push({
            name: curr.name,
            type: "added",
            details: `New cookie dropped. Classification: ${curr.classification || "unknown"}.`
          });
          comparison.hasChanges = true;
        }
      }

      // Removed cookies
      for (const prev of prevCookies) {
        if (!currCookieNames.includes(prev.name)) {
          comparison.cookieChanges.push({
            name: prev.name,
            type: "removed",
            details: `Cookie no longer detected in active scans.`
          });
          comparison.hasChanges = true;
        }
      }

      // Changed properties
      for (const curr of currCookies) {
        const prev = prevCookies.find((c: any) => c.name === curr.name);
        if (prev) {
          const propertyChanges = [];
          if (prev.expiry !== curr.expiry) {
            propertyChanges.push(`Expiry changed from [${prev.expiry}] to [${curr.expiry}]`);
          }
          if (prev.classification !== curr.classification) {
            propertyChanges.push(`Classification re-classified from [${prev.classification}] to [${curr.classification}]`);
          }
          if (prev.secure !== curr.secure) {
            propertyChanges.push(`Secure flag changed from [${prev.secure}] to [${curr.secure}]`);
          }
          
          if (propertyChanges.length > 0) {
            comparison.cookieChanges.push({
              name: curr.name,
              type: "changed",
              details: propertyChanges.join(", ") + "."
            });
            comparison.hasChanges = true;
          }
        }
      }
    }

    // Reconcile banner details with transparency recommendations
    finalReport = normalizeScanReport(finalReport, htmlSignals);

    // Attach comparison report
    finalReport.comparison = comparison;

    // Save current scan to history (one file per domain, unlimited runs)
    try {
      const historyList = readDomainHistory(domain);
      const scanId = randomUUID();
      finalReport.id = scanId;
      const reportToStore = { ...finalReport };
      delete reportToStore.comparison;

      historyList.unshift(reportToStore);
      writeDomainHistory(domain, historyList);
    } catch (err) {
      console.error("[Scanner] Error writing scan record to history:", err);
    }

    res.json(finalReport);

  } catch (err: any) {
    console.error("[Scanner] Scan API error:", err);
    res.status(500).json({
      error: "An unexpected error occurred during website compliance scan.",
      details: err.message || "Unknown error."
    });
  }
});

// API: Retrieve general historical logs of scanned sites
app.get("/api/history", (req, res) => {
  try {
    const historyDir = path.join(process.cwd(), "data", "scans");
    if (!fs.existsSync(historyDir)) {
      return res.json([]);
    }
    const files = fs.readdirSync(historyDir).filter(f => f.endsWith(".json"));
    const summaries: any[] = [];
    
    for (const file of files) {
      try {
        const content = fs.readFileSync(path.join(historyDir, file), "utf-8");
        const runs = JSON.parse(content);
        if (Array.isArray(runs) && runs.length > 0) {
          const latest = runs[0];
          const hasRegions = latest && latest.regions;
          const usRep = hasRegions ? latest.regions.US : latest;
          summaries.push({
            domain: latest.domain,
            url: latest.url,
            latestScanAt: latest.scannedAt,
            scanCount: runs.length,
            gdprScore: usRep?.complianceScores?.gdpr ?? 90,
            ccpaScore: usRep?.complianceScores?.ccpa ?? 90,
            eprivacyScore: usRep?.complianceScores?.eprivacy ?? 90,
            overallRating: usRep?.complianceScores?.overallRating ?? "A",
            bannerDetected: usRep?.bannerDetected ?? false,
            bannerType: usRep?.bannerType || "None",
            cookieCount: usRep?.cookies ? usRep.cookies.length : 0
          });
        }
      } catch (e) {
        console.error(`[Scanner] Error reading history file ${file}:`, e);
      }
    }
    
    // Sort summaries by latest scan time descending
    summaries.sort((a, b) => new Date(b.latestScanAt).getTime() - new Date(a.latestScanAt).getTime());
    res.json(summaries);
  } catch (err: any) {
    console.error("[Scanner] Error in general history list:", err);
    res.status(500).json({ error: "Failed to load audit scan history catalog.", details: err.message });
  }
});

// API: Retrieve all historic runs for a specific domain
app.get("/api/history/domain/:domain", (req, res) => {
  try {
    const { domain } = req.params;
    res.json(readDomainHistory(domain));
  } catch (err: any) {
    console.error(`[Scanner] Error retrieving history for domain ${req.params.domain}:`, err);
    res.status(500).json({ error: "Failed to retrieve domain audit history.", details: err.message });
  }
});

// API: Erase a single scan from a domain's history
app.delete("/api/history/domain/:domain/scan/:scanId", (req, res) => {
  try {
    const { domain, scanId } = req.params;
    const historyList = readDomainHistory(domain);
    const filteredHistory = historyList.filter((run) => !matchesScanIdentifier(run, scanId));

    if (filteredHistory.length === historyList.length) {
      return res.status(404).json({ error: "Scan record not found for this domain." });
    }

    writeDomainHistory(domain, filteredHistory);
    console.log(`[Privacy] Erased scan ${scanId} for ${domain}. ${filteredHistory.length} run(s) remaining.`);

    res.json({
      success: true,
      message: "Scan record permanently erased.",
      remainingScans: filteredHistory.length
    });
  } catch (err: any) {
    console.error(`[Scanner] Error erasing scan ${req.params.scanId} for ${req.params.domain}:`, err);
    res.status(500).json({ error: "Failed to erase scan record.", details: err.message });
  }
});

// API: Erase all historical data for a specific domain (GDPR compliance with Right to Erasure)
app.delete("/api/history/domain/:domain", (req, res) => {
  try {
    const { domain } = req.params;
    const domainFile = getDomainHistoryFile(domain);

    if (fs.existsSync(domainFile)) {
      fs.unlinkSync(domainFile);
      console.log(`[Privacy] Permanently erased scan history file for ${domain} in accordance with GDPR Article 17 (Right to Erasure).`);
      return res.json({ success: true, message: `All historical scan data for ${domain} has been permanently erased from our server storage.` });
    }
    return res.status(404).json({ error: "No historical records found for this domain." });
  } catch (err: any) {
    console.error(`[Scanner] Error executing erasure for domain ${req.params.domain}:`, err);
    res.status(500).json({ error: "Failed to erase historical data.", details: err.message });
  }
});

// Configure Vite integration or static file serving
const isProduction = process.env.NODE_ENV === "production";

if (!isProduction) {
  // Integrate Vite dev server middleware
  const startDevServer = async () => {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
    
    // Fallback route for SPA
    app.use("*", async (req, res, next) => {
      try {
        const fs = await import("fs");
        let html = fs.readFileSync(path.join(process.cwd(), "index.html"), "utf-8");
        html = await vite.transformIndexHtml(req.originalUrl, html);
        res.status(200).set({ "Content-Type": "text/html" }).end(html);
      } catch (e) {
        next(e);
      }
    });
  };
  
  startDevServer();
} else {
  // Serve built static files
  const distPath = path.join(process.cwd(), "dist");
  app.use(express.static(distPath));
  app.get("*", (req, res) => {
    res.sendFile(path.join(distPath, "index.html"));
  });
}

// Fire up the engine!
app.listen(PORT, "0.0.0.0", () => {
  console.log(`[Fullstack] Compliance Consent Server running on http://localhost:${PORT}`);
});
