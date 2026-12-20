// One decision per cookie, not per website (docs/COOKIE-CATEGORIZER.md §5, §7, §8).
//
// Unknown cookies are grouped by name plus the vendor's domain (or "first" for a site's own
// cookie) across every OneTrust website. A decision is kept for the group in
// DATA_DIR/onetrust/cookie-decisions.json: the category, who decided, when, the evidence at the
// time, and optional per-website overrides. The Monitor reads the same file (scanner/kb.ts), so
// both modules give the same answer.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDomain } from "tldts";
import { SETTINGS } from "../scanner/config";
import { classifyRequest } from "../scanner/kb";
import { loadLatest } from "../scanner/store";
import type { SiteScan } from "../scanner/types";
import { COOKIE_CATEGORIES, type CookieCategoryId } from "./categories";
import { categorize, isFirstParty, type Categorization, type CookieEvidence, type Observed } from "./categorize";
import type { UnknownCookieRow } from "./cookies";

export type DecisionStatus = "decided" | "ask-owner";

export interface Decision {
  key: string;
  name: string;
  /** The vendor's registrable domain, or "first" for a site's own cookie. */
  domain: string;
  vendor?: string;
  status: DecisionStatus;
  /** Set when status is "decided". */
  categoryId?: CookieCategoryId;
  /** A website where the cookie truly differs: domainId → category. */
  overrides?: Record<string, CookieCategoryId>;
  by: string;
  at: string;
  note?: string;
  /** What the categorizer suggested when the decision was made. */
  evidence?: { categoryId: string | null; confidence: string | null; reason: string };
  /** Written to OneTrust, per website. */
  written?: Record<string, { at: string; ok: boolean; message: string }>;
  /** Copied into kb/overrides.json (vendor cookies only). */
  promotedAt?: string;
}

const file = () => path.join(SETTINGS.dataDir, "onetrust", "cookie-decisions.json");

export function loadDecisions(): Record<string, Decision> {
  try {
    const all = (JSON.parse(fs.readFileSync(file(), "utf8")).decisions ?? []) as Decision[];
    return Object.fromEntries(all.map((d) => [d.key, d]));
  } catch { return {}; }
}

function saveDecisions(all: Record<string, Decision>) {
  const p = file();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ decisions: Object.values(all).sort((a, b) => a.key.localeCompare(b.key)) }, null, 1));
  fs.renameSync(tmp, p);
}

export function updateDecisions(f: (all: Record<string, Decision>) => void): Record<string, Decision> {
  const all = loadDecisions();
  f(all);
  saveDecisions(all);
  return all;
}

const bare = (h: string) => h.trim().replace(/^\./, "").split(":")[0].toLowerCase();
const regDomain = (h: string) => { const b = bare(h); return b ? getDomain(b) ?? b : ""; };

/** The group a cookie belongs to: its name plus the vendor's domain, or "first". */
export function groupKey(name: string, host: string, websiteDomain: string): { key: string; domain: string } {
  const domain = isFirstParty(host, websiteDomain) ? "first" : regDomain(host) || "first";
  return { key: `${name}|${domain}`, domain };
}

export const isCategoryId = (v: unknown): v is CookieCategoryId => typeof v === "string" && COOKIE_CATEGORIES.some((c) => c.id === v);

// ---------------------------------------------------------------- what Monitor scans saw

/** name|registrable domain → what scans saw of that cookie. */
export function observationIndex(scans: SiteScan[] = loadLatest()): Map<string, Observed> {
  const out = new Map<string, Observed & { siteIds: Set<string>; sawBefore: boolean; sawWithout: boolean; sawAccept: boolean }>();
  for (const scan of scans) {
    for (const sc of scan.scenarios ?? []) {
      for (const c of sc.cookies ?? []) {
        const k = `${c.name}|${regDomain(c.domain)}`;
        let o = out.get(k);
        if (!o) {
          o = { sites: 0, expiresDays: c.expiresDays, httpOnly: c.httpOnly, secure: c.secure, party: c.party, valueShape: c.valueShape, beforeChoice: false, onlyAfterAccept: false, siteIds: new Set(), sawBefore: false, sawWithout: false, sawAccept: false };
          out.set(k, o);
        }
        o.siteIds.add(scan.siteId);
        if (c.expiresDays === null) { /* keep the longest lifetime seen */ } else if (o.expiresDays === null || c.expiresDays > o.expiresDays) o.expiresDays = c.expiresDays;
        o.httpOnly &&= c.httpOnly;
        o.secure &&= c.secure;
        if (c.setBy && !o.setBy) o.setBy = c.setBy;
        // S0: no choice yet. S1: after Reject. S2: after Accept.
        if (sc.scenario === "S0") o.sawBefore = true;
        if (sc.scenario === "S2" && c.setAfterAction) o.sawAccept = true;
        else if (sc.scenario !== "S2" || !c.setAfterAction) o.sawWithout = true;
      }
    }
  }
  const final = new Map<string, Observed>();
  for (const [k, o] of out) {
    const { siteIds, sawBefore, sawWithout, sawAccept, ...rest } = o;
    final.set(k, { ...rest, sites: siteIds.size, beforeChoice: sawBefore, onlyAfterAccept: sawAccept && !sawWithout });
  }
  return final;
}

// ---------------------------------------------------------------- the read model

export interface GroupWebsite {
  domainId: string | null;
  domainName: string;
  cookieId: string | null;
  host: string;
  discoveredAt: string | null;
  /** This website's own category, when it differs from the group's decision. */
  override?: CookieCategoryId;
  written?: { at: string; ok: boolean; message: string };
}

export interface CookieGroup {
  key: string;
  name: string;
  /** The vendor's domain, or "first". */
  domain: string;
  vendor?: string;
  hosts: string[];
  description: string | null;
  websites: GroupWebsite[];
  categorization: Categorization;
  decision?: Decision;
  /** open: to decide · decided: decided, not all in OneTrust yet · written: in OneTrust · ask-owner: waiting for the site's owner. */
  status: "open" | "decided" | "written" | "ask-owner";
  discoveredAt: string | null;
}

/** Group the snapshot's unknown cookies and categorize each group with every source we have. */
export function buildGroups(rows: UnknownCookieRow[], opts: { decisions?: Record<string, Decision>; observed?: Map<string, Observed>; models?: Record<string, CookieEvidence["model"]> } = {}): CookieGroup[] {
  const decisions = opts.decisions ?? loadDecisions();
  const observed = opts.observed ?? new Map();
  const models = opts.models ?? {};
  const groups = new Map<string, { rows: UnknownCookieRow[]; domain: string }>();
  for (const r of rows) {
    const { key, domain } = groupKey(r.cookieName, r.host, r.domainName);
    const g = groups.get(key) ?? { rows: [], domain };
    g.rows.push(r);
    groups.set(key, g);
  }
  const out: CookieGroup[] = [];
  for (const [key, g] of groups) {
    const first = g.rows[0];
    const d = decisions[key];
    const hosts = [...new Set(g.rows.map((r) => r.host).filter(Boolean))];
    const site = g.rows.find((r) => r.domainName)?.domainName ?? "";
    const obsKey = `${first.cookieName}|${g.domain === "first" ? regDomain(site) : g.domain}`;
    const elsewhere = g.rows.flatMap((r) => r.elsewhere ?? []);
    const seen = new Set<string>();
    const uniqueElsewhere = elsewhere.filter((x) => { const k = `${x.categoryId}|${x.domainName ?? x.host}`; if (seen.has(k)) return false; seen.add(k); return true; });
    const evidence: CookieEvidence = {
      name: first.cookieName, host: hosts[0] ?? "", websiteDomain: site,
      description: g.rows.find((r) => r.description)?.description ?? null,
      elsewhere: uniqueElsewhere, observed: observed.get(obsKey), model: models[key],
      decision: d?.status === "decided" && d.categoryId ? { categoryId: d.categoryId, by: d.by, at: d.at } : undefined,
    };
    const categorization = categorize(evidence);
    const websites: GroupWebsite[] = g.rows.map((r) => ({
      domainId: r.domainId, domainName: r.domainName, cookieId: r.cookieId, host: r.host, discoveredAt: r.discoveredAt,
      override: r.domainId ? d?.overrides?.[r.domainId] : undefined,
      written: r.domainId ? d?.written?.[r.domainId] : undefined,
    }));
    const allWritten = websites.length > 0 && websites.every((w) => w.written?.ok);
    const vendor = d?.vendor ?? (g.domain !== "first" ? classifyRequest(`https://${g.domain}/`)?.vendor : undefined);
    out.push({
      key, name: first.cookieName, domain: g.domain, vendor, hosts, description: evidence.description ?? null, websites, categorization, decision: d,
      status: d?.status === "ask-owner" ? "ask-owner" : d?.status === "decided" ? (allWritten ? "written" : "decided") : "open",
      discoveredAt: g.rows.map((r) => r.discoveredAt).filter(Boolean).sort().pop() ?? null,
    });
  }
  // Conflicts first, then the most websites.
  return out.sort((a, b) => Number(!!b.categorization.conflict) - Number(!!a.categorization.conflict) || b.websites.length - a.websites.length || a.name.localeCompare(b.name));
}

/** Unknown cookies left per website: those whose group has no decision yet. */
export function unknownPerWebsite(groups: CookieGroup[]): Record<string, { domainName: string; unknown: number; decided: number }> {
  const out: Record<string, { domainName: string; unknown: number; decided: number }> = {};
  for (const g of groups) {
    for (const w of g.websites) {
      const id = w.domainId ?? w.domainName;
      const x = (out[id] ??= { domainName: w.domainName, unknown: 0, decided: 0 });
      if (g.status === "decided" || g.status === "written") x.decided++;
      else x.unknown++;
    }
  }
  return out;
}

// ---------------------------------------------------------------- saving decisions

export interface DecisionInput { key: string; status: DecisionStatus; categoryId?: CookieCategoryId; overrides?: Record<string, CookieCategoryId>; note?: string }

export function parseDecisionInputs(body: unknown): { ok: true; value: DecisionInput[] } | { ok: false; error: string } {
  const items = (body as { items?: unknown })?.items;
  if (!Array.isArray(items) || !items.length) return { ok: false, error: "Send items: [{key, categoryId}] (or status: ask-owner)." };
  if (items.length > 2000) return { ok: false, error: "At most 2,000 cookies at a time." };
  const out: DecisionInput[] = [];
  for (const raw of items) {
    const x = raw as Record<string, unknown>;
    if (typeof x?.key !== "string" || !x.key.includes("|") || x.key.length > 400) return { ok: false, error: "Each item needs the cookie's key." };
    const status: DecisionStatus = x.status === "ask-owner" ? "ask-owner" : "decided";
    if (status === "decided" && !isCategoryId(x.categoryId)) return { ok: false, error: `Choose a category (C0001–C0005) for ${x.key.split("|")[0]}.` };
    const overrides: Record<string, CookieCategoryId> = {};
    if (x.overrides && typeof x.overrides === "object") {
      for (const [id, c] of Object.entries(x.overrides as Record<string, unknown>)) if (/^[\w-]{1,64}$/.test(id) && isCategoryId(c)) overrides[id] = c;
    }
    out.push({ key: x.key, status, categoryId: status === "decided" ? (x.categoryId as CookieCategoryId) : undefined, overrides: Object.keys(overrides).length ? overrides : undefined, note: typeof x.note === "string" ? x.note.slice(0, 500) : undefined });
  }
  return { ok: true, value: out };
}

/** Record decisions (or "ask the owner") for groups. Keeps what was already written to OneTrust. */
export function recordDecisions(items: DecisionInput[], groups: CookieGroup[], by: string, at = new Date().toISOString()): Decision[] {
  const byKey = new Map(groups.map((g) => [g.key, g]));
  const saved: Decision[] = [];
  updateDecisions((all) => {
    for (const x of items) {
      const g = byKey.get(x.key);
      const [name, domain] = [x.key.slice(0, x.key.lastIndexOf("|")), x.key.slice(x.key.lastIndexOf("|") + 1)];
      const prev = all[x.key];
      const changed = !prev || prev.categoryId !== x.categoryId || JSON.stringify(prev.overrides ?? {}) !== JSON.stringify(x.overrides ?? {});
      const d: Decision = {
        key: x.key, name, domain, vendor: g?.vendor ?? prev?.vendor, status: x.status, categoryId: x.categoryId, overrides: x.overrides, by, at,
        note: x.note ?? prev?.note,
        evidence: g ? { categoryId: g.categorization.categoryId, confidence: g.categorization.confidence, reason: g.categorization.reason } : prev?.evidence,
        // A new category has to be written again.
        written: changed ? undefined : prev?.written, promotedAt: changed ? undefined : prev?.promotedAt,
      };
      all[x.key] = d;
      saved.push(d);
    }
  });
  return saved;
}

export function clearDecision(key: string) { updateDecisions((all) => { delete all[key]; }); }

/** Note what OneTrust accepted, per website. */
export function recordWritten(results: { key: string; domainId: string; ok: boolean; message: string }[], at = new Date().toISOString()) {
  updateDecisions((all) => {
    for (const r of results) {
      const d = all[r.key];
      if (!d) continue;
      d.written = { ...(d.written ?? {}), [r.domainId]: { at, ok: r.ok, message: r.message } };
    }
  });
}

// ---------------------------------------------------------------- promotion and export

/** Entries for kb/overrides.json: decided vendor cookies (never a site's own, "first", cookies). */
export function promotions(all = loadDecisions(), existing: { n: string }[] = []): { n: string; c: string; p?: string; d: string; why: string }[] {
  const have = new Set(existing.map((e) => e.n));
  return Object.values(all)
    .filter((d) => d.status === "decided" && d.categoryId && d.domain !== "first" && !have.has(d.name))
    .map((d) => ({ n: d.name, c: catWord(d.categoryId!), ...(d.vendor ? { p: d.vendor } : {}), d: d.domain, why: `Decided by the OneTrust admin group (${d.by}, ${d.at.slice(0, 10)})` }));
}
const catWord = (id: string) => ({ C0001: "necessary", C0002: "analytics", C0003: "functional", C0004: "marketing", C0005: "marketing" } as Record<string, string>)[id] ?? "unknown";

/** Add the promotions to kb/overrides.json (run by a developer, then committed). */
export function promoteToOverrides(overridesFile: string, now = new Date().toISOString()): number {
  const doc = JSON.parse(fs.readFileSync(overridesFile, "utf8")) as { cookies: { n: string }[] };
  const add = promotions(loadDecisions(), doc.cookies);
  if (!add.length) return 0;
  doc.cookies.push(...add);
  fs.writeFileSync(overridesFile, JSON.stringify(doc, null, 2) + "\n");
  updateDecisions((all) => { for (const p of add) for (const d of Object.values(all)) if (d.name === p.n && d.domain === p.d) d.promotedAt = now; });
  return add.length;
}

const cell = (v: unknown) => { const t = String(v ?? ""); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
const NAMES: Record<string, string> = Object.fromEntries(COOKIE_CATEGORIES.map((c) => [c.id, c.name]));

/** Decided and ask-the-owner cookies, one row per website: to apply in OneTrust by hand or send to owners. */
export function decisionsCsv(groups: CookieGroup[]): string {
  const head = ["cookie", "vendor_domain", "website", "website_id", "cookie_id", "status", "category_id", "category", "decided_by", "decided_at", "written_to_onetrust", "note", "suggested", "evidence"];
  const rows: string[] = [head.join(",")];
  for (const g of groups) {
    if (g.status === "open" && !g.decision) continue;
    for (const w of g.websites) {
      const cat = w.override ?? g.decision?.categoryId ?? "";
      rows.push([g.name, g.domain, w.domainName, w.domainId ?? "", w.cookieId ?? "", g.status, cat, NAMES[cat] ?? "", g.decision?.by ?? "", g.decision?.at ?? "",
        w.written ? (w.written.ok ? `yes ${w.written.at}` : `failed: ${w.written.message}`) : "no", g.decision?.note ?? "",
        g.categorization.categoryName ?? "", g.categorization.reason].map(cell).join(","));
    }
  }
  return rows.join("\n") + "\n";
}
