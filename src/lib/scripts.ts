export const PUBLISH_STATUSES = ["DRAFT", "PUBLISHED", "PUBLISHING", "FAILED", "WAITING"] as const;
export type PublishStatus = (typeof PUBLISH_STATUSES)[number];

export type ScriptPublishRow = {
  domainId: string;
  domainName: string;
  orgName: string;
  lastScannedDate: string | null;
  publishStatus: PublishStatus | null;
  publishDate: string | null;
  publishVersion: string | null;
  publishBy: string | null;
  latestScanId: string | null;
  /** null when delta was not loaded or could not be determined. */
  addedCookieCount: number | null;
  /** null when delta was not loaded or could not be determined. */
  removedCookieCount: number | null;
  deltaError: string | null;
  error: string | null;
};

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

/**
 * New cookies from a scan do not appear in the banner until the website script is published.
 * Flag unpublished scripts, or published scripts whose post-publish scans added/removed cookies
 * (counts are aggregated across every completed scan after the last publish, not only the newest).
 */
export function needsScriptPublish(row: {
  publishStatus: PublishStatus | null;
  publishDate: string | null;
  lastScannedDate: string | null;
  addedCookieCount: number | null;
  removedCookieCount: number | null;
  deltaError?: string | null;
  error?: string | null;
}): boolean {
  if (row.error) return true;
  if (!row.publishStatus || row.publishStatus !== "PUBLISHED") return true;
  const publishedAt = parseInstant(row.publishDate);
  if (publishedAt == null) return true;

  const scannedAt = parseInstant(row.lastScannedDate);
  if (scannedAt == null || scannedAt <= publishedAt) return false;

  if (row.deltaError) return true;
  if (row.addedCookieCount == null || row.removedCookieCount == null) return true;
  return hasCookieChanges(row);
}

export function publishNeedsReason(row: {
  publishStatus: PublishStatus | null;
  publishDate: string | null;
  lastScannedDate: string | null;
  addedCookieCount: number | null;
  removedCookieCount: number | null;
  deltaError?: string | null;
  error?: string | null;
}): string {
  if (row.error) return row.error;
  if (!row.publishStatus) return "No publish status returned.";
  if (row.publishStatus === "DRAFT") return "Script is still in draft.";
  if (row.publishStatus === "PUBLISHING") return "Publish is in progress.";
  if (row.publishStatus === "FAILED") return "Last publish failed.";
  if (row.publishStatus === "WAITING") return "Publish is waiting.";
  if (row.publishStatus !== "PUBLISHED") return `Status is ${row.publishStatus}.`;
  if (!row.publishDate) return "Published, but no publish date was returned.";

  const publishedAt = parseInstant(row.publishDate);
  const scannedAt = parseInstant(row.lastScannedDate);
  if (publishedAt == null) return "Published, but no publish date was returned.";
  if (scannedAt == null || scannedAt <= publishedAt) return "";

  if (row.deltaError) return row.deltaError;
  if (row.addedCookieCount == null || row.removedCookieCount == null) {
    return "Last scan is newer than publish, but cookie changes could not be loaded.";
  }
  if (hasCookieChanges(row)) {
    const parts: string[] = [];
    if ((row.addedCookieCount ?? 0) > 0) parts.push(`${row.addedCookieCount} added`);
    if ((row.removedCookieCount ?? 0) > 0) parts.push(`${row.removedCookieCount} removed`);
    return `Scans after last publish changed cookies (${parts.join(", ")}). Publish so the banner updates.`;
  }
  return "";
}
