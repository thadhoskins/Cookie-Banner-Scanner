import { useState } from "react";
import { Globe, Play } from "lucide-react";
import { type Severity, type Site, type Summary, type Health, type Meta, type PageOf, type Liveness, type SiteOneTrustT } from "../shared/types";
import { api, useDebounced, fmtDate } from "../shared/api";
import { useUrlState, useUrlSort, clearQuery } from "../shared/url";
import { COUNT_MODE, shown, STATUS, STATUS_ORDER, StatusBadge, HealthBadge, StatusNote, Card, Th, Select } from "../shared/ui";
import { useServerList } from "../shared/list";
import { FilterBar, TableFrame, useSelection, PageCheckbox, RowCheckbox, SelectionBar } from "../shared/table";
import { useStart } from "../shell/start";
// ------------------------------------------------------------------ sites table

export type SiteRowT = { site: Site; results: Record<string, Summary>; health?: Health; liveness?: Liveness; ot?: SiteOneTrustT };

type Facets = { all: number; offline: number; live?: number; ot?: Record<string, number>; organizations: string[]; cmps: string[] };

/** The Sites tab's views. Live (the default): the latest scan or check found a working page of the site's own. */
function ViewSelect({ value, onChange, f }: { value: string; onChange: (v: string) => void; f?: Facets }) {
  const n = (x?: number) => (x === undefined ? "" : ` (${x})`);
  return <Select label="Show" value={value} onChange={onChange} options={[
    ["live", `Live sites${n(f?.live)}`],
    ["not-live", `Not live: redirects, down, not checked${n(f && f.live !== undefined ? f.all - f.live : undefined)}`],
    ["online", `Not offline${n(f ? f.all - f.offline : undefined)}`],
    ["offline", `Offline and dead${n(f?.offline)}`],
    ["all", `All sites${n(f?.all)}`],
  ]} />;
}

const OT_VIEWS: [string, string][] = [
  ["linked", "In OneTrust"], ["not-in-onetrust", "Not in OneTrust"], ["needs-publish", "Script needs publishing"], ["unknown-cookies", "Has unknown cookies"],
  ["onboarding", "Onboarding"], ["new", "New (from OneTrust)"], ["new-checking", "New, not found online yet"], ["new-ready", "New, online"],
];

const pill = "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap";
/** The OneTrust column: is the site in OneTrust, and what needs doing there. */
export function OneTrustCell({ ot }: { ot?: SiteOneTrustT }) {
  if (!ot) return <span className="text-xs text-zinc-400">—</span>;
  const own = ot.link && ot.link.by !== "domain";
  return <div className="flex flex-wrap gap-1">
    {own ? <span title={`OneTrust website ${ot.link!.domainName} (${ot.link!.byLabel})`} className={`${pill} bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200`}>In OneTrust</span>
      : ot.onboarding && !ot.onboarding.scriptReady ? null
      : <span title={ot.link ? `Only a OneTrust website for its domain: ${ot.link.domainName}` : "No OneTrust website for this site"} className={`${pill} bg-zinc-100 text-zinc-700`}>Not in OneTrust</span>}
    {ot.onboarding && <span title={ot.onboarding.error ?? `Onboarding: ${ot.onboarding.label}`} className={`${pill} ${ot.onboarding.state === "failed" ? "bg-red-50 text-red-800 ring-1 ring-red-200" : "bg-sky-50 text-sky-800 ring-1 ring-sky-200"}`}>{ot.onboarding.label}</span>}
    {ot.script?.needsPublish && <span title={ot.script.reason} className={`${pill} bg-[#fff4d6] text-[#7a5200] ring-1 ring-[#e8c46b]`}>Publish script</span>}
    {!!ot.unknownCookies && <span title="Cookies OneTrust has as Unknown on this site's website" className={`${pill} bg-[#fff4d6] text-[#7a5200] ring-1 ring-[#e8c46b]`}>{ot.unknownCookies} unknown cookie{ot.unknownCookies === 1 ? "" : "s"}</span>}
    {ot.scriptMismatch && <span title={`The page loads OneTrust script ${ot.scriptMismatch.scriptId}${ot.scriptMismatch.scriptWebsite ? `, which is ${ot.scriptMismatch.scriptWebsite}'s` : ""}`} className={`${pill} bg-red-50 text-red-800 ring-1 ring-red-200`}>Other script</span>}
    {ot.newState && <span title={ot.newState === "checking" ? "Added from OneTrust; checked every other day until it is found online" : "Added from OneTrust and found online; waiting for its first scan"} className={`${pill} bg-violet-50 text-violet-800 ring-1 ring-violet-200`}>{ot.newState === "checking" ? "New: checking" : "New: online"}</span>}
  </div>;
}
export function SitesView({ meta, go }: { meta: Meta; go: (to: string) => void }) {
  const [online, setOnline] = useUrlState("online", "live");
  const [ot, setOt] = useUrlState("ot");
  const [q, setQ] = useUrlState("q");
  const [bu, setBu] = useUrlState("org");
  const [env, setEnv] = useUrlState("env");
  const [cmp, setCmp] = useUrlState("cmp");
  const [st, setSt] = useUrlState("status");
  const [stJ, setStJ] = useUrlState("in");
  const [sort, setSort] = useUrlSort(["worst", 1]);
  const qd = useDebounced(q);
  const pg = useServerList<PageOf<SiteRowT> & { facets: Facets }>("sites", "/api/results",
    { q: qd, bu, env, cmp, st, stJ, online, ot, sort: sort[0], dir: sort[1], mode: COUNT_MODE });
  const sevCount = (r: { results: Record<string, Summary> }, s: Severity) => meta.jurisdictions.filter((j) => j.regime !== "reference").reduce((n, j) => { const x = r.results[j.id]; return n + ((COUNT_MODE === "confirmed" ? x?.countsConfirmed ?? x?.counts : x?.counts)?.[s] ?? 0); }, 0);
  const res = pg;
  const bus = pg.data?.facets.organizations ?? [];
  const cmps = pg.data?.facets.cmps ?? [];
  const sel = useSelection();
  const start = useStart();
  const [picking, setPicking] = useState(false);
  const params = { q: qd, bu, env, cmp, st, stJ, online, ot, sort: sort[0], dir: sort[1], mode: COUNT_MODE };
  // Every site in this view (all pages), for "Select all in this view".
  const pickView = async () => {
    setPicking(true);
    try {
      const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== "" && v !== undefined).map(([k, v]) => [k, String(v)]));
      const all = await api<PageOf<SiteRowT>>(`/api/results?${qs}&page=0&size=0`);
      sel.setMany(all.rows.map((r) => r.site.id), true);
    } finally { setPicking(false); }
  };
  if (!res.data) return <p className="text-sm text-zinc-500">{res.error ?? "Loading…"}</p>;
  const filtering = !!(q || bu || env || cmp || st || stJ || ot || online !== "live");
  const label = `${sel.count} selected site${sel.count === 1 ? "" : "s"}`;
  return (
    <Card title={`Sites (${pg.data!.total} of ${pg.data!.facets.all})`}>
      <FilterBar q={q} setQ={setQ} placeholder="Search site, organization, owner" filtering={filtering} onClear={clearQuery}>
        <Select label="Organization" value={bu} onChange={setBu} options={[["", "All"], ...bus.map((b) => [b, b] as [string, string])]} />
        <Select label="Environment" value={env} onChange={setEnv} options={[["", "All"], ["production", "Production"], ["non-production", "Non-production"]]} />
        <Select label="CMP" value={cmp} onChange={setCmp} options={[["", "All"], ...cmps.map((c) => [c, c] as [string, string])]} />
        <Select label="Status" value={st} onChange={setSt} options={[["", "Any"], ...STATUS_ORDER.map((s) => [s, STATUS[s].label] as [string, string]), ["not-scanned", "Not scanned"]]} />
        <Select label="in" value={stJ} onChange={setStJ} options={[["", "any jurisdiction"], ...meta.jurisdictions.map((j) => [j.id, j.id] as [string, string])]} />
        <Select label="OneTrust" value={ot} onChange={setOt} options={[["", "Any"], ...OT_VIEWS.map(([k, l]) => [k, `${l}${pg.data?.facets.ot ? ` (${pg.data.facets.ot[k] ?? 0})` : ""}`] as [string, string])]} />
        <ViewSelect value={online} onChange={setOnline} f={pg.data?.facets} />
      </FilterBar>
      <SelectionBar sel={sel} extra={pg.data.total > 0 && sel.count < pg.data.total && (
        <button type="button" onClick={pickView} disabled={picking} className="text-xs text-sky-700 disabled:opacity-50">{picking ? "Selecting…" : `Select all ${pg.data.total} in this view`}</button>
      )}>
        <button type="button" disabled={!start.can.scan} title={start.can.why} onClick={() => start.open({ kind: "scan", siteIds: sel.ids, siteLabel: label })}
          className="inline-flex items-center gap-1 rounded bg-zinc-900 px-2.5 py-1 text-xs text-white disabled:opacity-40"><Play size={12} /> Scan…</button>
        <button type="button" disabled={!start.can.check} title={start.can.why} onClick={() => start.open({ kind: "check", siteIds: sel.ids, siteLabel: label })}
          className="inline-flex items-center gap-1 rounded border border-zinc-300 bg-white px-2.5 py-1 text-xs disabled:opacity-40"><Globe size={12} /> Check reachability…</button>
      </SelectionBar>
      <TableFrame list={pg}>
        <table className="w-full text-sm">
          <thead className="border-b border-zinc-200 bg-zinc-50">
            <tr>
              <PageCheckbox sel={sel} rowIds={pg.rows.map((r) => r.site.id)} />
              <Th label="Site" k="site" sort={sort} setSort={setSort} />
              <Th label="Organization" k="bu" sort={sort} setSort={setSort} />
              <Th label="Env" k="env" sort={sort} setSort={setSort} />
              <Th label="CMP" k="cmp" sort={sort} setSort={setSort} />
              <th className="px-3 py-2 text-left text-xs font-medium text-zinc-600">OneTrust</th>
              {meta.jurisdictions.map((j) => <Th key={j.id} label={j.id} k={j.id} sort={sort} setSort={setSort} />)}
              <Th label="High" k="high" sort={sort} setSort={setSort} className="text-right" />
              <Th label="Medium" k="medium" sort={sort} setSort={setSort} className="text-right" />
              <Th label="Last scan" k="last" sort={sort} setSort={setSort} />
            </tr>
          </thead>
          <tbody>
            {pg.rows.map((r) => {
              const last = Object.values(r.results).map((x) => x.finishedAt).sort().pop();
              return (
                <tr key={r.site.id} className={`border-b border-zinc-100 hover:bg-zinc-50 cursor-pointer ${sel.has(r.site.id) ? "bg-sky-50/50" : ""}`} onClick={() => go(`site/${r.site.id}`)}>
                  <RowCheckbox sel={sel} id={r.site.id} label={r.site.name} />
                  <td className="px-3 py-2"><div className="flex flex-wrap items-center gap-1.5 font-medium">{r.site.name} <HealthBadge h={r.health} rules={meta.settings.dead} /></div>{r.site.archivedOrg && <span className="text-[11px] text-zinc-500">archived org</span>}</td>
                  <td className="px-3 py-2 text-zinc-600">{r.site.businessUnit || "—"}</td>
                  <td className="px-3 py-2 text-xs text-zinc-600">{r.site.environment === "production" ? "prod" : "non-prod"}</td>
                  <td className="px-3 py-2 text-xs text-zinc-600">{[...new Set(Object.values(r.results).map((x) => x.cmpVendor))].join(", ") || "—"}</td>
                  <td className="px-3 py-2"><OneTrustCell ot={r.ot} /></td>
                  {meta.jurisdictions.map((j) => <td key={j.id} className="px-3 py-2"><StatusBadge status={shown(r.results[j.id])} /><StatusNote x={r.results[j.id]} /></td>)}
                  <td className="px-3 py-2 text-right tabular-nums">{sevCount(r, "high") || ""}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{sevCount(r, "medium") || ""}</td>
                  <td className="px-3 py-2 text-xs text-zinc-500 whitespace-nowrap">{fmtDate(last)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableFrame>
      {online === "live" && pg.data.total === 0 && pg.data.facets.all > 0 && <p className="mt-3 text-sm text-zinc-600">No live sites in this view. Sites count as live once a scan or reachability check finds a working page of their own. <button type="button" className="text-sky-700" onClick={() => setOnline("all")}>Show all sites</button></p>}
      <p className="mt-3 text-xs text-zinc-500">Live view (the default): sites whose latest scan or check found a working page of their own. Sites that only redirect, are down or offline, or haven't been checked yet are under "Not live". High / Medium count {COUNT_MODE === "confirmed" ? "confirmed compliance findings" : "findings"} in scored jurisdictions only ({meta.jurisdictions.filter((j) => j.regime !== "reference").map((j) => j.id).join(", ")}).</p>
    </Card>
  );
}

