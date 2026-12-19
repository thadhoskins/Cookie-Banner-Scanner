import {
  isUnknownClassification,
  pickBestSuggestion,
  resolveCategoryLabel,
  suggestFromDescription,
  suggestFromKnownCatalog,
  suggestFromNamePattern,
  suggestFromSimilarCategory,
  type SuggestedCategory,
} from "./categories";

export type InventoryCookie = {
  cookieId: string | null;
  cookieName: string;
  host: string;
  description: string | null;
  purpose: string | null;
  cookiepediaCategory: string | null;
  categoryId: string | null;
  categoryName: string | null;
  status: string | null;
  domains: string[];
  domainIds: string[];
  isNewFound: boolean;
  discoveredAt: string | null;
};

export type UnknownCookieRow = {
  cookieId: string | null;
  cookieName: string;
  host: string;
  domainName: string;
  domainId: string | null;
  description: string | null;
  currentCategory: string;
  discoveredAt: string | null;
  suggestedCategoryId: string | null;
  suggestedCategoryName: string | null;
  suggestionConfidence: SuggestedCategory["confidence"] | null;
  suggestionReason: string;
  suggestionSource: SuggestedCategory["source"] | null;
};

export function parseInventoryCookie(entry: unknown): InventoryCookie | null {
  if (!entry || typeof entry !== "object") return null;
  const row = entry as Record<string, unknown>;
  const cookieName =
    text(row.cookieName) || text(row.name) || text(row.CookieName) || text(row.cookie_name);
  if (!cookieName) return null;

  const domains: string[] = [];
  const domainIds: string[] = [];
  if (Array.isArray(row.domains)) {
    for (const domain of row.domains) {
      if (typeof domain === "string" && domain.trim()) domains.push(domain.trim());
      else if (domain && typeof domain === "object") {
        const item = domain as Record<string, unknown>;
        const name = text(item.domainName) || text(item.name) || text(item.domain);
        const id = text(item.domainId) || text(item.id);
        if (name) domains.push(name);
        if (id) domainIds.push(id);
      }
    }
  }
  if (Array.isArray(row.domainCookieCategoryList)) {
    for (const item of row.domainCookieCategoryList) {
      if (!item || typeof item !== "object") continue;
      const domain = item as Record<string, unknown>;
      const id = text(domain.domainId);
      if (id) domainIds.push(id);
    }
  }

  const categoryName =
    text(row.displayGroupName) ||
    text(row.categoryName) ||
    text(row.cookiepediaCategory) ||
    text(row.category) ||
    null;
  const categoryId = text(row.categoryId) || text(row.displayGroupId) || text(row.customCategoryName) || null;

  return {
    cookieId: text(row.cookieId) || text(row.id) || null,
    cookieName,
    host: text(row.host) || text(row.urlDomain) || "",
    description: text(row.description) || null,
    purpose: text(row.purpose) || null,
    cookiepediaCategory: text(row.cookiepediaCategory) || null,
    categoryId,
    categoryName,
    status: text(row.status) || (typeof row.status === "number" ? String(row.status) : null),
    domains: [...new Set(domains)],
    domainIds: [...new Set(domainIds)],
    isNewFound: row.isNewFound === true || row.isNewlyAdded === true,
    discoveredAt:
      optionalDate(row.discoveredAt) ||
      optionalDate(row.firstFoundDate) ||
      optionalDate(row.createdDate) ||
      optionalDate(row.createdDt) ||
      optionalDate(row.lastModifiedDate) ||
      null,
  };
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function optionalDate(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function isUnknownCookie(cookie: {
  cookiepediaCategory?: string | null;
  categoryName?: string | null;
  categoryId?: string | null;
  status?: string | null;
}): boolean {
  if (resolveCategoryLabel(cookie.categoryName)) return false;
  if (resolveCategoryLabel(cookie.cookiepediaCategory)) return false;
  if (cookie.categoryId && /^C000[1-5]$/i.test(cookie.categoryId.trim())) return false;

  if (isUnknownClassification(cookie.categoryName)) return true;
  if (isUnknownClassification(cookie.cookiepediaCategory)) return true;
  // Unreviewed inventory rows with no category yet.
  const status = cookie.status?.toUpperCase() ?? "";
  if (status === "NEW" && !cookie.categoryName?.trim() && !cookie.categoryId?.trim()) return true;
  return false;
}

export function classifyUnknownCookie(
  cookie: Pick<InventoryCookie, "cookieName" | "description" | "purpose" | "host">,
  similar: Array<Pick<InventoryCookie, "cookieName" | "categoryName" | "host" | "cookiepediaCategory">>,
): SuggestedCategory | null {
  const similarSuggestions = similar
    .filter((item) => item.cookieName.toLowerCase() === cookie.cookieName.toLowerCase())
    .map((item) => suggestFromSimilarCategory(item.categoryName || item.cookiepediaCategory || "", item.host || null));

  return pickBestSuggestion([
    ...similarSuggestions,
    suggestFromKnownCatalog(cookie.cookieName),
    suggestFromDescription(cookie.description),
    suggestFromDescription(cookie.purpose),
    suggestFromNamePattern(cookie.cookieName),
  ]);
}

export function toUnknownCookieRow(
  cookie: InventoryCookie,
  suggestion: SuggestedCategory | null,
  domainFallback?: { domainId: string | null; domainName: string; discoveredAt?: string | null },
): UnknownCookieRow {
  const domainName = cookie.domains[0] || domainFallback?.domainName || cookie.host || "—";
  const domainId = cookie.domainIds[0] || domainFallback?.domainId || null;
  const discoveredAt = cookie.discoveredAt || domainFallback?.discoveredAt || null;
  const current =
    cookie.categoryName ||
    cookie.cookiepediaCategory ||
    (cookie.status?.toUpperCase() === "NEW" ? "NEW / Unknown" : "Unknown");

  if (!suggestion) {
    return {
      cookieId: cookie.cookieId,
      cookieName: cookie.cookieName,
      host: cookie.host,
      domainName,
      domainId,
      description: cookie.description,
      currentCategory: current,
      discoveredAt,
      suggestedCategoryId: null,
      suggestedCategoryName: null,
      suggestionConfidence: null,
      suggestionReason:
        "No similar categorized cookie in OneTrust and no known catalog/pattern match. Review with the site owner before assigning a category.",
      suggestionSource: null,
    };
  }

  return {
    cookieId: cookie.cookieId,
    cookieName: cookie.cookieName,
    host: cookie.host,
    domainName,
    domainId,
    description: cookie.description,
    currentCategory: current,
    discoveredAt,
    suggestedCategoryId: suggestion.categoryId,
    suggestedCategoryName: suggestion.categoryName,
    suggestionConfidence: suggestion.confidence,
    suggestionReason: suggestion.reason,
    suggestionSource: suggestion.source,
  };
}
