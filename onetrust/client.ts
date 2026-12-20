import { parseOneTrustHost } from "./hosts";
import {
  classifyUnknownCookie,
  elsewhereOf,
  isUnknownCookie,
  parseInventoryCookie,
  toUnknownCookieRow,
  type InventoryCookie,
  type UnknownCookieRow,
} from "./cookies";
import {
  buildPublishRequests,
  type PublishInput,
  type PublishOutcome,
  type PublishRequestItem,
  type PublishScriptType,
} from "./publish";
import {
  emptyChannelDetails,
  needsScriptPublish,
  parseInstant,
  parsePublishStatus,
  type ScriptChannelDetails,
  type ScriptPublishRow,
} from "./scripts";
import { buildSchedulePayload, type DomainRef, type ScheduleInput, type SchedulePayloadItem } from "./schedule";

export type OneTrustConfig = {
  host: string;
  clientId: string;
  clientSecret: string;
  /** Writes are switched off (ONETRUST_WRITES=false): a COOKIE_READ credential is enough. */
  readOnly?: boolean;
};

/** Progress of a long call: `done` of `total` websites (or items). */
export type Progress = (done: number, total: number) => void;

export type Website = {
  domainId: string;
  domainName: string;
  status: string;
  lastScannedDate: string | null;
  scheduledDateOfNextScan: string | null;
  /** Present only when OneTrust includes it on the list response (often omitted). */
  intervalType: string | null;
  /** Present only when OneTrust includes it on the list response (often omitted). */
  timeInterval: number | null;
  orgName: string;
  externalOrgId: string;
};

export type ScheduleOutcome = {
  domainId: string;
  domainName: string;
  success: boolean;
  message: string;
  nextScanDate?: string;
};

export class OneTrustError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "OneTrustError";
  }
}

type TokenCache = Map<string, { token: string; expiresAt: number }>;

function tokenCache(): TokenCache {
  const globalCache = globalThis as unknown as { onetrustTokens?: TokenCache };
  globalCache.onetrustTokens ??= new Map();
  return globalCache.onetrustTokens;
}

export function clearTokenCache(): void {
  tokenCache().clear();
}

export function readConfig(
  env: Record<string, string | undefined> = process.env,
): { ok: true; value: OneTrustConfig } | { ok: false; error: string; missing: string[] } {
  const missing: string[] = [];
  const hostRaw = env.ONETRUST_HOST;
  const clientId = env.ONETRUST_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.ONETRUST_CLIENT_SECRET?.trim() ?? "";
  if (!hostRaw?.trim()) missing.push("ONETRUST_HOST");
  if (!clientId) missing.push("ONETRUST_CLIENT_ID");
  if (!clientSecret) missing.push("ONETRUST_CLIENT_SECRET");
  if (missing.length > 0) {
    return { ok: false, error: "OneTrust credentials are not configured.", missing };
  }
  const host = parseOneTrustHost(hostRaw);
  if (!host) {
    return {
      ok: false,
      error: "ONETRUST_HOST must be the OneTrust app hostname, such as app.onetrust.com or app-eu.onetrust.com.",
      missing: [],
    };
  }
  return { ok: true, value: { host, clientId, clientSecret } };
}

async function errorMessage(response: Response): Promise<string> {
  const text = await response.text();
  try {
    const body = JSON.parse(text) as { message?: unknown; error?: unknown; error_description?: unknown };
    for (const value of [body.message, body.error_description, body.error]) {
      if (typeof value === "string" && value.trim()) return value.trim().slice(0, 300);
    }
  } catch {
    // OneTrust sometimes returns plain text.
  }
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.slice(0, 300) || `OneTrust returned HTTP ${response.status}.`;
}

async function request(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const response = await fetchImpl(url, { ...init, redirect: "error" });
  if (response.status !== 429) return response;
  const waitSeconds = Number(response.headers.get("Retry-After") ?? "2");
  const delay = Number.isFinite(waitSeconds) ? Math.min(Math.max(waitSeconds, 1), 30) : 2;
  await new Promise((resolve) => setTimeout(resolve, delay * 1000));
  return fetchImpl(url, { ...init, redirect: "error" });
}

async function accessToken(config: OneTrustConfig, fetchImpl: typeof fetch): Promise<string> {
  const cacheKey = `${config.host}\n${config.clientId}\n${config.readOnly ? "read" : "write"}`;
  const cached = tokenCache().get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.token;

  const form = new FormData();
  form.set("grant_type", "client_credentials");
  form.set("client_id", config.clientId);
  form.set("client_secret", config.clientSecret);
  const response = await request(`${origin(config.host)}/api/access/v1/oauth/token`, { method: "POST", body: form }, fetchImpl);
  if (!response.ok) {
    throw new OneTrustError(`OneTrust rejected the client credential. ${await errorMessage(response)}`, response.status);
  }
  const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown; "ot-scopes"?: unknown; ot_scopes?: unknown };
  if (typeof body.access_token !== "string" || body.access_token.length === 0) {
    throw new OneTrustError("OneTrust did not return an access token.", 502);
  }
  const scopes = String(body["ot-scopes"] ?? body.ot_scopes ?? "");
  const granted = scopes.split(",").map((scope) => scope.trim());
  if (!granted.includes("COOKIE") && !(config.readOnly && granted.includes("COOKIE_READ"))) {
    throw new OneTrustError("This client credential does not include the COOKIE scope.", 403);
  }
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 600;
  const ttl = Math.min(Math.max(expiresIn - 60, 60), 3600);
  tokenCache().set(cacheKey, { token: body.access_token, expiresAt: Date.now() + ttl * 1000 });
  return body.access_token;
}

function origin(host: string): string {
  if (host.startsWith("127.0.0.1") || host.startsWith("localhost")) return `http://${host}`;
  return `https://${host}`;
}

function textField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optionalDate(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function optionalIntervalType(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim().toUpperCase() : null;
}

function optionalTimeInterval(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export async function listWebsites(config: OneTrustConfig, fetchImpl: typeof fetch = fetch): Promise<Website[]> {
  const token = await accessToken(config, fetchImpl);
  const websites: Website[] = [];
  let page = 0;
  let totalPages = 1;
  while (page < totalPages && page < 30) {
    const url = new URL(`${origin(config.host)}/api/cmp/v1/webscans`);
    url.searchParams.set("page", String(page));
    url.searchParams.set("size", "100");
    url.searchParams.set("sortBy", "Url");
    url.searchParams.set("direction", "ASC");
    const response = await request(
      url.toString(),
      { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
      fetchImpl,
    );
    if (!response.ok) throw new OneTrustError(`Could not list websites. ${await errorMessage(response)}`, response.status);
    const body = (await response.json()) as { content?: unknown; totalPages?: unknown };
    const content = Array.isArray(body.content) ? body.content : [];
    for (const entry of content) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as Record<string, unknown>;
      if (typeof row.domainId !== "string" || typeof row.domainName !== "string") continue;
      websites.push({
        domainId: row.domainId,
        domainName: row.domainName,
        status: textField(row.status),
        lastScannedDate: optionalDate(row.lastScannedDate),
        scheduledDateOfNextScan: optionalDate(row.scheduledDateOfNextScan),
        intervalType: optionalIntervalType(row.intervalType),
        timeInterval: optionalTimeInterval(row.timeInterval),
        orgName: textField(row.orgName),
        externalOrgId: textField(row.externalOrgId),
      });
    }
    totalPages = typeof body.totalPages === "number" ? body.totalPages : page + 1;
    page += 1;
  }
  return websites;
}

/** OneTrust rejects more than 5 domains per schedule request. */
const SCHEDULE_BATCH = 5;

/** Keep script-detail fetches modest to stay under rate limits. */
const SCRIPT_CONCURRENCY = 5;

export async function getScriptDetails(
  config: OneTrustConfig,
  domainId: string,
  fetchImpl: typeof fetch = fetch,
  scriptType: "production" | "test" = "production",
): Promise<{
  publishStatus: ReturnType<typeof parsePublishStatus>;
  publishDate: string | null;
  publishVersion: string | null;
  publishBy: string | null;
}> {
  const token = await accessToken(config, fetchImpl);
  const url = new URL(`${origin(config.host)}/api/cmp/v1/domains/${encodeURIComponent(domainId)}/script-details`);
  url.searchParams.set("scriptType", scriptType);
  const response = await request(
    url.toString(),
    { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
    fetchImpl,
  );
  if (!response.ok) {
    throw new OneTrustError(`Could not load script details. ${await errorMessage(response)}`, response.status);
  }
  const body = (await response.json()) as Record<string, unknown>;
  return {
    publishStatus: parsePublishStatus(body.publishStatus),
    publishDate: optionalDate(body.publishDate),
    publishVersion: textField(body.publishVersion) || null,
    publishBy: textField(body.publishBy) || null,
  };
}

export type CompletedScan = {
  scanId: string;
  crawlEndDt: string | null;
};

/** Paginate completed scans; OneTrust has no reliable sort on this endpoint. */
export async function listCompletedScans(
  config: OneTrustConfig,
  domainId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CompletedScan[]> {
  const token = await accessToken(config, fetchImpl);
  const scans: CompletedScan[] = [];
  let page = 0;
  let totalPages = 1;
  while (page < totalPages && page < 30) {
    const url = new URL(`${origin(config.host)}/api/cmp/v1/webscans/domains/${encodeURIComponent(domainId)}/scans`);
    url.searchParams.set("status", "COMPLETED");
    url.searchParams.set("page", String(page));
    url.searchParams.set("size", "100");
    const response = await request(
      url.toString(),
      { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
      fetchImpl,
    );
    if (!response.ok) {
      throw new OneTrustError(`Could not list scans. ${await errorMessage(response)}`, response.status);
    }
    const body = (await response.json()) as { content?: unknown; totalPages?: unknown };
    const content = Array.isArray(body.content) ? body.content : [];
    for (const entry of content) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as Record<string, unknown>;
      if (typeof row.scanId !== "string" || row.scanId.length === 0) continue;
      const crawlEndDt = optionalDate(row.crawlEndDt) ?? optionalDate(row.crawlStartDt);
      scans.push({ scanId: row.scanId, crawlEndDt });
    }
    totalPages = typeof body.totalPages === "number" ? body.totalPages : page + 1;
    page += 1;
  }
  return scans;
}

export async function getLatestCompletedScan(
  config: OneTrustConfig,
  domainId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CompletedScan | null> {
  const scans = await listCompletedScans(config, domainId, fetchImpl);
  let best: { scan: CompletedScan; sortKey: number } | null = null;
  for (const scan of scans) {
    const sortKey = parseInstant(scan.crawlEndDt);
    if (sortKey == null) continue;
    if (!best || sortKey > best.sortKey) best = { scan, sortKey };
  }
  return best?.scan ?? null;
}

export async function getScanDelta(
  config: OneTrustConfig,
  domainId: string,
  scanId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ addedCookieCount: number; removedCookieCount: number; addedCookies: InventoryCookie[] }> {
  const token = await accessToken(config, fetchImpl);
  const url = `${origin(config.host)}/api/cmp/v1/webscans/domains/${encodeURIComponent(domainId)}/scans/${encodeURIComponent(scanId)}/scandelta`;
  const response = await request(
    url,
    { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
    fetchImpl,
  );
  if (!response.ok) {
    throw new OneTrustError(`Could not load scan delta. ${await errorMessage(response)}`, response.status);
  }
  const body = (await response.json()) as { addedCookies?: unknown; removedCookies?: unknown };
  const addedRaw = Array.isArray(body.addedCookies) ? body.addedCookies : [];
  const removed = Array.isArray(body.removedCookies) ? body.removedCookies.length : 0;
  const addedCookies = addedRaw.map(parseInventoryCookie).filter((cookie): cookie is InventoryCookie => cookie != null);
  return { addedCookieCount: addedCookies.length || addedRaw.length, removedCookieCount: removed, addedCookies };
}

export async function listCookiesByFilter(
  config: OneTrustConfig,
  options: {
    cookieName?: string;
    status?: string[];
    pageSize?: number;
    maxPages?: number;
  } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<InventoryCookie[]> {
  const token = await accessToken(config, fetchImpl);
  const cookies: InventoryCookie[] = [];
  let page = 0;
  let totalPages = 1;
  const pageSize = options.pageSize ?? 100;
  const maxPages = options.maxPages ?? 30;
  while (page < totalPages && page < maxPages) {
    const url = new URL(`${origin(config.host)}/api/cmp/v1/webscans/languages/en/cookies/filter`);
    url.searchParams.set("page", String(page));
    url.searchParams.set("size", String(pageSize));
    url.searchParams.set("sortBy", "cookieName");
    url.searchParams.set("direction", "asc");
    if (options.cookieName) url.searchParams.set("cookieName", options.cookieName);
    const response = await request(
      url.toString(),
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          status: options.status ?? [],
          source: [],
          lifespan: [],
          categories: [],
          domainCategoryOverrides: [],
          domains: [],
        }),
      },
      fetchImpl,
    );
    if (!response.ok) {
      throw new OneTrustError(`Could not list cookies. ${await errorMessage(response)}`, response.status);
    }
    const body = (await response.json()) as { content?: unknown; totalPages?: unknown };
    const content = Array.isArray(body.content) ? body.content : [];
    for (const entry of content) {
      const cookie = parseInventoryCookie(entry);
      if (cookie) cookies.push(cookie);
    }
    totalPages = typeof body.totalPages === "number" ? body.totalPages : page + 1;
    page += 1;
  }
  return cookies;
}

async function findSimilarCategorizedCookies(
  config: OneTrustConfig,
  cookieName: string,
  fetchImpl: typeof fetch,
  cache: Map<string, InventoryCookie[]>,
): Promise<InventoryCookie[]> {
  const key = cookieName.toLowerCase();
  const cached = cache.get(key);
  if (cached) return cached;
  const matches = await listCookiesByFilter(
    config,
    { cookieName, status: ["REVIEWED"], pageSize: 20, maxPages: 1 },
    fetchImpl,
  );
  const categorized = matches.filter((cookie) => !isUnknownCookie(cookie));
  cache.set(key, categorized);
  return categorized;
}

/**
 * Unknown / uncategorized cookies with a suggested category.
 * Uses OneTrust inventory (NEW + Unknown), similar reviewed cookies, and a known-cookie catalog
 * (live Cookiepedia web lookup is Cloudflare-blocked).
 */
export async function listUnknownCookies(
  config: OneTrustConfig,
  fetchImpl: typeof fetch = fetch,
  onProgress?: Progress,
): Promise<UnknownCookieRow[]> {
  const websites = await listWebsites(config, fetchImpl);
  const websiteById = new Map(websites.map((site) => [site.domainId.toLowerCase(), site]));
  const websiteByName = new Map(websites.map((site) => [site.domainName.toLowerCase(), site]));

  const inventory = await listCookiesByFilter(config, { status: ["NEW"], pageSize: 100, maxPages: 30 }, fetchImpl);
  const unknownFromInventory = inventory.filter((cookie) => isUnknownCookie(cookie));

  // Also pull newly added unknowns from each site's latest completed scan delta.
  const fromScans: InventoryCookie[] = [];
  for (let index = 0; index < websites.length; index += SCRIPT_CONCURRENCY) {
    const slice = websites.slice(index, index + SCRIPT_CONCURRENCY);
    await Promise.all(
      slice.map(async (site) => {
        try {
          const latest = await getLatestCompletedScan(config, site.domainId, fetchImpl);
          if (!latest) return;
          const delta = await getScanDelta(config, site.domainId, latest.scanId, fetchImpl);
          for (const cookie of delta.addedCookies) {
            if (!isUnknownCookie(cookie)) continue;
            fromScans.push({
              ...cookie,
              domains: cookie.domains.length > 0 ? cookie.domains : [site.domainName],
              domainIds: cookie.domainIds.length > 0 ? cookie.domainIds : [site.domainId],
              discoveredAt: cookie.discoveredAt || latest.crawlEndDt || site.lastScannedDate,
              isNewFound: true,
            });
          }
        } catch {
          // Skip domains that fail scan/delta lookups; inventory NEW rows still cover many cases.
        }
      }),
    );
    onProgress?.(Math.min(index + SCRIPT_CONCURRENCY, websites.length), websites.length);
  }

  const merged = new Map<string, InventoryCookie>();
  for (const cookie of [...unknownFromInventory, ...fromScans]) {
    const key = `${cookie.cookieName.toLowerCase()}|${cookie.host.toLowerCase()}|${(cookie.domainIds[0] || cookie.domains[0] || "").toLowerCase()}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, cookie);
      continue;
    }
    // Prefer the row with a discovery date / cookie id.
    if (!existing.discoveredAt && cookie.discoveredAt) merged.set(key, cookie);
    else if (!existing.cookieId && cookie.cookieId) merged.set(key, { ...existing, cookieId: cookie.cookieId });
  }

  const similarCache = new Map<string, InventoryCookie[]>();
  const rows: UnknownCookieRow[] = [];
  for (const cookie of merged.values()) {
    const similar = await findSimilarCategorizedCookies(config, cookie.cookieName, fetchImpl, similarCache);
    const suggestion = classifyUnknownCookie(cookie, similar);
    const domainId = cookie.domainIds[0] ?? null;
    const site =
      (domainId ? websiteById.get(domainId.toLowerCase()) : undefined) ||
      (cookie.domains[0] ? websiteByName.get(cookie.domains[0].toLowerCase()) : undefined) ||
      (cookie.host ? websiteByName.get(cookie.host.toLowerCase()) : undefined);
    rows.push({
      ...toUnknownCookieRow(cookie, suggestion, {
        domainId: site?.domainId ?? domainId,
        domainName: site?.domainName ?? cookie.domains[0] ?? cookie.host ?? "—",
        discoveredAt: cookie.discoveredAt || site?.lastScannedDate || null,
      }),
      elsewhere: elsewhereOf(cookie.cookieName, similar),
    });
  }

  rows.sort((a, b) => {
    const aTime = parseInstant(a.discoveredAt) ?? 0;
    const bTime = parseInstant(b.discoveredAt) ?? 0;
    if (aTime !== bTime) return bTime - aTime;
    return a.cookieName.localeCompare(b.cookieName);
  });
  return rows;
}

function emptyDeltaFields(): Pick<
  ScriptPublishRow,
  "latestScanId" | "addedCookieCount" | "removedCookieCount" | "deltaError"
> {
  return { latestScanId: null, addedCookieCount: null, removedCookieCount: null, deltaError: null };
}

async function loadCookieDeltaForPublish(
  config: OneTrustConfig,
  site: Website,
  publishDate: string | null,
  publishStatus: ReturnType<typeof parsePublishStatus>,
  fetchImpl: typeof fetch,
): Promise<Pick<ScriptPublishRow, "latestScanId" | "addedCookieCount" | "removedCookieCount" | "deltaError">> {
  if (publishStatus !== "PUBLISHED") return emptyDeltaFields();
  const publishedAt = parseInstant(publishDate);
  const scannedAt = parseInstant(site.lastScannedDate);
  if (publishedAt == null || scannedAt == null || scannedAt <= publishedAt) {
    return { latestScanId: null, addedCookieCount: 0, removedCookieCount: 0, deltaError: null };
  }
  try {
    // scandelta is vs the previous scan only — sum every completed scan after publish.
    const scans = await listCompletedScans(config, site.domainId, fetchImpl);
    if (scans.length === 0) {
      return {
        latestScanId: null,
        addedCookieCount: null,
        removedCookieCount: null,
        deltaError: "No completed scan found to compare cookie changes.",
      };
    }

    const postPublish: { scan: CompletedScan; sortKey: number }[] = [];
    for (const scan of scans) {
      const sortKey = parseInstant(scan.crawlEndDt);
      if (sortKey == null || sortKey <= publishedAt) continue;
      postPublish.push({ scan, sortKey });
    }
    postPublish.sort((a, b) => a.sortKey - b.sortKey);

    if (postPublish.length === 0) {
      return {
        latestScanId: null,
        addedCookieCount: null,
        removedCookieCount: null,
        deltaError: "Last scan is newer than publish, but no dated completed scan after publish was found.",
      };
    }

    let addedCookieCount = 0;
    let removedCookieCount = 0;
    for (const { scan } of postPublish) {
      const delta = await getScanDelta(config, site.domainId, scan.scanId, fetchImpl);
      addedCookieCount += delta.addedCookieCount;
      removedCookieCount += delta.removedCookieCount;
    }

    const latest = postPublish[postPublish.length - 1]!.scan;
    return {
      latestScanId: latest.scanId,
      addedCookieCount,
      removedCookieCount,
      deltaError: null,
    };
  } catch (cause) {
    return {
      latestScanId: null,
      addedCookieCount: null,
      removedCookieCount: null,
      deltaError: cause instanceof Error ? cause.message : "Could not load scan delta.",
    };
  }
}

function toChannelDetails(details: {
  publishStatus: ReturnType<typeof parsePublishStatus>;
  publishDate: string | null;
  publishVersion: string | null;
  publishBy: string | null;
}): ScriptChannelDetails {
  return {
    publishStatus: details.publishStatus,
    publishDate: details.publishDate,
    publishVersion: details.publishVersion,
    publishBy: details.publishBy,
  };
}

/** Test and production script details for one website, with cookie changes since the production publish. */
export async function loadWebsiteScriptRow(
  config: OneTrustConfig,
  site: Website,
  fetchImpl: typeof fetch = fetch,
): Promise<ScriptPublishRow> {
  const [testResult, productionResult] = await Promise.allSettled([
    getScriptDetails(config, site.domainId, fetchImpl, "test"),
    getScriptDetails(config, site.domainId, fetchImpl, "production"),
  ]);

  const test =
    testResult.status === "fulfilled" ? toChannelDetails(testResult.value) : emptyChannelDetails();
  const production =
    productionResult.status === "fulfilled"
      ? toChannelDetails(productionResult.value)
      : emptyChannelDetails();

  const channelErrors: string[] = [];
  if (testResult.status === "rejected") {
    channelErrors.push(
      `Test: ${testResult.reason instanceof Error ? testResult.reason.message : "Could not load test script details."}`,
    );
  }
  if (productionResult.status === "rejected") {
    channelErrors.push(
      `Production: ${productionResult.reason instanceof Error ? productionResult.reason.message : "Could not load production script details."}`,
    );
  }

  let delta = emptyDeltaFields();
  if (productionResult.status === "fulfilled") {
    try {
      delta = await loadCookieDeltaForPublish(
        config,
        site,
        production.publishDate,
        production.publishStatus,
        fetchImpl,
      );
    } catch (cause) {
      delta = {
        ...emptyDeltaFields(),
        deltaError: cause instanceof Error ? cause.message : "Could not load scan delta.",
      };
    }
  }

  return {
    domainId: site.domainId,
    domainName: site.domainName,
    orgName: site.orgName,
    lastScannedDate: site.lastScannedDate,
    test,
    production,
    ...delta,
    error: channelErrors.length > 0 ? channelErrors.join(" ") : null,
  };
}

/** Load test and production script details for every website (banner cookies need production). */
export async function listWebsiteScripts(
  config: OneTrustConfig,
  fetchImpl: typeof fetch = fetch,
  onProgress?: Progress,
  websitesIn?: Website[],
): Promise<ScriptPublishRow[]> {
  const websites = websitesIn ?? (await listWebsites(config, fetchImpl));
  const rows: ScriptPublishRow[] = new Array(websites.length);
  for (let index = 0; index < websites.length; index += SCRIPT_CONCURRENCY) {
    const slice = websites.slice(index, index + SCRIPT_CONCURRENCY);
    await Promise.all(
      slice.map(async (site, offset) => {
        rows[index + offset] = await loadWebsiteScriptRow(config, site, fetchImpl);
      }),
    );
    onProgress?.(Math.min(index + SCRIPT_CONCURRENCY, websites.length), websites.length);
  }
  return rows;
}

export { needsScriptPublish };
export type { ScriptPublishRow };

export async function scheduleWebsites(
  config: OneTrustConfig,
  input: ScheduleInput,
  fetchImpl: typeof fetch = fetch,
  now = new Date(),
  onProgress?: Progress,
): Promise<{ dryRun: boolean; requests: SchedulePayloadItem[]; outcomes: ScheduleOutcome[] }> {
  const requests = buildSchedulePayload(input.domains, {
    geoLocation: input.geoLocation,
    stagger: input.stagger,
    emailRecipient: input.emailRecipient,
    now,
    scanNow: input.scanNow,
  });
  if (input.dryRun) return { dryRun: true, requests, outcomes: [] };
  if (!input.confirm) {
    throw new OneTrustError("Confirm the schedule before applying it.", 400);
  }

  const token = await accessToken(config, fetchImpl);
  const names = new Map(input.domains.map((domain) => [domain.domainId, domain.domainName]));
  const outcomes: ScheduleOutcome[] = [];
  for (let index = 0; index < requests.length; index += SCHEDULE_BATCH) {
    const batch = requests.slice(index, index + SCHEDULE_BATCH);
    const response = await request(
      `${origin(config.host)}/api/cmp/v1/webscans/domains/schedule`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(batch),
      },
      fetchImpl,
    );
    if (!response.ok) {
      const message = await errorMessage(response);
      for (const item of batch) {
        outcomes.push({
          domainId: item.domainId,
          domainName: names.get(item.domainId) ?? item.domainId,
          success: false,
          message,
          nextScanDate: item.nextScanDate,
        });
      }
      onProgress?.(outcomes.length, requests.length);
      continue;
    }
    const body = (await response.json()) as unknown;
    const rows = Array.isArray(body) ? body : [];
    const byId = new Map<string, { success?: unknown; message?: unknown }>();
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const record = row as { entityId?: unknown; success?: unknown; message?: unknown };
      if (typeof record.entityId === "string") byId.set(record.entityId.toLowerCase(), record);
    }
    for (const item of batch) {
      const row = byId.get(item.domainId.toLowerCase());
      outcomes.push({
        domainId: item.domainId,
        domainName: names.get(item.domainId) ?? item.domainId,
        success: row?.success === true,
        message: typeof row?.message === "string" ? row.message : row ? "OneTrust did not confirm this website." : "OneTrust omitted this website from the response.",
        nextScanDate: item.nextScanDate,
      });
    }
    onProgress?.(outcomes.length, requests.length);
  }
  return { dryRun: false, requests, outcomes };
}

/**
 * Publish Cookie Consent scripts via PUT /api/cmp/v1/domains/publish.
 * Empty body keeps the last publish settings (languages, autoblock, etc.).
 * Production requires a recent test publish — when publishTestFirst is set, test is published first.
 */
export async function publishScripts(
  config: OneTrustConfig,
  input: PublishInput,
  fetchImpl: typeof fetch = fetch,
  onProgress?: Progress,
): Promise<{ dryRun: boolean; requests: PublishRequestItem[]; outcomes: PublishOutcome[] }> {
  const requests = buildPublishRequests(input);
  if (input.dryRun) return { dryRun: true, requests, outcomes: [] };
  if (!input.confirm) {
    throw new OneTrustError("Confirm the publish before applying it.", 400);
  }

  const outcomes: PublishOutcome[] = [];
  for (let index = 0; index < requests.length; index += SCRIPT_CONCURRENCY) {
    const slice = requests.slice(index, index + SCRIPT_CONCURRENCY);
    const batch = await Promise.all(
      slice.map(async (item): Promise<PublishOutcome> => {
        try {
          if (item.publishTestFirst) {
            await publishOneScript(config, item.domainId, "test", fetchImpl);
          }
          await publishOneScript(config, item.domainId, item.scriptType, fetchImpl);
          return {
            domainId: item.domainId,
            domainName: item.domainName,
            success: true,
            message: item.publishTestFirst
              ? `Published test, then ${item.scriptType}.`
              : `Published ${item.scriptType}.`,
            scriptType: item.scriptType,
          };
        } catch (cause) {
          return {
            domainId: item.domainId,
            domainName: item.domainName,
            success: false,
            message: cause instanceof Error ? cause.message : "Could not publish script.",
            scriptType: item.scriptType,
          };
        }
      }),
    );
    outcomes.push(...batch);
    onProgress?.(outcomes.length, requests.length);
  }

  return { dryRun: false, requests, outcomes };
}

export async function publishOneScript(
  config: OneTrustConfig,
  domainId: string,
  scriptType: PublishScriptType,
  fetchImpl: typeof fetch,
  settings: Record<string, unknown> = {},
): Promise<void> {
  const token = await accessToken(config, fetchImpl);
  const url = new URL(`${origin(config.host)}/api/cmp/v1/domains/publish`);
  url.searchParams.set("website", domainId);
  url.searchParams.set("scriptType", scriptType);
  const response = await request(
    url.toString(),
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      // Empty settings: OneTrust reuses the last publish configuration. A first publish
      // (onboarding) may send its banner template and geolocation rules.
      body: JSON.stringify(settings),
    },
    fetchImpl,
  );
  if (!response.ok) {
    throw new OneTrustError(`Could not publish ${scriptType} script. ${await errorMessage(response)}`, response.status);
  }
}

// ---------------------------------------------------------------- calls added for the categorizer and onboarding
//
// The request shapes follow OneTrust's API reference (Update Cookie, Add Websites to Scan, Get
// Script for Website). They have not been tried against the live API yet: confirm each on a
// low-risk website before using it in bulk (docs/MERGE-PLAN.md §3.6). The review step shows
// exactly what will be sent. A 200 can still list changes that weren't made, so every answer is
// checked for errors.

/** One cookie's new category, for every website it is on, with per-website overrides. */
export type CookieCategoryUpdate = {
  key: string;
  cookieId: string;
  cookieName: string;
  categoryId: string;
  domains: { domainId: string; domainName: string; categoryId: string }[];
};

export type CookieUpdateOutcome = { key: string; cookieId: string; cookieName: string; domainId: string; domainName: string; success: boolean; message: string };

/** What Update Cookie is sent for one cookie. */
export function cookieUpdateRequest(u: CookieCategoryUpdate): { method: "PUT"; path: string; body: Record<string, unknown> } {
  return {
    method: "PUT",
    path: `/api/cookiemanager/v1/cookies/${encodeURIComponent(u.cookieId)}`,
    body: {
      customCategoryName: u.categoryId,
      domainCookieCategoryList: u.domains.map((d) => ({ domainId: d.domainId, categoryId: d.categoryId })),
    },
  };
}

/** Errors listed in a 200 answer ("changes that weren't made"). */
function listedErrors(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  for (const k of ["errors", "errorMessages", "failed", "failures"]) {
    const v = b[k];
    if (Array.isArray(v) && v.length) return v.map((x) => (typeof x === "string" ? x : (x as { message?: string })?.message ?? JSON.stringify(x))).join("; ").slice(0, 300);
  }
  if (b.success === false) return typeof b.message === "string" ? b.message : "OneTrust reported the change as not made.";
  return null;
}

const COOKIE_CONCURRENCY = 3;

export async function updateCookieCategories(
  config: OneTrustConfig,
  updates: CookieCategoryUpdate[],
  fetchImpl: typeof fetch = fetch,
  onProgress?: Progress,
): Promise<CookieUpdateOutcome[]> {
  const token = await accessToken(config, fetchImpl);
  const outcomes: CookieUpdateOutcome[] = [];
  for (let index = 0; index < updates.length; index += COOKIE_CONCURRENCY) {
    const slice = updates.slice(index, index + COOKIE_CONCURRENCY);
    const done = await Promise.all(slice.map(async (u): Promise<CookieUpdateOutcome[]> => {
      const req = cookieUpdateRequest(u);
      const each = (success: boolean, message: string) => u.domains.map((d) => ({ key: u.key, cookieId: u.cookieId, cookieName: u.cookieName, domainId: d.domainId, domainName: d.domainName, success, message }));
      try {
        const response = await request(`${origin(config.host)}${req.path}`, {
          method: req.method,
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify(req.body),
        }, fetchImpl);
        if (!response.ok) return each(false, `Could not update the cookie. ${await errorMessage(response)}`);
        const text = await response.text();
        let body: unknown = null;
        try { body = text ? JSON.parse(text) : null; } catch { /* plain text */ }
        const err = listedErrors(body);
        return err ? each(false, err) : each(true, `Set to ${u.categoryId}.`);
      } catch (cause) {
        return each(false, cause instanceof Error ? cause.message : "Could not update the cookie.");
      }
    }));
    outcomes.push(...done.flat());
    onProgress?.(Math.min(index + COOKIE_CONCURRENCY, updates.length), updates.length);
  }
  return outcomes;
}

/** What Add Websites to Scan is sent for one new website. */
export function createWebsiteRequest(x: { domainName: string; externalOrgId: string }): { method: "POST"; path: string; body: unknown[] } {
  const q = x.externalOrgId ? `?externalOrgId=${encodeURIComponent(x.externalOrgId)}` : "";
  return { method: "POST", path: `/api/cookiemanager/v2/websites${q}`, body: [{ url: `https://${x.domainName}` }] };
}

/** Create a website in OneTrust. Returns its id: from the answer, or found in the website list. */
export async function createWebsite(config: OneTrustConfig, x: { domainName: string; externalOrgId: string }, fetchImpl: typeof fetch = fetch): Promise<{ domainId: string }> {
  const token = await accessToken(config, fetchImpl);
  const req = createWebsiteRequest(x);
  const response = await request(`${origin(config.host)}${req.path}`, {
    method: req.method,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(req.body),
  }, fetchImpl);
  if (!response.ok) throw new OneTrustError(`Could not create the website. ${await errorMessage(response)}`, response.status);
  const text = await response.text();
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* plain text */ }
  const err = listedErrors(body);
  if (err) throw new OneTrustError(`Could not create the website. ${err}`, 502);
  const rows = Array.isArray(body) ? body : body && typeof body === "object" && Array.isArray((body as { content?: unknown }).content) ? (body as { content: unknown[] }).content : [body];
  for (const r of rows) {
    const o = (r ?? {}) as Record<string, unknown>;
    const id = textField(o.domainId) || textField(o.websiteId) || textField(o.id);
    if (id) return { domainId: id };
  }
  const found = (await listWebsites(config, fetchImpl)).find((w) => w.domainName.toLowerCase() === x.domainName.toLowerCase());
  if (found) return { domainId: found.domainId };
  throw new OneTrustError("OneTrust accepted the website but did not say its id, and it is not in the website list yet.", 502);
}

/** The production script tag for a website: from Get Script for Website, or built from the website's script id. */
export async function getScriptTag(config: OneTrustConfig, website: { domainId: string; domainName: string }, fetchImpl: typeof fetch = fetch): Promise<{ tag: string; from: "onetrust" | "built" }> {
  const token = await accessToken(config, fetchImpl);
  const url = new URL(`${origin(config.host)}/api/cmp/v1/domains/scripts`);
  url.searchParams.set("website", website.domainName);
  try {
    const response = await request(url.toString(), { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } }, fetchImpl);
    if (response.ok) {
      const text = await response.text();
      const find = (v: unknown): string | null => {
        if (typeof v === "string") return /<script[\s>]/i.test(v) ? v : null;
        if (Array.isArray(v)) { for (const x of v) { const f = find(x); if (f) return f; } return null; }
        if (v && typeof v === "object") { for (const x of Object.values(v)) { const f = find(x); if (f) return f; } }
        return null;
      };
      let body: unknown = text;
      try { body = JSON.parse(text); } catch { /* plain text */ }
      const tag = find(body);
      if (tag) return { tag: tag.trim(), from: "onetrust" };
    }
  } catch { /* fall back to the standard tag */ }
  return { tag: standardScriptTag(website.domainId), from: "built" };
}

/** OneTrust's standard production tag for a script id. */
export function standardScriptTag(scriptId: string): string {
  return `<script src="https://cdn.cookielaw.org/scripttemplates/otSDKStub.js" type="text/javascript" charset="UTF-8" data-domain-script="${scriptId}"></script>\n<script type="text/javascript">function OptanonWrapper() { }</script>`;
}

export function publicConfig(config: OneTrustConfig): { host: string } {
  return { host: config.host };
}

export type { DomainRef };
export type { PublishInput, PublishOutcome, PublishRequestItem };
