import { useState } from "react";
import { Globe, Play } from "lucide-react";
import { type Severity, type Site, type Summary, type Health, type Meta, type PageOf } from "../shared/types";
import { api, useDebounced, fmtDate } from "../shared/api";
import { useUrlState, useUrlSort, clearQuery } from "../shared/url";
import { COUNT_MODE, shown, STATUS, STATUS_ORDER, StatusBadge, OnlineSelect, HealthBadge, StatusNote, Card, Th, Select } from "../shared/ui";
import { useServerList } from "../shared/list";
import { FilterBar, TableFrame, useSelection, PageCheckbox, RowCheckbox, SelectionBar } from "../shared/table";
import { useStart } from "../shell/start";
// ------------------------------------------------------------------ sites table

export type SiteRowT = { site: Site; results: Record<string, Summary>; health?: Health };
export function SitesView({ meta, go }: { meta: Meta; go: (to: string) => void }) {
  const [online, setOnline] = useUrlState("online", "online");
  const [q, setQ] = useUrlState("q");
  const [bu, setBu] = useUrlState("org");
  const [env, setEnv] = useUrlState("env");
  const [cmp, setCmp] = useUrlState("cmp");
  const [st, setSt] = useUrlState("status");
  const [stJ, setStJ] = useUrlState("in");
  const [sort, setSort] = useUrlSort(["worst", 1]);
  const qd = useDebounced(q);
  const pg = useServerList<PageOf<SiteRowT> & { facets: { all: number; offline: number; organizations: string[]; cmps: string[] } }>("sites", "/api/results",
    { q: qd, bu, env, cmp, st, stJ, online, sort: sort[0], dir: sort[1], mode: COUNT_MODE });
  const sevCount = (r: { results: Record<string, Summary> }, s: Severity) => meta.jurisdictions.filter((j) => j.regime !== "reference").reduce((n, j) => { const x = r.results[j.id]; return n + ((COUNT_MODE === "confirmed" ? x?.countsConfirmed ?? x?.counts : x?.counts)?.[s] ?? 0); }, 0);
  const res = pg;
  const bus = pg.data?.facets.organizations ?? [];
  const cmps = pg.data?.facets.cmps ?? [];
  const sel = useSelection();
  const start = useStart();
  const [picking, setPicking] = useState(false);
  const params = { q: qd, bu, env, cmp, st, stJ, online, sort: sort[0], dir: sort[1], mode: COUNT_MODE };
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
  const filtering = !!(q || bu || env || cmp || st || stJ || online !== "online");
  const label = `${sel.count} selected site${sel.count === 1 ? "" : "s"}`;
  return (
    <Card title={`Sites (${pg.data!.total} of ${pg.data!.facets.all})`}>
      <FilterBar q={q} setQ={setQ} placeholder="Search site, organization, owner" filtering={filtering} onClear={clearQuery}>
        <Select label="Organization" value={bu} onChange={setBu} options={[["", "All"], ...bus.map((b) => [b, b] as [string, string])]} />
        <Select label="Environment" value={env} onChange={setEnv} options={[["", "All"], ["production", "Production"], ["non-production", "Non-production"]]} />
        <Select label="CMP" value={cmp} onChange={setCmp} options={[["", "All"], ...cmps.map((c) => [c, c] as [string, string])]} />
        <Select label="Status" value={st} onChange={setSt} options={[["", "Any"], ...STATUS_ORDER.map((s) => [s, STATUS[s].label] as [string, string]), ["not-scanned", "Not scanned"]]} />
        <Select label="in" value={stJ} onChange={setStJ} options={[["", "any jurisdiction"], ...meta.jurisdictions.map((j) => [j.id, j.id] as [string, string])]} />
        <OnlineSelect value={online} onChange={setOnline} all={pg.data?.facets.all} offline={pg.data?.facets.offline} />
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
      <p className="mt-3 text-xs text-zinc-500">High / Medium count {COUNT_MODE === "confirmed" ? "confirmed compliance findings" : "findings"} in scored jurisdictions only ({meta.jurisdictions.filter((j) => j.regime !== "reference").map((j) => j.id).join(", ")}).</p>
    </Card>
  );
}

