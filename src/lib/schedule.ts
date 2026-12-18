export const SCAN_REGIONS = ["eastus", "northeurope"] as const;
export type ScanRegion = (typeof SCAN_REGIONS)[number];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_LIST_PATTERN =
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(,[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})*$/;

export type DomainRef = {
  domainId: string;
  domainName: string;
};

export type ScheduleInput = {
  domains: DomainRef[];
  geoLocation: ScanRegion;
  stagger: boolean;
  emailRecipient: string;
  dryRun: boolean;
  confirm: boolean;
};

export type SchedulePayloadItem = {
  domainId: string;
  geoLocation: ScanRegion;
  intervalType: "MONTH";
  timeInterval: 1;
  nextScanDate?: string;
  emailRecipient?: string;
};

export function isScanRegion(value: unknown): value is ScanRegion {
  return value === "eastus" || value === "northeurope";
}

export function staggeredScanDate(index: number, now: Date): string {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 9, 0, 0));
  start.setUTCDate(start.getUTCDate() + (index % 28));
  return start.toISOString().slice(0, 19);
}

export function buildSchedulePayload(
  domains: DomainRef[],
  options: { geoLocation: ScanRegion; stagger: boolean; emailRecipient: string; now?: Date },
): SchedulePayloadItem[] {
  const now = options.now ?? new Date();
  return domains.map((domain, index) => {
    const item: SchedulePayloadItem = {
      domainId: domain.domainId,
      geoLocation: options.geoLocation,
      intervalType: "MONTH",
      timeInterval: 1,
    };
    if (options.stagger) item.nextScanDate = staggeredScanDate(index, now);
    if (options.emailRecipient) item.emailRecipient = options.emailRecipient;
    return item;
  });
}

function cleanName(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const name = value.replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 255);
  return name.length > 0 ? name : fallback;
}

export function parseScheduleBody(body: unknown): { ok: true; value: ScheduleInput } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "Request body must be a JSON object." };
  const record = body as Record<string, unknown>;
  if (!isScanRegion(record.geoLocation)) {
    return { ok: false, error: "Scanner region must be eastus or northeurope." };
  }
  if (typeof record.stagger !== "boolean" || typeof record.dryRun !== "boolean" || typeof record.confirm !== "boolean") {
    return { ok: false, error: "stagger, dryRun, and confirm must be booleans." };
  }
  const emailRecipient = typeof record.emailRecipient === "string" ? record.emailRecipient.trim() : "";
  if (emailRecipient.length > 300) return { ok: false, error: "Notification email must be 300 characters or fewer." };
  if (emailRecipient && !EMAIL_LIST_PATTERN.test(emailRecipient)) {
    return { ok: false, error: "Notification email must be one address, or several separated by commas." };
  }
  if (!Array.isArray(record.domains) || record.domains.length === 0) {
    return { ok: false, error: "Select at least one website." };
  }
  if (record.domains.length > 2000) return { ok: false, error: "Schedule at most 2000 websites at a time." };

  const seen = new Set<string>();
  const domains: DomainRef[] = [];
  for (const entry of record.domains) {
    if (!entry || typeof entry !== "object") return { ok: false, error: "Each website needs a domain id." };
    const domain = entry as Record<string, unknown>;
    if (typeof domain.domainId !== "string" || !UUID_PATTERN.test(domain.domainId)) {
      return { ok: false, error: "Each website needs a valid domain id." };
    }
    const domainId = domain.domainId.toLowerCase();
    if (seen.has(domainId)) continue;
    seen.add(domainId);
    domains.push({ domainId, domainName: cleanName(domain.domainName, domainId) });
  }
  if (domains.length === 0) return { ok: false, error: "Select at least one website." };

  return {
    ok: true,
    value: {
      domains,
      geoLocation: record.geoLocation,
      stagger: record.stagger,
      emailRecipient,
      dryRun: record.dryRun,
      confirm: record.confirm,
    },
  };
}
