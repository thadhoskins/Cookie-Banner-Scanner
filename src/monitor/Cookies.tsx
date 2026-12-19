import { Fragment, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Download, ExternalLink } from "lucide-react";
import { type Confidence, type Severity, type Meta, type PageOf } from "../shared/types";
import { useDebounced } from "../shared/api";
import { useUrlState, useUrlSort } from "../shared/url";
import { CONFIDENCE, SevBadge, Card, Th, Select } from "../shared/ui";
import { useServerList, Paged, ShowMore } from "../shared/list";
// ------------------------------------------------------------------ cookies (across all sites)

export type Category = "necessary" | "functional" | "analytics" | "marketing" | "personalization" | "unknown";
export interface CookieKb { entry: string; wildcard: boolean; description?: string; retention?: string; owner?: string; privacyUrl?: string; vendorDomains?: string; reviewNote?: string }
export interface CookieUse { siteId: string; siteUrl: string; organization: string; seen: Record<string, string[]>; names: string[]; otGroup?: string; otDescription?: string }
export interface CookieFindingRow { checkId: string; severity: Severity; confidence: Confidence; siteId: string; siteUrl: string; jurisdiction: string; subject: string; message: string }
export interface CookieRow {
  key: string; pattern: string; names: { name: string; sites: number }[]; platform?: string; category: Category; otherCategories: Category[]; kb?: CookieKb; kbMatch: string[];
  domains: string[]; party: string[]; expiresDays: { min: number | null; max: number | null; session: boolean }; sites: CookieUse[];
  beforeChoice: number; afterReject: number; withGpc: number; oneTrustGroups: string[]; oneTrustDescriptions: string[]; findings: CookieFindingRow[]; findingCounts: Record<string, number>;
}
export const CAT_CLS: Record<Category, string> = {
  necessary: "bg-[#0aac23]/10 text-[#006c10] ring-[#0aac23]/30", functional: "bg-sky-50 text-sky-800 ring-sky-200",
  analytics: "bg-[#fbb315]/15 text-[#7a5200] ring-[#fbb315]/50", marketing: "bg-[#dc3c3d]/10 text-[#a12324] ring-[#dc3c3d]/30",
  personalization: "bg-violet-50 text-violet-800 ring-violet-200", unknown: "bg-zinc-100 text-zinc-600 ring-zinc-300",
};
export const CatBadge = ({ c }: { c: Category }) => <span className={`rounded-full px-2 py-0.5 text-[11px] ring-1 whitespace-nowrap ${CAT_CLS[c] ?? CAT_CLS.unknown}`}>{c === "unknown" ? "unclassified" : c}</span>;
export const fmtDays = (d: number | null) => d === null ? "session" : d < 1 ? "< 1 day" : d < 60 ? `${Math.round(d)} day${Math.round(d) === 1 ? "" : "s"}` : d < 730 ? `${Math.round(d / 30)} months` : `${Math.round(d / 36.5) / 10} years`;
export const lifetime = (e: CookieRow["expiresDays"]) => {
  const parts = [e.session ? "session" : "", e.min === null ? "" : e.min === e.max ? fmtDays(e.min) : `${fmtDays(e.min)} – ${fmtDays(e.max)}`].filter(Boolean);
  return parts.join(", ") || "—";
};
export const SCEN_SHORT: Record<string, string> = { S0: "before choice", S1: "after reject", S2: "after accept", S3: "with GPC" };

export function CookiesView({ meta, focus }: { meta: Meta; focus?: string }) {
  const [grouping, setGrouping] = useUrlState<"pattern" | "name">("group", "pattern");
  const [q, setQ] = useUrlState("q");
  const [cat, setCat] = useUrlState("cat");
  const [plat, setPlat] = useUrlState("platform");
  const [party, setParty] = useUrlState("party");
  const [when, setWhen] = useUrlState("when");
  const [fnd, setFnd] = useUrlState("finding");
  const [org, setOrg] = useUrlState("org");
  const [jur, setJur] = useUrlState("in");
  const [sort, setSort] = useUrlSort(["sites", 1]);
  const [open, setOpen] = useState<string | null>(focus ?? null);
  // A link from a finding opens that cookie with no filters in the way.
  useEffect(() => { if (focus) { setOpen(focus); setGrouping("pattern"); setQ(""); setCat(""); setPlat(""); setParty(""); setWhen(""); setFnd(""); setOrg(""); setJur(""); } }, [focus]);
  const qd = useDebounced(q);
  const inv = useServerList<PageOf<CookieRow> & { grouping: string; sitesScanned: number; facets: { all: number; names: number; platforms: string[]; organizations: string[]; checkIds: string[] } }>(
    "cookies", "/api/cookies", { group: grouping, q: qd, cat, plat, party, when, fnd, org, jur, sort: sort[0], dir: sort[1] }, { focus, keyOf: (r) => r.key });
  const pg = inv;
  // A link to one cookie: the server answers the page that holds it; then bring it into view.
  useEffect(() => {
    if (!open || inv.stale) return;
    document.getElementById(`cookie-${open}`)?.scrollIntoView({ block: "center" });
  }, [open, inv.stale, inv.data?.page]);
  const f = inv.data?.facets;
  const rows = inv.rows;
  const platforms = f?.platforms ?? [];
  const orgs = f?.organizations ?? [];
  const checkIds = f?.checkIds ?? [];
  const filtering = !!(q || cat || plat || party || when || fnd || org || jur);
  const clear = () => { setQ(""); setCat(""); setPlat(""); setParty(""); setWhen(""); setFnd(""); setOrg(""); setJur(""); };
  if (!inv.data) return <p className="text-sm text-zinc-500">{inv.error ?? "Loading…"}</p>;
  return (
    <Card title={`Cookies (${inv.data.total} of ${f!.all}${grouping === "pattern" ? `, from ${f!.names} names` : ""}) on ${inv.data.sitesScanned} scanned site(s)`}
      right={<a href={`/api/export/cookies.csv?group=${grouping}`} className="inline-flex items-center gap-1 text-xs text-sky-700"><Download size={12} /> Export CSV</a>}>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <input type="search" aria-label="Search cookies" className="w-72 rounded border border-zinc-300 px-2 py-1 text-sm" placeholder="Search name, platform, owner, description, site" value={q} onChange={(e) => setQ(e.target.value)} />
        <Select label="Show" value={grouping} onChange={(v) => setGrouping(v as "pattern" | "name")} options={[["pattern", "Similar names together"], ["name", "Each name"]]} />
        <Select label="Category" value={cat} onChange={setCat} options={[["", "All"], ...(["necessary", "functional", "analytics", "marketing", "personalization", "unknown"] as Category[]).map((c) => [c, c === "unknown" ? "unclassified" : c] as [string, string])]} />
        <Select label="Platform" value={plat} onChange={setPlat} options={[["", "All"], ["-", "Unknown"], ...platforms.map((p) => [p, p] as [string, string])]} />
        <Select label="Party" value={party} onChange={setParty} options={[["", "Any"], ["first", "First party"], ["third", "Third party"]]} />
        <Select label="Set" value={when} onChange={setWhen} options={[["", "Any time"], ["before", "Before any choice"], ["reject", "After reject"], ["gpc", "With GPC on"]]} />
        <Select label="Findings" value={fnd} onChange={setFnd} options={[["", "Any"], ["any", "With findings"], ["none", "No findings"], ...checkIds.map((c) => [c, meta.checks[c]?.title ?? c] as [string, string])]} />
        <Select label="Organization" value={org} onChange={setOrg} options={[["", "All"], ...orgs.map((o) => [o, o] as [string, string])]} />
        <Select label="Seen in" value={jur} onChange={setJur} options={[["", "Any location"], ...meta.jurisdictions.map((j) => [j.id, j.id] as [string, string])]} />
        {filtering && <button type="button" onClick={clear} className="text-xs text-sky-700">Clear filters</button>}
      </div>
      <div id={pg.anchor} className={`overflow-x-auto ${pg.stale ? "opacity-60" : ""}`}>
        {pg.pager}
        <table className="w-full text-sm">
          <thead className="border-b border-zinc-200 bg-zinc-50">
            <tr>
              <Th label="Cookie" k="name" sort={sort} setSort={setSort} />
              <Th label="Platform / owner" k="platform" sort={sort} setSort={setSort} />
              <Th label="Category" k="category" sort={sort} setSort={setSort} />
              <Th label="Lifetime" k="life" sort={sort} setSort={setSort} />
              <Th label="Sites" k="sites" sort={sort} setSort={setSort} className="text-right" />
              <Th label="Before choice" k="before" sort={sort} setSort={setSort} className="text-right" />
              <Th label="Findings" k="findings" sort={sort} setSort={setSort} className="text-right" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const isOpen = open === r.key;
              return (
                <Fragment key={r.key}>
                  <tr id={`cookie-${r.key}`} className={`cursor-pointer border-b border-zinc-100 align-top hover:bg-zinc-50 ${isOpen ? "bg-sky-50/40" : ""} ${focus === r.key ? "ring-2 ring-inset ring-sky-300" : ""}`}
                    onClick={() => setOpen(isOpen ? null : r.key)} aria-expanded={isOpen}>
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-1 font-mono">{isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}{r.key}</div>
                      {r.names.length > 1 && <div className="ml-4 text-xs text-zinc-500">{r.names.length} names: <span className="font-mono">{r.names.slice(0, 3).map((n) => n.name).join(", ")}{r.names.length > 3 ? ", …" : ""}</span></div>}
                      {(r.kb?.description || r.oneTrustDescriptions[0]) && <div className="ml-4 max-w-md text-xs text-zinc-600">{r.kb?.description ?? r.oneTrustDescriptions[0]}</div>}
                    </td>
                    <td className="px-3 py-2 text-zinc-700">{r.platform || <span className="text-zinc-400">unknown</span>}{r.kb?.owner && r.kb.owner !== r.platform && <div className="text-xs text-zinc-500">{r.kb.owner}</div>}</td>
                    <td className="px-3 py-2"><CatBadge c={r.category} />{r.oneTrustGroups.length > 0 && <div className="mt-0.5 text-[11px] text-zinc-500">OneTrust: {r.oneTrustGroups.slice(0, 2).join(", ")}{r.oneTrustGroups.length > 2 ? "…" : ""}</div>}</td>
                    <td className="px-3 py-2 text-xs text-zinc-600 whitespace-nowrap">{lifetime(r.expiresDays)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{r.sites.length}</td>
                    <td className={`px-3 py-2 text-right tabular-nums ${r.beforeChoice && r.category !== "necessary" && r.category !== "functional" ? "text-[#a12324]" : ""}`}>{r.beforeChoice || ""}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{r.findings.length || ""}</td>
                  </tr>
                  {isOpen && (
                    <tr className="border-b border-zinc-200 bg-sky-50/40">
                      <td colSpan={7} className="px-6 pb-4 pt-1">
                        <CookieDetail r={r} meta={meta} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {inv.data.total === 0 && <tr><td colSpan={7} className="px-3 py-4 text-sm text-zinc-500">{f!.all ? "No cookies match these filters." : "No cookies yet: run a scan first."}</td></tr>}
          </tbody>
        </table>
        {pg.bottomPager}
      </div>
      <p className="mt-3 text-xs text-zinc-500">From each site's latest scan in every location. Descriptions, owners and retention come from the Open Cookie Database or the Privacy team's overrides; OneTrust descriptions come from the site's own OneTrust cookie list.
        “Similar names together” joins names that differ only by an ID, such as <span className="font-mono">_ga_ABC123</span> and <span className="font-mono">_ga_XYZ789</span> → <span className="font-mono">_ga_*</span>.</p>
    </Card>
  );
}

export function CookieDetail({ r, meta }: { r: CookieRow; meta: Meta }) {
  const kb = r.kb;
  const byCheck = new Map<string, CookieFindingRow[]>();
  for (const f of r.findings) byCheck.set(f.checkId, [...(byCheck.get(f.checkId) ?? []), f]);
  const MATCH: Record<string, string> = { reviewed: "Privacy team's list", domain: "database, on the vendor's domain", name: "database, by name", generic: "name too generic to classify", none: "not in the database" };
  return (
    <div className="grid gap-4 text-xs text-zinc-700 lg:grid-cols-2">
      <section className="space-y-1">
        <h4 className="text-sm font-medium text-zinc-900">About this cookie</h4>
        <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1">
          <dt className="text-zinc-500">Description</dt><dd>{kb?.description ?? <span className="text-zinc-400">none in the knowledge base</span>}</dd>
          {r.oneTrustDescriptions.length > 0 && <><dt className="text-zinc-500">OneTrust says</dt><dd>{r.oneTrustDescriptions.map((d, i) => <div key={i}>“{d}”</div>)}</dd></>}
          <dt className="text-zinc-500">Platform</dt><dd>{r.platform ?? "—"}</dd>
          <dt className="text-zinc-500">Owner (data controller)</dt><dd>{kb?.owner ?? "—"}{kb?.privacyUrl && <> · <a href={kb.privacyUrl} target="_blank" rel="noreferrer" className="text-sky-700">privacy page <ExternalLink size={10} className="inline" /></a></>}</dd>
          <dt className="text-zinc-500">Category</dt><dd><CatBadge c={r.category} />{r.otherCategories.length > 0 && <span className="ml-2 text-zinc-500">also seen as {r.otherCategories.join(", ")}</span>}</dd>
          <dt className="text-zinc-500">Classified by</dt><dd>{r.kbMatch.map((m) => MATCH[m] ?? m).join("; ") || "—"}{kb && <> (entry <span className="font-mono">{kb.entry}{kb.wildcard ? "*" : ""}</span>)</>}</dd>
          {kb?.reviewNote && <><dt className="text-zinc-500">Privacy team note</dt><dd>{kb.reviewNote}</dd></>}
          <dt className="text-zinc-500">Retention (stated)</dt><dd>{kb?.retention ?? "—"}</dd>
          <dt className="text-zinc-500">Lifetime seen</dt><dd>{lifetime(r.expiresDays)}</dd>
          {kb?.vendorDomains && <><dt className="text-zinc-500">Vendor domains</dt><dd>{kb.vendorDomains}</dd></>}
          <dt className="text-zinc-500">Set on domains</dt><dd className="font-mono">{r.domains.slice(0, 12).join(", ")}{r.domains.length > 12 ? ` and ${r.domains.length - 12} more` : ""} <span className="font-sans text-zinc-500">({r.party.join(" and ")} party)</span></dd>
          {r.oneTrustGroups.length > 0 && <><dt className="text-zinc-500">OneTrust groups</dt><dd>{r.oneTrustGroups.join(", ")}</dd></>}
          <dt className="text-zinc-500">When it's set</dt><dd>before any choice on {r.beforeChoice} site(s) · after reject on {r.afterReject} · with GPC on {r.withGpc}</dd>
        </dl>
        {r.names.length > 1 && (
          <div className="pt-2">
            <h4 className="mb-1 text-sm font-medium text-zinc-900">Names in this group ({r.names.length})</h4>
            <div className="max-h-32 overflow-auto font-mono">{r.names.map((n) => <span key={n.name} className="mr-3 inline-block">{n.name} <span className="font-sans text-zinc-400">({n.sites})</span></span>)}</div>
          </div>
        )}
      </section>
      <section className="space-y-3">
        <div>
          <h4 className="mb-1 text-sm font-medium text-zinc-900">Findings ({r.findings.length})</h4>
          {r.findings.length === 0 ? <p className="text-zinc-500">None.</p> : [...byCheck.entries()].map(([id, fs]) => (
            <details key={id} open={byCheck.size === 1} className="mb-1">
              <summary className="cursor-pointer"><SevBadge s={meta.checks[id]?.severity ?? fs[0].severity} /> <span className="font-medium">{meta.checks[id]?.title ?? id}</span> <span className="text-zinc-500">· {new Set(fs.map((f) => f.siteId)).size} site(s)</span>
                <a href={`#/issues/${id}`} onClick={(e) => e.stopPropagation()} className="ml-2 whitespace-nowrap text-sky-700">all sites with this issue →</a></summary>
              <ul className="ml-4 mt-1 space-y-0.5"><ShowMore items={fs} render={(f, i) => (
                <li key={i}><a href={`#/site/${f.siteId}/${f.jurisdiction}`} className="text-sky-700">{f.siteUrl.replace(/^https?:\/\//, "")}</a> <span className="text-zinc-500">({f.jurisdiction}{f.subject !== r.key ? `, ${f.subject}` : ""}{f.confidence !== "confirmed" ? `, ${CONFIDENCE[f.confidence]?.label.toLowerCase()}` : ""})</span> {f.message}</li>
              )} /></ul>
            </details>
          ))}
        </div>
        <div>
          <h4 className="mb-1 text-sm font-medium text-zinc-900">Sites ({r.sites.length})</h4>
          <Paged items={r.sites} k="cookie-sites" reset={r.key}>{(page) => (
          <table className="w-full">
            <thead className="text-left text-zinc-500"><tr><th className="py-0.5 pr-3">Site</th><th className="pr-3">Organization</th><th className="pr-3">Seen</th><th>OneTrust group</th></tr></thead>
            <tbody>{page.map((s) => (
              <tr key={s.siteId} className="border-t border-zinc-100 align-top">
                <td className="py-0.5 pr-3"><a href={`#/site/${s.siteId}`} className="whitespace-nowrap text-sky-700">{s.siteUrl.replace(/^https?:\/\//, "")}</a>{r.names.length > 1 && <div className="font-mono text-[10px] text-zinc-400">{s.names.join(", ")}</div>}</td>
                <td className="pr-3">{s.organization || "—"}</td>
                <td className="pr-3">{Object.entries(s.seen).map(([j, sc]) => <div key={j}><span className="font-medium">{j}</span>: {sc.sort().map((x) => SCEN_SHORT[x] ?? x).join(", ")}</div>)}</td>
                <td>{s.otGroup ?? "—"}{s.otDescription && <div className="text-zinc-500" title={s.otDescription}>“{s.otDescription.slice(0, 80)}{s.otDescription.length > 80 ? "…" : ""}”</div>}</td>
              </tr>
            ))}</tbody>
          </table>)}</Paged>
        </div>
      </section>
    </div>
  );
}

