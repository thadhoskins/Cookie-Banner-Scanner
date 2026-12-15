// Unreachable-sites report: sites from the list that look dead, offline, blocked or otherwise
// can't be scanned, plus rows of the imported list that have no usable URL. Each entry carries
// one or more tags, so a site with several problems (for example DNS fails from the EU but the
// start page returns 404 from the US) shows all of them.
import fs from "node:fs";
import path from "node:path";
import { SETTINGS } from "./config";
import type { ImportMode, ImportReport } from "./sites";
import type { Site, SiteScan } from "./types";

export type ReachGroup = "list" | "dead" | "offline" | "blocked" | "other";
export type ReachTag =
  | "empty-url" | "invalid-url"
  | "dns" | "not-found" | "parked" | "no-site"
  | "connection" | "timeout" | "tls" | "server-error"
  | "bot-blocked" | "sign-in"
  | "redirects-away" | "scan-error" | "some-locations" | "inventory-check";

export const REACH_GROUPS: Record<ReachGroup, { label: string; help: string }> = {
  list: { label: "List problem", help: "The row in the imported list has no usable URL." },
  dead: { label: "Dead", help: "The site no longer exists: the name doesn't resolve, the start page is gone, or the domain is parked." },
  offline: { label: "Offline", help: "The site exists but didn't answer properly: refused, timed out, certificate or server error." },
  blocked: { label: "Blocked", help: "The site answered but kept the scanner out (bot protection or sign-in)." },
  other: { label: "Other", help: "Redirects elsewhere, scanner errors, and notes about where or how the problem was seen." },
};

export const REACH_TAGS: Record<ReachTag, { label: string; group: ReachGroup; help: string }> = {
  "empty-url": { label: "Empty URL", group: "list", help: "A row in the imported list has details but no URL." },
  "invalid-url": { label: "Invalid URL", group: "list", help: "The URL in the imported list couldn't be read as a web address." },
  dns: { label: "Name doesn't resolve", group: "dead", help: "DNS has no address for the host." },
  "not-found": { label: "Start page 404/410", group: "dead", help: "The start page says it doesn't exist." },
  parked: { label: "Parked domain", group: "dead", help: "The domain shows a parking or for-sale page." },
  "no-site": { label: "No site on host", group: "dead", help: "The hosting platform (for example GitHub Pages, Netlify, Azure, S3) says there is no site here." },
  connection: { label: "Connection failed", group: "offline", help: "The connection was refused, reset or couldn't be made." },
  timeout: { label: "Timed out", group: "offline", help: "The site didn't answer in time." },
  tls: { label: "Certificate / TLS", group: "offline", help: "The HTTPS certificate or TLS handshake failed." },
  "server-error": { label: "Server error (5xx)", group: "offline", help: "The server answered with an error." },
  "bot-blocked": { label: "Bot protection", group: "blocked", help: "A bot check, CAPTCHA, 403 or 429 kept the scanner out." },
  "sign-in": { label: "Sign-in required", group: "blocked", help: "The site asks for a sign-in (401)." },
  "redirects-away": { label: "Redirects to another site", group: "other", help: "The start page sends visitors to a different host, so this site itself can't be scanned." },
  "scan-error": { label: "Scanner error", group: "other", help: "The scanner failed on this site; scanning again may work." },
  "some-locations": { label: "Some locations only", group: "other", help: "Unreachable from some scan locations but reachable from others (possible geo-blocking)." },
  "inventory-check": { label: "Inventory check", group: "other", help: "Found by the domain-inventory liveness check (`npm run inventory -- --probe`), not by a scan." },
};

/** Tags for a free-text reason (scanner verdicts, navigation errors, inventory probe details). */
export function tagsForReason(text: string | undefined, status?: number): ReachTag[] {
  const t = text ?? "";
  const out = new Set<ReachTag>();
  if (/NAME_NOT_RESOLVED|does not resolve|ENOTFOUND|EAI_AGAIN/i.test(t)) out.add("dns");
  if (/CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_CLOSED|ADDRESS_UNREACHABLE|TUNNEL_CONNECTION_FAILED|connection (refused|reset)|ECONNREFUSED|ECONNRESET|navigation failed/i.test(t)) out.add("connection");
  if (/TIMED_OUT|time(d)? ?out/i.test(t)) out.add("timeout");
  if (/ERR_CERT|ERR_SSL|certificate|\bTLS\b|\bSSL\b/i.test(t)) out.add("tls");
  if (/\b(404|410)\b/.test(t) || status === 404 || status === 410) out.add("not-found");
  if (/parked/i.test(t)) out.add("parked");
  if (/hosting platform/i.test(t)) out.add("no-site");
  if (/server error|HTTP 5\d\d|\b5\d\d\b/i.test(t) || (status !== undefined && status >= 500)) out.add("server-error");
  if (/too many redirects/i.test(t)) out.add("redirects-away");
  return [...out];
}

export interface LocationResult {
  jurisdiction: string;
  reachable: boolean;
  tags: ReachTag[];
  reason?: string;
  status?: number;
  finalUrl?: string;
  finishedAt: string;
  runId: string;
}

/** Whether one scan reached the site, and if not, why. */
export function classifyScan(scan: SiteScan): LocationResult {
  const base = { jurisdiction: scan.jurisdiction, finishedAt: scan.finishedAt, runId: scan.runId, status: scan.live.status, finalUrl: scan.live.finalUrl };
  const tags = new Set<ReachTag>();
  const reasons: string[] = [];
  if (!scan.live.live) {
    for (const t of tagsForReason(scan.live.reason, scan.live.status)) tags.add(t);
    reasons.push(scan.live.reason || "not live");
  }
  const blocked = scan.scenarios.find((s) => s.scenario === "S0")?.blocked ?? scan.scenarios.find((s) => s.blocked)?.blocked;
  if (blocked) {
    reasons.push(blocked.detail);
    if (["challenge", "captcha", "http-403", "http-429"].includes(blocked.kind)) tags.add("bot-blocked");
    else if (blocked.kind === "denied") tags.add("sign-in");
    else if (blocked.kind === "timeout") tags.add("timeout");
    else { const t = tagsForReason(blocked.detail); t.forEach((x) => tags.add(x)); if (!t.length) tags.add("scan-error"); }
  }
  if (scan.error) {
    reasons.push(scan.error);
    const t = tagsForReason(scan.error);
    t.forEach((x) => tags.add(x));
    if (!t.length) tags.add("scan-error");
  }
  const redirect = scan.findings.find((f) => f.checkId === "REDIRECTS_OFF_SITE");
  if (redirect) {
    tags.add("redirects-away");
    reasons.push(redirect.message);
    if (typeof redirect.evidence?.finalUrl === "string") base.finalUrl = redirect.evidence.finalUrl;
  }
  if (!scan.live.live && tags.size === 0) tags.add("scan-error");
  return { ...base, reachable: tags.size === 0, tags: [...tags], reason: reasons.join("; ") || undefined };
}

// ---------------------------------------------------------------- list problems (from imports)

export interface ListProblem {
  kind: "empty-url" | "invalid-url" | "inventory-dead";
  row: number;
  value?: string; // the URL cell as given
  url?: string;
  name?: string;
  organization?: string;
  owners?: string;
  probe?: string;
  reason?: string;
  importedAt: string;
}

const problemsFile = () => path.join(SETTINGS.dataDir, "sites", "list-problems.json");

export function loadListProblems(): ListProblem[] {
  const f = problemsFile();
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : [];
}

const problemKey = (p: ListProblem) => [p.kind, p.url ?? p.value ?? "", p.name ?? "", p.organization ?? ""].join("|").toLowerCase();

/** Problems an import report shows: rows with no URL, unreadable URLs, and hosts the inventory check found dead. */
export function problemsFromReport(report: ImportReport, importedAt = new Date().toISOString()): ListProblem[] {
  const out: ListProblem[] = [];
  for (const r of report.emptyRows) out.push({ kind: "empty-url", row: r.row, name: r.name, organization: r.organization, owners: r.owners, importedAt });
  for (const r of report.invalid) out.push({ kind: "invalid-url", row: r.row, value: r.value, name: r.name, organization: r.organization, importedAt });
  for (const r of report.excludedRows) {
    if (r.probe === "not-live" || r.probe === "error") out.push({ kind: "inventory-dead", row: r.row, url: r.url, organization: r.organization, probe: r.probe, reason: r.reason, importedAt });
  }
  return out;
}

/** Keep the problems of a saved import. Replace starts over; add-and-update keeps earlier ones too. */
export function saveListProblems(report: ImportReport, mode: ImportMode) {
  const fresh = problemsFromReport(report);
  const keep = mode === "replace" ? [] : loadListProblems();
  const byKey = new Map(keep.map((p) => [problemKey(p), p]));
  for (const p of fresh) byKey.set(problemKey(p), p);
  fs.mkdirSync(path.dirname(problemsFile()), { recursive: true });
  fs.writeFileSync(problemsFile(), JSON.stringify([...byKey.values()], null, 2));
}

// ---------------------------------------------------------------- the report

export interface UnreachableRow {
  key: string;
  source: "scan" | "list" | "inventory";
  siteId?: string;
  url: string; // "" for rows with no URL
  host: string;
  name: string;
  organization: string;
  owners: string[];
  tags: ReachTag[];
  groups: ReachGroup[];
  reason: string;
  locations: LocationResult[];
  lastChecked?: string;
  row?: number;
}

export interface UnreachableReport {
  rows: UnreachableRow[];
  notScanned: number;
  listSize: number;
}

const groupsOf = (tags: ReachTag[]) => [...new Set(tags.map((t) => REACH_TAGS[t].group))];
const TAG_ORDER = Object.keys(REACH_TAGS) as ReachTag[];
const ordered = (tags: Iterable<ReachTag>) => [...new Set(tags)].sort((a, b) => TAG_ORDER.indexOf(a) - TAG_ORDER.indexOf(b));

export function buildUnreachable(sites: Site[], latest: SiteScan[], problems: ListProblem[]): UnreachableReport {
  const bySite = new Map<string, SiteScan[]>();
  for (const s of latest) bySite.set(s.siteId, [...(bySite.get(s.siteId) ?? []), s]);
  const rows: UnreachableRow[] = [];
  let notScanned = 0;
  for (const site of sites) {
    const scans = bySite.get(site.id) ?? [];
    if (!scans.length) { notScanned++; continue; }
    const locations = scans.map(classifyScan).sort((a, b) => a.jurisdiction.localeCompare(b.jurisdiction));
    const bad = locations.filter((l) => !l.reachable);
    if (!bad.length) continue;
    const tags = new Set(bad.flatMap((l) => l.tags));
    if (bad.length < locations.length) tags.add("some-locations");
    const t = ordered(tags);
    rows.push({
      key: `site:${site.id}`, source: "scan", siteId: site.id, url: site.url, host: site.host, name: site.name,
      organization: site.businessUnit, owners: site.ownerNames, tags: t, groups: groupsOf(t),
      reason: [...new Set(bad.map((l) => l.reason).filter(Boolean))].join(" · "),
      locations, lastChecked: locations.map((l) => l.finishedAt).sort().pop(),
    });
  }
  const listed = new Set(sites.map((s) => s.url));
  for (const p of problems) {
    if (p.url && listed.has(p.url)) continue; // now in the list: its scans tell the story
    const tags: ReachTag[] = p.kind === "empty-url" ? ["empty-url"] : p.kind === "invalid-url" ? ["invalid-url"]
      : ordered([...tagsForReason(p.reason), "inventory-check"]);
    const url = p.url ?? "";
    let host = "";
    try { host = url ? new URL(url).host : ""; } catch { /* keep empty */ }
    rows.push({
      key: `list:${p.kind}:${p.row}:${url || p.value || ""}:${p.name ?? ""}`, source: p.kind === "inventory-dead" ? "inventory" : "list",
      url, host, name: p.name || host || (p.value ? `“${p.value}”` : `Row ${p.row} (no URL)`), organization: p.organization ?? "",
      owners: (p.owners ?? "").split(/[;,]/).map((x) => x.trim()).filter(Boolean), tags, groups: groupsOf(tags),
      reason: p.kind === "empty-url" ? `Row ${p.row} of the imported list has no URL.`
        : p.kind === "invalid-url" ? `Row ${p.row}: “${p.value}” isn't a usable web address.`
        : `Inventory check: ${p.reason || p.probe}`,
      locations: [], lastChecked: p.importedAt, row: p.row,
    });
  }
  return { rows, notScanned, listSize: sites.length };
}
