// Turns a domain inventory into a site list.
//
// Two inputs, each exported from the inventory spreadsheet as CSV (one tab per file):
//   - registrar list: one row per registered domain (Domain Name, Status, Business Unit, Forwarding, ...)
//   - DNS records:    one row per record (ZoneName, Type, RecordName, Values, AliasTarget, ...)
// Only the columns named below are read. Registrant, admin and tech contact columns are
// never read or copied.
//
// The result is a CSV the normal importer reads, with an `include` column and a reason for
// every row, so people can review it and change their minds before importing.
import { parse } from "csv-parse/sync";
import { getDomain } from "tldts";
import { probeHost, type FetchLike, type ProbeResult } from "./probe";

export type CandidateSource = "registrar" | "dns" | "redirect-target" | "not-owned";

export interface Candidate {
  host: string;
  organization: string;
  source: CandidateSource;
  include: boolean;
  reason: string;
  trimbleOwned: boolean;
  forwarding?: boolean;
  probe?: ProbeResult;
}

export interface SkippedRecord { name: string; type: string; reason: string }

const norm = (h: string) => h.toLowerCase().replace(/[\s_\-/()]/g, "");

function readTable(text: string): { header: string[]; rows: string[][] } {
  const records: string[][] = parse(text, { bom: true, relax_column_count: true, skip_empty_lines: true, trim: true });
  // Some exports have a blank or title row first: take the first row that looks like a header.
  const idx = records.findIndex((r) => r.some((c) => ["domainname", "recordname", "zonename"].includes(norm(c))));
  if (idx < 0) return { header: [], rows: [] };
  return { header: records[idx].map(norm), rows: records.slice(idx + 1) };
}

function col(header: string[], ...names: string[]) {
  for (const n of names) { const i = header.indexOf(n); if (i >= 0) return i; }
  return -1;
}

export function detectInventoryKind(text: string): "registrar" | "dns" | null {
  const { header } = readTable(text);
  if (header.includes("recordname") && header.includes("type")) return "dns";
  if (header.includes("domainname")) return "registrar";
  return null;
}

const cleanHost = (s: string) => s.trim().toLowerCase().replace(/\.$/, "");

/** Registrar tab: every active domain is a candidate. Owned unless `notOwned` (for a list of domains held elsewhere). */
export function fromRegistrar(text: string, opts: { notOwned?: boolean } = {}): { candidates: Candidate[]; skipped: SkippedRecord[] } {
  const { header, rows } = readTable(text);
  const iName = col(header, "domainname", "domain");
  const iStatus = col(header, "status");
  const iBu = col(header, "businessunit", "organization");
  const iFwd = col(header, "forwarding");
  const candidates: Candidate[] = [];
  const skipped: SkippedRecord[] = [];
  if (iName < 0) return { candidates, skipped };
  for (const r of rows) {
    const host = cleanHost(r[iName] || "");
    if (!host || !host.includes(".")) continue;
    const status = iStatus >= 0 ? (r[iStatus] || "").trim() : "Active";
    if (status && !/^active$/i.test(status)) { skipped.push({ name: host, type: "domain", reason: `status ${status}` }); continue; }
    const forwarding = iFwd >= 0 && /^yes$/i.test(r[iFwd] || "");
    candidates.push({
      host, organization: iBu >= 0 ? (r[iBu] || "").trim() : "",
      source: opts.notOwned ? "not-owned" : "registrar",
      include: !opts.notOwned,
      reason: opts.notOwned ? "held: not registered to the company account; confirm ownership first"
        : forwarding ? "registered domain (registrar forwarding on)" : "registered domain",
      trimbleOwned: !opts.notOwned, forwarding,
    });
  }
  return { candidates, skipped };
}

// First labels that name a service rather than a website.
const SERVICE_LABEL = /^(mail\d*|smtp\d*|imap\d*|pop3?|mx\d*|webmail|autodiscover|lyncdiscover|sip|sipdir|sipfed|meet|dialin|enterpriseenrollment|enterpriseregistration|msoid|ftp\d*|sftp\d*|ftps|vpn\d*|ns\d*|dns\d*|ntp\d*|ldap\d*|ldaps|radius|relay|smtp-relay|bounce\d*|em\d+|s\d+|k\d|url\d+|scim|.*-scim|dkim|spf|mta-sts)$/i;
// Targets that serve email sending, link tracking or certificate validation.
const SERVICE_TARGET = /(sendgrid\.net|mailgun\.org|mandrillapp\.com|sparkpostmail\.com|amazonses\.com|acm-validations\.aws|domainkey|dkim|mktomail\.com|mcsv\.net|rsgsv\.net|hubspotemail\.net|outlook\.com|protection\.outlook|lync\.com|onmicrosoft\.com|msft\.net|googlemail\.com|pphosted\.com)\.?$/i;
const PRIVATE_IP = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|fc|fd|::1)/i;

/** DNS tab: website-shaped A/AAAA/CNAME/alias records become candidates; everything else is listed with a reason. */
export function fromDns(text: string, orgByDomain: Map<string, string> = new Map()): { candidates: Candidate[]; skipped: SkippedRecord[] } {
  const { header, rows } = readTable(text);
  const iName = col(header, "recordname", "name");
  const iType = col(header, "type");
  const iVal = col(header, "values", "value");
  const iAlias = col(header, "aliastarget");
  const candidates = new Map<string, Candidate>();
  const skipped: SkippedRecord[] = [];
  if (iName < 0 || iType < 0) return { candidates: [], skipped };
  for (const r of rows) {
    const rawName = (r[iName] || "").trim();
    const type = (r[iType] || "").trim().toUpperCase();
    const values = iVal >= 0 ? (r[iVal] || "") : "";
    const alias = iAlias >= 0 ? (r[iAlias] || "").trim() : "";
    const host = cleanHost(rawName);
    const skip = (reason: string) => skipped.push({ name: host || rawName, type, reason });
    if (!host) continue;
    if (!["A", "AAAA", "CNAME"].includes(type) && !alias) { skip(`${type} record (not a web address)`); continue; }
    if (/\\\d{3}|\s/.test(rawName)) { skip("malformed record name"); continue; }
    if (candidates.has(host)) continue; // several records for one name
    const labels = host.split(".");
    const first = labels[0];
    if (first === "*") { skip("wildcard record"); continue; }
    if (labels.some((l) => l.startsWith("_"))) { skip("service or verification record"); continue; }
    if (/^\d+$/.test(first)) { skip("email-sending record"); continue; }
    if (SERVICE_LABEL.test(first)) { skip("service name (mail, file transfer, VPN, ...)"); continue; }
    const targets = (alias || values).split(/[;\s]+/).map((v) => v.trim()).filter(Boolean);
    if (targets.length && targets.every((t) => SERVICE_TARGET.test(t))) { skip(`points to an email or validation service (${targets[0]})`); continue; }
    if (type !== "CNAME" && !alias && targets.length && targets.every((t) => PRIVATE_IP.test(t))) { skip("internal address only"); continue; }
    const dom = getDomain(host) || host;
    candidates.set(host, {
      host, organization: orgByDomain.get(dom) || "", source: "dns", include: true,
      reason: `DNS ${alias ? "alias" : type} record`, trimbleOwned: true,
    });
  }
  return { candidates: [...candidates.values()], skipped };
}

/** Merge candidate lists; the first occurrence of a host wins, but organization is filled from any source. */
export function mergeCandidates(...lists: Candidate[][]): Candidate[] {
  const out = new Map<string, Candidate>();
  for (const list of lists) for (const c of list) {
    const e = out.get(c.host);
    if (!e) { out.set(c.host, { ...c }); continue; }
    if (!e.organization && c.organization) e.organization = c.organization;
    if (c.source === "not-owned") { e.include = false; e.trimbleOwned = false; e.reason = c.reason; e.source = c.source; }
  }
  return [...out.values()].sort((a, b) => a.host.localeCompare(b.host));
}

// ---------------------------------------------------------------- liveness probe

export { probeHost, type ProbeResult };

/** Probe every included candidate, then decide what to scan from what came back. */
export async function probeCandidates(cands: Candidate[], opts: { concurrency?: number; fetch?: FetchLike; scheme?: string; onProgress?: (done: number, total: number) => void } = {}) {
  const todo = cands.filter((c) => c.include);
  let next = 0, done = 0;
  const worker = async () => {
    while (next < todo.length) {
      const c = todo[next++];
      c.probe = await probeHost(c.host, { fetch: opts.fetch, scheme: opts.scheme });
      opts.onProgress?.(++done, todo.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? 16, todo.length || 1) }, worker));
  return applyProbeResults(cands);
}

/**
 * Decide inclusion from probe results:
 * - live: scan it.
 * - redirect to another host: don't scan the redirect; add the target if it belongs to a known domain and isn't listed.
 * - not live, not a web page, server error: don't scan; the reason says why.
 * Hosts in INVENTORY_ALWAYS_INCLUDE are kept whatever the probe says.
 */
export function applyProbeResults(cands: Candidate[]): Candidate[] {
  const always = new Set((process.env.INVENTORY_ALWAYS_INCLUDE ?? "trimble.com,www.trimble.com").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  const byHost = new Map(cands.map((c) => [c.host, c]));
  const knownDomains = new Set(cands.filter((c) => c.trimbleOwned).map((c) => getDomain(c.host) || c.host));
  const added: Candidate[] = [];
  for (const c of cands) {
    const p = c.probe;
    if (!p || !c.include) continue;
    if (p.state === "live") { c.reason = `${c.reason}; ${p.detail}`; continue; }
    if (p.state === "redirect" && p.finalUrl && /, which returns \d+$/.test(p.detail)) {
      // Redirects to a page that fails: not scanned, and the target isn't added as a site.
      c.include = false;
      c.reason = p.detail;
    } else if (p.state === "redirect" && p.finalUrl) {
      const target = new URL(p.finalUrl).host.toLowerCase();
      const targetDomain = getDomain(target) || target;
      const owned = knownDomains.has(targetDomain);
      c.include = false;
      c.reason = owned ? `${p.detail} (scanned there)` : `${p.detail}, which is not in the inventory`;
      if (owned && !byHost.has(target)) {
        const t: Candidate = { host: target, organization: c.organization, source: "redirect-target", include: true,
          reason: `redirect target of ${c.host}`, trimbleOwned: true, probe: { state: "live", finalUrl: p.finalUrl, status: p.status, detail: `answers ${p.status}` } };
        byHost.set(target, t); added.push(t);
      }
    } else {
      c.include = false;
      c.reason = p.detail;
    }
    if (always.has(c.host)) { c.include = true; c.reason += "; kept: always included"; }
  }
  return [...cands, ...added].sort((a, b) => a.host.localeCompare(b.host));
}

// ---------------------------------------------------------------- output

const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** CSV the importer reads: url, organization, trimble_owned, include, plus review columns it ignores. */
export function toSiteListCsv(cands: Candidate[]): string {
  const head = ["url", "organization", "trimble_owned", "include", "source", "probe", "final_url", "reason"];
  const lines = [head.join(",")];
  for (const c of cands) {
    lines.push([`https://${c.host}/`, c.organization, c.trimbleOwned ? "yes" : "no", c.include ? "yes" : "no", c.source,
      c.probe?.state ?? "not probed", c.probe?.finalUrl ?? "", c.reason].map((v) => csvCell(v)).join(","));
  }
  return lines.join("\n") + "\n";
}

export function toSkippedCsv(skipped: SkippedRecord[]): string {
  return ["name,type,reason", ...skipped.map((s) => [s.name, s.type, s.reason].map(csvCell).join(","))].join("\n") + "\n";
}

export function summarize(cands: Candidate[], skipped: SkippedRecord[]): string {
  const count = (f: (c: Candidate) => boolean) => cands.filter(f).length;
  const reasons = new Map<string, number>();
  for (const s of skipped) reasons.set(s.reason.replace(/\(.*\)/, "").trim(), (reasons.get(s.reason.replace(/\(.*\)/, "").trim()) || 0) + 1);
  const probeStates = new Map<string, number>();
  for (const c of cands) if (c.probe) probeStates.set(c.probe.state, (probeStates.get(c.probe.state) || 0) + 1);
  const lines = [
    `Candidates: ${cands.length} (registrar ${count((c) => c.source === "registrar")}, DNS ${count((c) => c.source === "dns")}, redirect targets ${count((c) => c.source === "redirect-target")}, held ${count((c) => c.source === "not-owned")})`,
    `To scan (include = yes): ${count((c) => c.include)}`,
    `Records skipped: ${skipped.length}`,
    ...[...reasons].sort((a, b) => b[1] - a[1]).map(([r, n]) => `  ${String(n).padStart(5)}  ${r}`),
  ];
  if (probeStates.size) lines.push("Probe results:", ...[...probeStates].map(([s, n]) => `  ${String(n).padStart(5)}  ${s}`));
  else lines.push("Not probed: run with --probe on a machine that can reach the sites to drop redirects and dead hosts.");
  return lines.join("\n");
}
