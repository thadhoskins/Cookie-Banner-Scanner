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
  error: string | null;
};

function parseInstant(value: string | null | undefined): number | null {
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

/**
 * New cookies from a scan do not appear in the banner until the script is published.
 * Flag sites that are not published, or whose last scan is after the last publish.
 */
export function needsScriptPublish(row: {
  publishStatus: PublishStatus | null;
  publishDate: string | null;
  lastScannedDate: string | null;
  error?: string | null;
}): boolean {
  if (row.error) return true;
  if (!row.publishStatus || row.publishStatus !== "PUBLISHED") return true;
  const publishedAt = parseInstant(row.publishDate);
  if (publishedAt == null) return true;
  const scannedAt = parseInstant(row.lastScannedDate);
  if (scannedAt != null && scannedAt > publishedAt) return true;
  return false;
}

export function publishNeedsReason(row: {
  publishStatus: PublishStatus | null;
  publishDate: string | null;
  lastScannedDate: string | null;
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
  if (publishedAt != null && scannedAt != null && scannedAt > publishedAt) {
    return "Last scan is newer than the last publish — new cookies may not be in the banner yet.";
  }
  return "";
}
