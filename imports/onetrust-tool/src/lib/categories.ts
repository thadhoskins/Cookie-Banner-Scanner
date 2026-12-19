/** OneTrust default Cookie Consent category IDs. */
export const COOKIE_CATEGORIES = [
  { id: "C0001", name: "Strictly Necessary" },
  { id: "C0002", name: "Performance" },
  { id: "C0003", name: "Functional" },
  { id: "C0004", name: "Targeting" },
  { id: "C0005", name: "Social Media" },
] as const;

export type CookieCategoryId = (typeof COOKIE_CATEGORIES)[number]["id"];
export type CookieCategoryName = (typeof COOKIE_CATEGORIES)[number]["name"];

export type SuggestedCategory = {
  categoryId: CookieCategoryId;
  categoryName: CookieCategoryName;
  confidence: "high" | "medium" | "low";
  reason: string;
  source: "onetrust-similar" | "known-catalog" | "description" | "name-pattern";
};

const NAME_TO_CATEGORY = new Map<string, { id: CookieCategoryId; name: CookieCategoryName }>(
  COOKIE_CATEGORIES.map((category) => [category.name.toLowerCase(), category]),
);

/** Cookiepedia / OneTrust naming variants → default category IDs. */
const CATEGORY_ALIASES: Record<string, CookieCategoryId> = {
  "strictly necessary": "C0001",
  necessary: "C0001",
  essential: "C0001",
  performance: "C0002",
  analytics: "C0002",
  statistics: "C0002",
  functional: "C0003",
  functionality: "C0003",
  preferences: "C0003",
  targeting: "C0004",
  advertising: "C0004",
  marketing: "C0004",
  "social media": "C0005",
  social: "C0005",
};

export function isUnknownClassification(value: string | null | undefined): boolean {
  if (value == null) return false;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return false;
  return normalized === "unknown" || normalized === "uncategorized" || normalized === "not categorized";
}

export function resolveCategoryLabel(label: string | null | undefined): { id: CookieCategoryId; name: CookieCategoryName } | null {
  if (!label) return null;
  const normalized = label.trim().toLowerCase();
  if (!normalized || isUnknownClassification(normalized)) return null;
  const byName = NAME_TO_CATEGORY.get(normalized);
  if (byName) return byName;
  const aliasId = CATEGORY_ALIASES[normalized];
  if (aliasId) {
    const match = COOKIE_CATEGORIES.find((category) => category.id === aliasId);
    return match ?? null;
  }
  const byId = COOKIE_CATEGORIES.find((category) => category.id.toLowerCase() === normalized);
  return byId ?? null;
}

/**
 * Well-known cookie names (Cookiepedia-style) used when live Cookiepedia lookup is unavailable.
 * Patterns use lowercase; `*` is a single wildcard segment for prefixes/suffixes.
 */
const KNOWN_COOKIES: { pattern: RegExp; categoryId: CookieCategoryId; reason: string }[] = [
  { pattern: /^(optanonconsent|optanonalertboxclosed|eupubconsent(-v2)?|usprivacy|__cf_bm)$/i, categoryId: "C0001", reason: "Consent / bot-management cookie required for site operation." },
  { pattern: /^(aws.?alb|awsalb|awsalbcors|jsessionid|phpsessid|asp\.net_sessionid|__requestverificationtoken)$/i, categoryId: "C0001", reason: "Session or load-balancer cookie required for the site to work." },
  { pattern: /^(_ga(_[a-z0-9]+)?|_gid|_gat(_[a-z0-9]+)?|_gcl_au|_gat_gtag_.*)$/i, categoryId: "C0002", reason: "Google Analytics / gtag measurement cookie." },
  { pattern: /^(_hj(session|absolute|includedinsample|firstseen|userid|recording).*)|^mp_[a-z0-9]+_mixpanel$|^ajs_(anonymous|user)_id$|^amplitude_id.*$/i, categoryId: "C0002", reason: "Product analytics cookie (Hotjar / Mixpanel / Segment / Amplitude)." },
  { pattern: /^(_clck|_clsk|cluid|mr)$/i, categoryId: "C0002", reason: "Microsoft Clarity analytics cookie." },
  { pattern: /^(lang|locale|timezone|preference|theme|sidebar|wp-settings-.*)$/i, categoryId: "C0003", reason: "Preference / localization cookie that remembers UI settings." },
  { pattern: /^(_fbp|_fbc|fr|tr)$/i, categoryId: "C0004", reason: "Meta / Facebook advertising cookie." },
  { pattern: /^(_gcl_aw|_gac_.*|ide|test_cookie|anj|uuid2|receive-cookie-deprecation)$/i, categoryId: "C0004", reason: "Ad-tech / Google Ads / AppNexus-style targeting cookie." },
  { pattern: /^(li_.*|lidc|bcookie|bscookie|personalization_id|muc_ads)$/i, categoryId: "C0005", reason: "LinkedIn / Twitter social or social-ads cookie." },
];

export function suggestFromKnownCatalog(cookieName: string): SuggestedCategory | null {
  const name = cookieName.trim();
  if (!name) return null;
  for (const entry of KNOWN_COOKIES) {
    if (!entry.pattern.test(name)) continue;
    const category = COOKIE_CATEGORIES.find((item) => item.id === entry.categoryId)!;
    return {
      categoryId: category.id,
      categoryName: category.name,
      confidence: "high",
      reason: entry.reason,
      source: "known-catalog",
    };
  }
  return null;
}

export function suggestFromDescription(text: string | null | undefined): SuggestedCategory | null {
  if (!text) return null;
  const lower = text.toLowerCase();
  const rules: { needles: string[]; categoryId: CookieCategoryId; reason: string }[] = [
    { needles: ["strictly necessary", "essential", "required for", "security", "load balanc", "session id", "authentication", "csrf", "consent"], categoryId: "C0001", reason: "Description indicates an essential / consent / session purpose." },
    { needles: ["analytics", "performance", "statistics", "measure", "heat map", "heatmap", "usage"], categoryId: "C0002", reason: "Description indicates analytics / performance measurement." },
    { needles: ["preference", "functional", "language", "localization", "remember", "ui setting"], categoryId: "C0003", reason: "Description indicates functional / preference storage." },
    { needles: ["advertis", "marketing", "targeting", "remarket", "retarget", "pixel"], categoryId: "C0004", reason: "Description indicates advertising / targeting." },
    { needles: ["social media", "share button", "facebook", "linkedin", "twitter", "x.com"], categoryId: "C0005", reason: "Description indicates social media integration." },
  ];
  for (const rule of rules) {
    if (!rule.needles.some((needle) => lower.includes(needle))) continue;
    const category = COOKIE_CATEGORIES.find((item) => item.id === rule.categoryId)!;
    return {
      categoryId: category.id,
      categoryName: category.name,
      confidence: "medium",
      reason: rule.reason,
      source: "description",
    };
  }
  return null;
}

export function suggestFromNamePattern(cookieName: string): SuggestedCategory | null {
  const name = cookieName.trim().toLowerCase();
  if (!name) return null;
  if (/^(sess|session|csrf|xsrf|auth|token|sso)/.test(name) || /sid$/.test(name)) {
    return {
      categoryId: "C0001",
      categoryName: "Strictly Necessary",
      confidence: "low",
      reason: `Cookie name "${cookieName}" looks like a session or auth token.`,
      source: "name-pattern",
    };
  }
  if (/analytics|stats|_utm|tracker|measure/.test(name)) {
    return {
      categoryId: "C0002",
      categoryName: "Performance",
      confidence: "low",
      reason: `Cookie name "${cookieName}" looks analytics-related.`,
      source: "name-pattern",
    };
  }
  if (/pref|lang|locale|theme/.test(name)) {
    return {
      categoryId: "C0003",
      categoryName: "Functional",
      confidence: "low",
      reason: `Cookie name "${cookieName}" looks preference-related.`,
      source: "name-pattern",
    };
  }
  if (/ad[s_-]|market|track|pixel|campaign/.test(name)) {
    return {
      categoryId: "C0004",
      categoryName: "Targeting",
      confidence: "low",
      reason: `Cookie name "${cookieName}" looks advertising-related.`,
      source: "name-pattern",
    };
  }
  return null;
}

export function suggestFromSimilarCategory(
  categoryLabel: string,
  similarHost: string | null,
): SuggestedCategory | null {
  const resolved = resolveCategoryLabel(categoryLabel);
  if (!resolved) return null;
  const hostNote = similarHost ? ` on host ${similarHost}` : "";
  return {
    categoryId: resolved.id,
    categoryName: resolved.name,
    confidence: "high",
    reason: `Same cookie name is already categorized as ${resolved.name} elsewhere in OneTrust${hostNote}.`,
    source: "onetrust-similar",
  };
}

/** Prefer OneTrust matches, then catalog, then description, then weak name patterns. */
export function pickBestSuggestion(candidates: Array<SuggestedCategory | null | undefined>): SuggestedCategory | null {
  const ranked = candidates.filter((item): item is SuggestedCategory => item != null);
  if (ranked.length === 0) return null;
  const order: SuggestedCategory["source"][] = ["onetrust-similar", "known-catalog", "description", "name-pattern"];
  ranked.sort((a, b) => {
    const sourceDiff = order.indexOf(a.source) - order.indexOf(b.source);
    if (sourceDiff !== 0) return sourceDiff;
    const confidenceOrder = { high: 0, medium: 1, low: 2 } as const;
    return confidenceOrder[a.confidence] - confidenceOrder[b.confidence];
  });
  return ranked[0] ?? null;
}
