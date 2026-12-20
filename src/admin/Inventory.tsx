import { useEffect, useState } from "react";
import { Download, Play, Upload } from "lucide-react";
import { type Site, type Health, type Meta, type PageOf } from "../shared/types";
import { api, fmtDate, useDebounced, useLoad } from "../shared/api";
import { useUrlState } from "../shared/url";
import { OnlineSelect, HealthBadge, Card } from "../shared/ui";
import { useServerList } from "../shared/list";
import { useStart } from "../shell/start";
export function ImportView({ meta }: { meta: Meta }) {
  const [listQ, setListQ] = useUrlState("q");
  const [listOnline, setListOnline] = useUrlState("online", "online");
  const start = useStart();
  const sites = useServerList<PageOf<Site & { health?: Health }> & { all: number; facets: { all: number; offline: number } }>("sitelist", "/api/sites", { q: useDebounced(listQ), online: listOnline });
  const [csv, setCsv] = useState("");
  const [fileName, setFileName] = useState("");
  const [mode, setMode] = useState<"merge" | "replace">("merge");
  const [preview, setPreview] = useState<any>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const send = async (dryRun: boolean) => {
    setMsg(null); setBusy(true);
    try {
      const r = await api<any>(`/api/import?mode=${mode}${dryRun ? "&dryRun=1" : ""}`, { method: "POST", headers: { "content-type": "text/csv" }, body: csv });
      setPreview(r);
      if (!dryRun) { setMsg(`Saved. The list now has ${r.plan.sites.length} site(s).`); sites.reload(); }
    } catch (e: any) { setMsg(e.message); setPreview(null); }
    finally { setBusy(false); }
  };
  const pick = async (f?: File) => { if (!f) return; setFileName(f.name); setCsv(await f.text()); setPreview(null); setMsg(null); };
  // Preview again when the mode changes, so the numbers match what Save will do.
  useEffect(() => { if (csv && preview && !preview.saved) send(true); }, [mode]);
  const r = preview?.report;
  const p = preview?.plan;
  const List = ({ label, items }: { label: string; items: string[] }) => items.length === 0 ? null : (
    <details className="text-sm"><summary className="cursor-pointer">{label} ({items.length})</summary>
      <ul className="ml-4 mt-1 max-h-48 overflow-auto text-xs text-zinc-600">{items.map((x) => <li key={x}>{x}</li>)}</ul></details>
  );
  return (
    <div className="space-y-4">
      <Card title="Import sites from a CSV" right={<span className="flex gap-3 text-xs"><a href="/api/import/template.csv" className="inline-flex items-center gap-1 text-sky-700"><Download size={12} /> Template</a><a href="/api/sites.csv" className="inline-flex items-center gap-1 text-sky-700"><Download size={12} /> Current list (CSV)</a></span>}>
        <p className="mb-3 text-sm text-zinc-700">A CSV with a header row. Only <code>url</code> (or <code>Domain</code>) is required. Optional columns: <code>organization</code>, <code>owners</code>, <code>environment</code>, <code>trimble_owned</code>, <code>seed_paths</code>, <code>max_pages</code>, <code>reject_selector</code>, <code>accept_selector</code>, and <code>include</code> (rows marked <code>no</code> are skipped). Domain-inventory exports (registrar or DNS tab) are recognised and converted. Scan results are always kept.</p>
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => { e.preventDefault(); pick(e.dataTransfer.files?.[0]); }}
          className="mb-3 flex flex-wrap items-center gap-3 rounded border border-dashed border-zinc-300 bg-zinc-50 p-3">
          <label className="inline-flex cursor-pointer items-center gap-1 rounded border border-zinc-300 bg-white px-3 py-1.5 text-sm"><Upload size={14} /> Choose CSV file
            <input type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
          </label>
          <span className="text-sm text-zinc-600">{fileName ? `${fileName} · ${csv.split(/\r?\n/).filter(Boolean).length - 1} row(s)` : "or drop a file here, or paste below"}</span>
        </div>
        <fieldset className="mb-3 flex flex-wrap gap-x-6 gap-y-1 text-sm">
          <legend className="sr-only">Import mode</legend>
          <label className="flex items-center gap-1.5"><input type="radio" name="mode" checked={mode === "merge"} onChange={() => setMode("merge")} /> Add to the list and update listed sites <span className="text-xs text-zinc-500">(blank cells keep current values)</span></label>
          <label className="flex items-center gap-1.5"><input type="radio" name="mode" checked={mode === "replace"} onChange={() => setMode("replace")} /> Replace the whole list <span className="text-xs text-zinc-500">(sites not in the file are removed)</span></label>
        </fieldset>
        <div className="mb-2 flex items-center gap-2">
          <button onClick={() => send(true)} disabled={!csv || busy} className="rounded border border-zinc-300 bg-white px-3 py-1.5 text-sm disabled:opacity-40">Preview changes</button>
          <button onClick={() => send(false)} disabled={!csv || busy || !preview || preview.saved} title={!preview ? "Preview first" : undefined}
            className="rounded bg-zinc-900 px-3 py-1.5 text-sm text-white disabled:opacity-40">{mode === "replace" ? "Replace list" : "Add and update"}</button>
          {msg && <span className="text-sm text-zinc-700">{msg}</span>}
        </div>
        <textarea className="h-32 w-full rounded border border-zinc-300 p-2 font-mono text-xs" placeholder={"url,organization,owners\nhttps://www.example.com/,Marketing,Jane Doe"} value={csv}
          onChange={(e) => { setCsv(e.target.value); setPreview(null); }} />
      </Card>
      {r && p && (
        <Card title={preview.saved ? "Imported" : "Preview: nothing saved yet"}>
          {preview.converted && <p className="mb-2 rounded bg-sky-50 p-2 text-sm text-sky-900">Converted a domain-inventory {preview.converted.kind === "dns" ? "DNS" : "registrar"} export: {preview.converted.included} of {preview.converted.candidates} host(s) kept; {preview.converted.skippedRecords} record(s) that aren't websites skipped. Hosts weren't checked for being live: for that, run <code>npm run inventory -- &lt;file&gt; --probe</code>.</p>}
          <div className="mb-2 flex flex-wrap gap-4 text-sm">
            <span><b className="tabular-nums">{p.added.length}</b> new</span>
            <span><b className="tabular-nums">{p.updated.length}</b> updated</span>
            <span><b className="tabular-nums">{p.unchanged}</b> unchanged</span>
            {p.mode === "replace" && <span className={p.removed.length ? "text-[#a12324]" : ""}><b className="tabular-nums">{p.removed.length}</b> removed</span>}
            <span className="text-zinc-500">→ {p.sites.length} site(s) in the list</span>
            {preview.saved && p.added.length > 0 && (
              <button type="button" disabled={!start.can.scan} title={start.can.why} onClick={() => start.open({ kind: "scan", scope: "new" })}
                className="ml-auto inline-flex items-center gap-1 rounded bg-zinc-900 px-3 py-1.5 text-sm text-white disabled:opacity-40"><Play size={14} /> Scan the {p.added.length} new site{p.added.length === 1 ? "" : "s"}</button>
            )}
          </div>
          <div className="space-y-1">
            <List label="New" items={p.added} />
            <List label="Updated" items={p.updated.map((u: any) => `${u.url}: ${u.fields.join(", ")}`)} />
            <List label="Removed from the list" items={p.removed} />
          </div>
          <ul className="mt-3 space-y-1 border-t border-zinc-100 pt-2 text-xs text-zinc-600">
            <li>{r.totalRows} row(s) read{r.excluded ? ` · ${r.excluded} marked include = no` : ""}{r.skippedEmpty ? ` · ${r.skippedEmpty} empty` : ""}{r.duplicates.length ? ` · ${r.duplicates.length} duplicate(s) merged` : ""}</li>
            <li>Columns: {Object.entries(r.mapping).map(([k, v]) => `${k} → ${v}`).join(", ")}</li>
            {r.removed.length > 0 && <li>On the removed list (skipped): {r.removed.map((d: any) => d.url).join(", ")}</li>}
            {r.held.length > 0 && <li>Held, not scanned (not Trimble-owned): {r.held.map((d: any) => d.url).join(", ")}</li>}
            {r.wwwPairs.filter((x: any) => x.conflict).map((x: any) => <li key={x.www} className="text-[#7a5200]">⚠ {x.apex} ↔ {x.www}: {x.conflict}</li>)}
            {r.invalid.length > 0 && <li className="text-[#a12324]">Invalid: {r.invalid.map((x: any) => `row ${x.row} “${x.value}”`).join(", ")}</li>}
          </ul>
        </Card>
      )}
      <Card title={`Current list (${sites.data && sites.data.total !== sites.data.all ? `${sites.data.total} of ` : ""}${sites.data?.all ?? 0})`}
        right={<span className="flex items-center gap-3">
          <OnlineSelect value={listOnline} onChange={setListOnline} all={sites.data?.facets.all} offline={sites.data?.facets.offline} />
          <input value={listQ} onChange={(e) => setListQ(e.target.value)} placeholder="Search URL, organization, owner…" aria-label="Search the list"
            className="w-64 rounded border border-zinc-300 px-2 py-1 text-xs" /></span>}>
        <div id={sites.anchor} className={sites.stale ? "opacity-60" : ""}>{sites.pager}
        <table className="w-full text-sm">
          <thead className="bg-zinc-50 text-left text-xs text-zinc-600"><tr><th className="px-2 py-1.5">URL</th><th className="px-2">Organization</th><th className="px-2">Owners</th><th className="px-2">Env</th><th className="px-2">Notes</th></tr></thead>
          <tbody>
            {sites.rows.map((s) => (
              <tr key={s.id} className="border-b border-zinc-100">
                <td className="px-2 py-1"><span className="flex flex-wrap items-center gap-1.5"><a href={`#/site/${s.id}`} className="text-sky-700">{s.url}</a> <HealthBadge h={s.health} rules={meta.settings.dead} /></span></td><td className="px-2">{s.businessUnit}</td>
                <td className="px-2 text-xs">{s.ownerNames.join(", ")}</td><td className="px-2 text-xs">{s.environment}</td>
                <td className="px-2 text-xs text-zinc-500">{[s.pairedWith && `paired with ${s.pairedWith}`, s.excludePaths.length && `excludes ${s.excludePaths.join(", ")}`, s.archivedOrg && "archived org", !s.trimbleOwned && "not Trimble-owned (held)"].filter(Boolean).join(" · ")}</td>
              </tr>
            ))}
            {sites.data && sites.data.total === 0 && <tr><td colSpan={5} className="px-2 py-3 text-zinc-500">{listQ || (listOnline !== "all" && sites.data.all) ? "No sites match." : "The list is empty."}</td></tr>}
          </tbody>
        </table>
        {sites.bottomPager}</div>
      </Card>
      <ImportHistory key={msg ?? ""} />
    </div>
  );
}


interface ImportEntry { at: string; source: "file" | "onetrust"; mode: string; added: number; updated: number; removed: number; by?: string; note?: string; sites?: string[] }

/** Changes to the site list, newest first: CSV imports, and websites added from OneTrust (tagged new). */
function ImportHistory() {
  const h = useLoad<{ entries: ImportEntry[] }>("/api/imports");
  if (!h.data?.entries.length) return null;
  return (
    <Card title="Import history">
      <table className="w-full text-sm" data-testid="import-history">
        <thead className="border-b border-zinc-200 bg-zinc-50"><tr>{["When", "From", "Added", "Updated", "Removed", "By", ""].map((x) => <th key={x} className="px-2 py-1.5 text-left text-xs font-semibold text-zinc-600">{x}</th>)}</tr></thead>
        <tbody>{h.data.entries.map((e, i) => <tr key={i} className="border-b border-zinc-100">
          <td className="px-2 py-1.5 text-xs whitespace-nowrap">{fmtDate(e.at)}</td>
          <td className="px-2 py-1.5 text-xs">{e.source === "onetrust" ? "OneTrust website list (added sites are tagged new)" : `File (${e.mode})`}</td>
          <td className="px-2 py-1.5 text-xs tabular-nums">{e.added}</td>
          <td className="px-2 py-1.5 text-xs tabular-nums">{e.updated}</td>
          <td className="px-2 py-1.5 text-xs tabular-nums">{e.removed}</td>
          <td className="px-2 py-1.5 text-xs">{e.by ?? ""}</td>
          <td className="px-2 py-1.5 text-xs text-zinc-500">{e.note ?? ""}{e.sites?.length ? ` ${e.sites.slice(0, 5).join(", ")}${e.sites.length > 5 ? ` +${e.sites.length - 5}` : ""}` : ""}</td>
        </tr>)}</tbody>
      </table>
    </Card>
  );
}
