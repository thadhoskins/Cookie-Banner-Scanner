export type PublishScriptType = "production" | "test";

export type PublishDomainRef = {
  domainId: string;
  domainName: string;
};

export type PublishRequestItem = {
  domainId: string;
  domainName: string;
  scriptType: PublishScriptType;
  /** When true, production publish will call test publish first (OneTrust requirement). */
  publishTestFirst: boolean;
};

export type PublishInput = {
  domains: PublishDomainRef[];
  scriptType: PublishScriptType;
  publishTestFirst: boolean;
  dryRun: boolean;
  confirm: boolean;
};

export type PublishOutcome = {
  domainId: string;
  domainName: string;
  success: boolean;
  message: string;
  scriptType: PublishScriptType;
};

/** Same shape as schedule: any 8-4-4-4-12 hex id (not RFC 4122 version/variant-restricted). */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanName(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const name = value.replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 255);
  return name.length > 0 ? name : fallback;
}

export function buildPublishRequests(input: PublishInput): PublishRequestItem[] {
  const publishTestFirst = input.scriptType === "production" ? input.publishTestFirst : false;
  return input.domains.map((domain) => ({
    domainId: domain.domainId,
    domainName: domain.domainName,
    scriptType: input.scriptType,
    publishTestFirst,
  }));
}

export function parsePublishBody(body: unknown): { ok: true; value: PublishInput } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "Request body must be a JSON object." };
  const record = body as Record<string, unknown>;
  if (record.scriptType !== "production" && record.scriptType !== "test") {
    return { ok: false, error: "scriptType must be production or test." };
  }
  if (
    typeof record.dryRun !== "boolean" ||
    typeof record.confirm !== "boolean" ||
    typeof record.publishTestFirst !== "boolean"
  ) {
    return { ok: false, error: "dryRun, confirm, and publishTestFirst must be booleans." };
  }
  if (!Array.isArray(record.domains) || record.domains.length === 0) {
    return { ok: false, error: "Select at least one website." };
  }
  if (record.domains.length > 2000) return { ok: false, error: "Publish at most 2000 websites at a time." };

  const seen = new Set<string>();
  const domains: PublishDomainRef[] = [];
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
      scriptType: record.scriptType,
      publishTestFirst: record.publishTestFirst,
      dryRun: record.dryRun,
      confirm: record.confirm,
    },
  };
}
