export const PUBLISH_STATUSES = ["DRAFT", "PUBLISHED", "PUBLISHING", "FAILED", "WAITING"] as const;
export type PublishStatus = (typeof PUBLISH_STATUSES)[number];

export type ScriptChannelDetails = {
  publishStatus: PublishStatus | null;
  publishDate: string | null;
  publishVersion: string | null;
  publishBy: string | null;
};

export type ScriptPublishRow = {
  domainId: string;
  domainName: string;
  orgName: string;
  lastScannedDate: string | null;
  test: ScriptChannelDetails;
  production: ScriptChannelDetails;
  latestScanId: string | null;
  /** null when delta was not loaded or could not be determined. */
  addedCookieCount: number | null;
  /** null when delta was not loaded or could not be determined. */
  removedCookieCount: number | null;
  deltaError: string | null;
  error: string | null;
  /** Added when read: when the app last changed a cookie category on this website. */
  categoryChangedAt?: string | null;
};

export function emptyChannelDetails(): ScriptChannelDetails {
  return { publishStatus: null, publishDate: null, publishVersion: null, publishBy: null };
}

export function parseInstant(value: string | null | undefined): number | null {
  if (!value) return null;
  const normalized = value.endsWith("Z") || /[+-]\d{2}:\d{2}$/.test(value) ? value : `${value}Z`;
  const time = Date.parse(normalized);
  return Number.isNaN(time) ? null : time;
}

export function parsePublishStatus(value: unknown): PublishStatus | null {
  if (typeof value !== "string") return null;
  const status = value.trim().toUpperCase();
  return (PUBLISH_STATUSES as readonly string[]).includes(status) ? (status as PublishStatus) : null;
}

export function hasCookieChanges(row: {
  addedCookieCount: number | null;
  removedCookieCount: number | null;
}): boolean {
  return (row.addedCookieCount ?? 0) + (row.removedCookieCount ?? 0) > 0;
}

function channelWord(status: PublishStatus | null, channel: "test" | "production"): string {
  switch (status) {
    case "PUBLISHING":
      return `${channel} publishing`;
    case "PUBLISHED":
      return `${channel} published`;
    case "FAILED":
      return `${channel} failed`;
    case "WAITING":
      return `${channel} waiting`;
    case "DRAFT":
      return `${channel} draft`;
    default:
      return `${channel} unknown`;
  }
}

function laterDate(a: string | null, b: string | null): string | null {
  const aTime = parseInstant(a);
  const bTime = parseInstant(b);
  if (aTime == null) return b;
  if (bTime == null) return a;
  return aTime >= bTime ? a : b;
}

/**
 * Human-readable combined test + production publish state for the dashboard.
 * Examples: "both published", "test publishing", "test published, production publishing".
 */
export function combinedPublishStatus(row: Pick<ScriptPublishRow, "test" | "production">): {
  label: string;
  statusAt: string | null;
} {
  const test = row.test.publishStatus;
  const production = row.production.publishStatus;
  const statusAt = laterDate(row.test.publishDate, row.production.publishDate);

  if (test === "PUBLISHED" && production === "PUBLISHED") {
    return { label: "both published", statusAt };
  }
  if (test === "PUBLISHING" && production !== "PUBLISHING") {
    return { label: "test publishing", statusAt: row.test.publishDate ?? statusAt };
  }
  if (production === "PUBLISHING" && test === "PUBLISHED") {
    return { label: "test published, production publishing", statusAt };
  }
  if (production === "PUBLISHING" && test === "PUBLISHING") {
    return { label: "test publishing, production publishing", statusAt };
  }
  if (production === "PUBLISHING") {
    return { label: "production publishing", statusAt: row.production.publishDate ?? statusAt };
  }
  if (test === "PUBLISHED" && production !== "PUBLISHED") {
    return { label: `test published, ${channelWord(production, "production")}`, statusAt };
  }

  return {
    label: `${channelWord(test, "test")}, ${channelWord(production, "production")}`,
    statusAt,
  };
}

/**
 * True when production still needs attention for the live banner, or either channel is mid-publish / failed.
 * Cookie deltas are compared to the production publish date.
 */
export function needsScriptPublish(row: {
  test?: ScriptChannelDetails;
  production?: ScriptChannelDetails;
  /** @deprecated single-channel shape still accepted for unit tests */
  publishStatus?: PublishStatus | null;
  publishDate?: string | null;
  lastScannedDate: string | null;
  addedCookieCount: number | null;
  removedCookieCount: number | null;
  deltaError?: string | null;
  error?: string | null;
  /** When the app last changed a cookie category on this website (the categorizer's write-back). */
  categoryChangedAt?: string | null;
}): boolean {
  if (row.error) return true;

  const production = row.production ?? {
    publishStatus: row.publishStatus ?? null,
    publishDate: row.publishDate ?? null,
    publishVersion: null,
    publishBy: null,
  };
  const test = row.test;

  if (test?.publishStatus === "PUBLISHING" || production.publishStatus === "PUBLISHING") return true;
  if (test?.publishStatus === "FAILED" || production.publishStatus === "FAILED") return true;
  if (test?.publishStatus === "WAITING" || production.publishStatus === "WAITING") return true;
  if (!production.publishStatus || production.publishStatus !== "PUBLISHED") return true;

  const publishedAt = parseInstant(production.publishDate);
  if (publishedAt == null) return true;
  const changedAt = parseInstant(row.categoryChangedAt ?? null);
  if (changedAt != null && changedAt > publishedAt) return true;

  const scannedAt = parseInstant(row.lastScannedDate);
  if (scannedAt == null || scannedAt <= publishedAt) return false;

  if (row.deltaError) return true;
  if (row.addedCookieCount == null || row.removedCookieCount == null) return true;
  return hasCookieChanges(row);
}

export function publishNeedsReason(row: {
  test?: ScriptChannelDetails;
  production?: ScriptChannelDetails;
  publishStatus?: PublishStatus | null;
  publishDate?: string | null;
  lastScannedDate: string | null;
  addedCookieCount: number | null;
  removedCookieCount: number | null;
  deltaError?: string | null;
  error?: string | null;
  categoryChangedAt?: string | null;
}): string {
  if (row.error) return row.error;

  const production = row.production ?? {
    publishStatus: row.publishStatus ?? null,
    publishDate: row.publishDate ?? null,
    publishVersion: null,
    publishBy: null,
  };
  const test = row.test;
  const combined = combinedPublishStatus({
    test: test ?? emptyChannelDetails(),
    production,
  });

  if (test?.publishStatus === "PUBLISHING" || production.publishStatus === "PUBLISHING") {
    return `Publish in progress (${combined.label}).`;
  }
  if (production.publishStatus === "FAILED") return "Production publish failed.";
  if (test?.publishStatus === "FAILED") return "Test publish failed.";
  if (production.publishStatus === "WAITING") return "Production publish is waiting.";
  if (test?.publishStatus === "WAITING") return "Test publish is waiting.";
  if (production.publishStatus === "DRAFT") return "Production script is still in draft.";
  if (!production.publishStatus) return "No production publish status returned.";
  if (production.publishStatus !== "PUBLISHED") return `Production status is ${production.publishStatus}.`;
  if (!production.publishDate) return "Production published, but no publish date was returned.";

  const publishedAt = parseInstant(production.publishDate);
  const scannedAt = parseInstant(row.lastScannedDate);
  if (publishedAt == null) return "Production published, but no publish date was returned.";
  const changedAt = parseInstant(row.categoryChangedAt ?? null);
  if (changedAt != null && changedAt > publishedAt) return "Cookie categories were changed from this app after the last production publish. Publish so the banner uses them.";
  if (scannedAt == null || scannedAt <= publishedAt) {
    if (test && test.publishStatus !== "PUBLISHED") {
      return `Production is published; test is ${test.publishStatus?.toLowerCase() ?? "unknown"}.`;
    }
    return "";
  }

  if (row.deltaError) return row.deltaError;
  if (row.addedCookieCount == null || row.removedCookieCount == null) {
    return "Last scan is newer than production publish, but cookie changes could not be loaded.";
  }
  if (hasCookieChanges(row)) {
    const parts: string[] = [];
    if ((row.addedCookieCount ?? 0) > 0) parts.push(`${row.addedCookieCount} added`);
    if ((row.removedCookieCount ?? 0) > 0) parts.push(`${row.removedCookieCount} removed`);
    return `Scans after last production publish changed cookies (${parts.join(", ")}). Publish so the banner updates.`;
  }
  return "";
}
