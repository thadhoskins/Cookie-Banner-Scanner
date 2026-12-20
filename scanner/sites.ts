import fs from "node:fs";
import path from "node:path";
import { parse } from "csv-parse/sync";
import { SETTINGS } from "./config";
import type { Site } from "./types";

/** Header aliases → canonical field. Matching is case/space/underscore-insensitive. */
const HEADER_MAP: Record<string, keyof RawRow> = {
  url: "url", domain: "url", domainname: "url", website: "url", site: "url", host: "url",
  name: "name", sitename: "name",
  businessunit: "businessUnit", organization: "businessUnit", organisation: "businessUnit", org: "businessUnit", bu: "businessUnit", division: "businessUnit",
  owners: "owners", owner: "owners", ownernames: "owners", owneremail: "owners", owneremails: "owners",
  environment: "environment", env: "environment",
  seedpaths: "seedPaths",
  maxpages: "maxPages",
  rejectselector: "rejectSelector",
  acceptselector: "acceptSelector",
  trimbleowned: "trimbleOwned", owned: "trimbleOwned",
  include: "include", scan: "include",
  // Written by `npm run inventory -- --probe`; kept so dead hosts show on the Unreachable page.
  probe: "probe", reason: "reason", finalurl: "finalUrl",
};

interface RawRow {
  url?: string; name?: string; businessUnit?: string; owners?: string; environment?: string;
  seedPaths?: string; maxPages?: string; rejectSelector?: string; acceptSelector?: string; trimbleOwned?: string; include?: string;
  probe?: string; reason?: string; finalUrl?: string;
}

const NON_PROD = /(^|[.-])(dev|develop|stage|staging|stg|uat|preprod|pre-prod|qa|sandbox|e2e|test|int)([.-]|\d|$)|\.netlify\.app$|\.azurewebsites\.net$|\.sandbox\.my\.site\.com$|\.vercel\.app$|\.herokuapp\.com$/i;

export interface NormalizedUrl { url: string; host: string; pathPrefix: string; id: string }

export function normalizeUrl(input: string): NormalizedUrl | null {
  let s = (input || "").trim();
  if (!s) return null;
  s = s.replace(/^\[([^\]]+)\]\([^)]*\)$/, "$1"); // markdown link pasted from chat/docs
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (!u.hostname || !u.hostname.includes(".")) {
    if (u.hostname !== "localhost") return null;
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  const port = u.port && !["80", "443"].includes(u.port) ? `:${u.port}` : "";
  let p = u.pathname.replace(/\/index\.html?$/i, "/");
  if (!p.endsWith("/")) p += "/";
  p = p.replace(/\/{2,}/g, "/");
  // Keep http only when given explicitly (local test fixtures); default to https.
  const scheme = u.protocol === "http:" && /^http:\/\//i.test(input.trim()) ? "http" : "https";
  const url = `${scheme}://${host}${port}${p}`;
  const id = (host + port + (p === "/" ? "" : p)).replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();
  return { url, host: host + port, pathPrefix: p, id };
}

function splitList(v?: string): string[] {
  return (v || "").split(/[;,]/).map((x) => x.trim()).filter(Boolean);
}

export interface ImportReport {
  totalRows: number;
  imported: number;
  skippedEmpty: number;
  /** Rows marked include = no (for example by the inventory command). */
  excluded: number;
  invalid: { row: number; value: string; name?: string; organization?: string }[];
  /** Rows with other details filled in but no URL. */
  emptyRows: { row: number; name?: string; organization?: string; owners?: string }[];
  /** Rows marked include = no, with the inventory check's result when the file has one. */
  excludedRows: { row: number; url: string; organization?: string; probe?: string; reason?: string; finalUrl?: string }[];
  duplicates: { url: string; rows: number[] }[];
  removed: { url: string; reason: string }[];
  held: { url: string; reason: string }[];
  wwwPairs: { apex: string; www: string; conflict?: string }[];
  pathScoped: { url: string }[];
  sharedHosts: { host: string; sites: string[] }[];
  nonProduction: string[];
  archivedOrg: string[];
  noOwner: number;
  mapping: Record<string, string>;
}

export function readRemovedList(): Set<string> {
  const f = path.join(SETTINGS.dataDir, "sites", "removed.txt");
  if (!fs.existsSync(f)) return new Set();
  return new Set(fs.readFileSync(f, "utf8").split(/\r?\n/).map((l) => l.replace(/#.*/, "").trim().toLowerCase()).filter(Boolean)
    .map((l) => normalizeUrl(l)?.url ?? l));
}

/** Site fields an import row can set, and the column each comes from. */
export const SITE_FIELDS = ["name", "businessUnit", "ownerNames", "environment", "trimbleOwned", "seedPaths", "maxPages", "rejectSelector", "acceptSelector"] as const;
export type SiteField = (typeof SITE_FIELDS)[number];
const FIELD_COLUMN: Record<SiteField, keyof RawRow> = {
  name: "name", businessUnit: "businessUnit", ownerNames: "owners", environment: "environment", trimbleOwned: "trimbleOwned",
  seedPaths: "seedPaths", maxPages: "maxPages", rejectSelector: "rejectSelector", acceptSelector: "acceptSelector",
};

export function parseSitesCsv(text: string, removed: Set<string> = new Set()): { sites: Site[]; report: ImportReport; given: Map<string, Set<SiteField>> } {
  const records: string[][] = parse(text, { bom: true, relax_column_count: true, skip_empty_lines: true, trim: true });
  const report: ImportReport = {
    totalRows: 0, imported: 0, skippedEmpty: 0, excluded: 0, invalid: [], emptyRows: [], excludedRows: [], duplicates: [], removed: [], held: [],
    wwwPairs: [], pathScoped: [], sharedHosts: [], nonProduction: [], archivedOrg: [], noOwner: 0, mapping: {},
  };
  const given = new Map<string, Set<SiteField>>();
  if (records.length === 0) return { sites: [], report, given };

  // Header detection: first row is a header if any cell maps to "url".
  const header = records[0].map((h) => HEADER_MAP[h.toLowerCase().replace(/[\s_\-/]/g, "")]);
  let rows = records;
  let cols: (keyof RawRow | undefined)[];
  if (header.includes("url")) {
    cols = header;
    records[0].forEach((h, i) => { if (header[i]) report.mapping[h] = header[i]!; });
    rows = records.slice(1);
  } else {
    cols = ["url", "businessUnit", "owners"]; // headerless: Domain, Organization, Owners
    report.mapping = { "column 1": "url", "column 2": "businessUnit", "column 3": "owners" };
  }

  const byUrl = new Map<string, { site: Site; rows: number[] }>();
  rows.forEach((cells, idx) => {
    const rowNo = idx + (rows === records ? 1 : 2);
    report.totalRows++;
    const raw: RawRow = {};
    cells.forEach((c, i) => { const k = cols[i]; if (k && c && raw[k] === undefined) raw[k] = c; });
    if (!raw.url) {
      report.skippedEmpty++;
      if (raw.name || raw.businessUnit || raw.owners) report.emptyRows.push({ row: rowNo, name: raw.name, organization: raw.businessUnit, owners: raw.owners });
      return;
    }
    if (raw.include !== undefined && /^(no|false|0|n)$/i.test(raw.include)) {
      report.excluded++;
      report.excludedRows.push({ row: rowNo, url: normalizeUrl(raw.url)?.url ?? raw.url, organization: raw.businessUnit, probe: raw.probe, reason: raw.reason, finalUrl: raw.finalUrl });
      return;
    }
    const n = normalizeUrl(raw.url);
    if (!n) { report.invalid.push({ row: rowNo, value: raw.url, name: raw.name, organization: raw.businessUnit }); return; }
    if (removed.has(n.url) || removed.has(n.host)) { report.removed.push({ url: n.url, reason: "on removed list" }); return; }
    const existing = byUrl.get(n.url);
    if (existing) { existing.rows.push(rowNo); return; }
    const bu = raw.businessUnit || "";
    const owners = splitList(raw.owners);
    const envRaw = (raw.environment || "").toLowerCase();
    const environment: Site["environment"] = envRaw.startsWith("non") || envRaw === "nonprod" ? "non-production"
      : envRaw.startsWith("prod") ? "production"
      : NON_PROD.test(n.host) ? "non-production" : "production";
    const owned = raw.trimbleOwned === undefined ? true : !/^(no|false|0|n)$/i.test(raw.trimbleOwned);
    const site: Site = {
      id: n.id, url: n.url, host: n.host, pathPrefix: n.pathPrefix,
      name: raw.name || (n.host + (n.pathPrefix === "/" ? "" : n.pathPrefix.replace(/\/$/, ""))),
      businessUnit: bu, ownerNames: owners, environment,
      archivedOrg: /archived/i.test(bu), trimbleOwned: owned,
      seedPaths: splitList(raw.seedPaths),
      maxPages: raw.maxPages ? Number(raw.maxPages) || undefined : undefined,
      rejectSelector: raw.rejectSelector || undefined,
      acceptSelector: raw.acceptSelector || undefined,
      excludePaths: [],
    };
    byUrl.set(n.url, { site, rows: [rowNo] });
    given.set(site.id, new Set(SITE_FIELDS.filter((f) => raw[FIELD_COLUMN[f]] !== undefined && raw[FIELD_COLUMN[f]] !== "")));
  });

  const sites = [...byUrl.values()].map((v) => v.site);
  for (const v of byUrl.values()) if (v.rows.length > 1) report.duplicates.push({ url: v.site.url, rows: v.rows });

  relateSites(sites, report);

  for (const s of sites) {
    if (s.pathPrefix !== "/") report.pathScoped.push({ url: s.url });
    if (s.environment === "non-production") report.nonProduction.push(s.url);
    if (s.archivedOrg) report.archivedOrg.push(s.url);
    if (!s.trimbleOwned) report.held.push({ url: s.url, reason: "trimble_owned = no" });
    if (s.ownerNames.length === 0) report.noOwner++;
  }
  report.imported = sites.length;
  return { sites, report, given };
}

/** Link www/apex twins and give each site on a shared host the paths that belong to the others. */
export function relateSites(sites: Site[], report?: Pick<ImportReport, "wwwPairs" | "sharedHosts">) {
  const r = report ?? { wwwPairs: [], sharedHosts: [] };
  for (const s of sites) delete s.pairedWith;
  // www / apex pairs: both listed -> keep both, link them.
  const byHostRoot = new Map<string, Site>();
  for (const s of sites) if (s.pathPrefix === "/") byHostRoot.set(s.host, s);
  for (const s of sites) {
    if (s.pathPrefix !== "/" || !s.host.startsWith("www.")) continue;
    const apex = byHostRoot.get(s.host.slice(4));
    if (!apex) continue;
    s.pairedWith = apex.id; apex.pairedWith = s.id;
    const conflict = apex.businessUnit !== s.businessUnit && apex.businessUnit && s.businessUnit
      ? `Different organizations: "${apex.businessUnit}" vs "${s.businessUnit}"` : undefined;
    r.wwwPairs.push({ apex: apex.url, www: s.url, conflict });
  }

  // Path-scoped sites; shorter prefixes on the same host skip longer ones.
  const byHost = new Map<string, Site[]>();
  for (const s of sites) byHost.set(s.host, [...(byHost.get(s.host) || []), s]);
  for (const [host, list] of byHost) {
    if (list.length > 1) r.sharedHosts.push({ host, sites: list.map((s) => s.url) });
    for (const a of list) {
      a.excludePaths = list.filter((b) => b !== a && b.pathPrefix.length > a.pathPrefix.length && b.pathPrefix.startsWith(a.pathPrefix))
        .map((b) => b.pathPrefix);
    }
  }
}

// ---------------------------------------------------------------- registry

const registryFile = () => path.join(SETTINGS.dataDir, "sites", "sites.json");

export function loadSites(): Site[] {
  const f = registryFile();
  if (!fs.existsSync(f)) return [];
  return JSON.parse(fs.readFileSync(f, "utf8"));
}

export function saveSites(sites: Site[]) {
  fs.mkdirSync(path.dirname(registryFile()), { recursive: true });
  fs.writeFileSync(registryFile(), JSON.stringify(sites, null, 2));
}

// ---------------------------------------------------------------- import history

export interface ImportHistoryEntry { at: string; source: "file" | "onetrust"; mode: ImportMode; added: number; updated: number; removed: number; by?: string; note?: string; sites?: string[] }
const historyFile = () => path.join(SETTINGS.dataDir, "sites", "imports.jsonl");

export function recordImport(e: Omit<ImportHistoryEntry, "at">, at = new Date().toISOString()) {
  fs.mkdirSync(path.dirname(historyFile()), { recursive: true });
  fs.appendFileSync(historyFile(), JSON.stringify({ at, ...e, sites: e.sites?.slice(0, 200) }) + "\n");
}

/** Newest first. */
export function readImportHistory(limit = 50): ImportHistoryEntry[] {
  let text = "";
  try { text = fs.readFileSync(historyFile(), "utf8"); } catch { return []; }
  const out: ImportHistoryEntry[] = [];
  for (const line of text.split("\n").reverse()) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* a torn line */ }
    if (out.length >= limit) break;
  }
  return out;
}

export function formatReport(r: ImportReport): string {
  const lines: string[] = [];
  lines.push(`Rows read: ${r.totalRows}   Sites: ${r.imported}   Empty: ${r.skippedEmpty}   Marked include = no: ${r.excluded}   Invalid: ${r.invalid.length}`);
  lines.push(`Column mapping: ${Object.entries(r.mapping).map(([k, v]) => `${k} → ${v}`).join(", ")}`);
  if (r.invalid.length) lines.push(`Invalid rows: ${r.invalid.map((x) => `#${x.row} "${x.value}"`).join(", ")}`);
  if (r.duplicates.length) lines.push(`Exact duplicates merged: ${r.duplicates.map((d) => `${d.url} (rows ${d.rows.join(",")})`).join("; ")}`);
  if (r.removed.length) lines.push(`Removed (on removed list): ${r.removed.map((x) => x.url).join(", ")}`);
  if (r.held.length) lines.push(`Held, not scanned (ownership not confirmed): ${r.held.map((x) => x.url).join(", ")}`);
  lines.push(`www/apex pairs kept as separate, linked sites: ${r.wwwPairs.length}`);
  for (const p of r.wwwPairs) lines.push(`  ${p.apex}  ↔  ${p.www}${p.conflict ? `   ⚠ ${p.conflict}` : ""}`);
  lines.push(`Path-scoped sites: ${r.pathScoped.length}${r.pathScoped.length ? " — " + r.pathScoped.map((x) => x.url).join(", ") : ""}`);
  for (const h of r.sharedHosts) lines.push(`  Shared host ${h.host}: ${h.sites.join(", ")}`);
  lines.push(`Tagged non-production (still scanned if live): ${r.nonProduction.length}`);
  lines.push(`Archived organization (still scanned if live): ${r.archivedOrg.length}`);
  lines.push(`Rows with no owner: ${r.noOwner}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------- import plans

export type ImportMode = "merge" | "replace";
export interface ImportPlan {
  mode: ImportMode;
  sites: Site[];
  added: string[];
  updated: { url: string; fields: SiteField[] }[];
  unchanged: number;
  removed: string[];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * merge:   add new sites; for sites already listed, change only the fields the file fills in
 *          (a blank cell or a missing column keeps the current value). Nothing is removed.
 * replace: the file becomes the list; sites not in it are removed (their scan results are kept).
 */
export function planImport(current: Site[], incoming: Site[], given: Map<string, Set<SiteField>>, mode: ImportMode): ImportPlan {
  const byId = new Map(current.map((s) => [s.id, s]));
  const plan: ImportPlan = { mode, sites: [], added: [], updated: [], unchanged: 0, removed: [] };
  const out = new Map<string, Site>(mode === "merge" ? current.map((s) => [s.id, { ...s }]) : []);
  for (const inc of incoming) {
    const cur = byId.get(inc.id);
    if (!cur) { plan.added.push(inc.url); out.set(inc.id, inc); continue; }
    const fields = mode === "merge" ? [...(given.get(inc.id) ?? [])] : [...SITE_FIELDS];
    // Tags and where the site came from aren't import fields: a replace keeps them.
    const next: Site = mode === "merge" ? { ...cur } : { ...inc, ...(cur.tags ? { tags: cur.tags } : {}), ...(cur.addedFrom ? { addedFrom: cur.addedFrom } : {}) };
    const changed: SiteField[] = [];
    for (const f of fields) {
      if (!same(cur[f], inc[f])) { (next as any)[f] = inc[f]; changed.push(f); }
    }
    next.archivedOrg = /archived/i.test(next.businessUnit);
    if (changed.length) plan.updated.push({ url: inc.url, fields: changed }); else plan.unchanged++;
    out.set(inc.id, next);
  }
  if (mode === "replace") for (const s of current) if (!out.has(s.id)) plan.removed.push(s.url);
  plan.sites = [...out.values()];
  relateSites(plan.sites);
  return plan;
}

const CSV_COLUMNS = ["url", "name", "organization", "owners", "environment", "trimble_owned", "seed_paths", "max_pages", "reject_selector", "accept_selector"];
const cell = (v: unknown) => { const t = String(v ?? ""); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };

/** The site list as a CSV the importer reads back. */
export function sitesToCsv(sites: Site[]): string {
  const rows = sites.map((s) => [s.url, s.name, s.businessUnit, s.ownerNames.join("; "), s.environment, s.trimbleOwned ? "yes" : "no",
    s.seedPaths.join("; "), s.maxPages ?? "", s.rejectSelector ?? "", s.acceptSelector ?? ""].map(cell).join(","));
  return [CSV_COLUMNS.join(","), ...rows].join("\n") + "\n";
}

export const TEMPLATE_CSV = [
  CSV_COLUMNS.join(","),
  "https://www.example.com/,Example,Marketing,Jane Doe; John Roe,production,yes,/pricing; /contact,10,,",
  "https://help.example.com/docs/,Example help,Support,,production,yes,,5,#reject-cookies,",
].join("\n") + "\n";
