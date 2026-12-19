import { useState } from "react";
import { ChevronDown, ChevronRight, Download } from "lucide-react";
import { type Confidence, type Severity, type Meta, type PageOf, type ListParams } from "../shared/types";
import { useLoad } from "../shared/api";
import { useUrlState } from "../shared/url";
import { COUNT_MODE, CONFIDENCE, cookieHref, SEV_ORDER, SevBadge, Card, Select } from "../shared/ui";
import { useServerList, ShowMore } from "../shared/list";
// ------------------------------------------------------------------ issues

export interface IssueGroup { id: string; sites: number; findings: number; isCookie: boolean; sev: number; subjects: number; names: number }
export interface IssueSubject { subject: string; sites: number; cookiePattern?: string; names: string[]; patterns: string[]; platform?: string;
  where: { siteId: string; siteUrl: string; jurisdiction: string; severity: Severity; confidence: Confidence; names: string[] }[] }

export function IssuesView({ meta, initial }: { meta: Meta; initial?: string }) {
  const scoredIds = meta.jurisdictions.filter((j) => j.regime !== "reference").map((j) => j.id);
  const [jf, setJf] = useUrlState("in", "scored");
  const [sev, setSev] = useUrlState("sev");
  const [bu, setBu] = useUrlState("org");
  const [info, setInfo] = useUrlState("info");
  const showInfo = info === "1";
  const setShowInfo = (v: boolean) => setInfo(v ? "1" : "");
  const [conf, setConf] = useUrlState("conf", COUNT_MODE === "confirmed" ? "counted" : "");
  const [open, setOpen] = useState<string | null>(initial ?? null);
  const [cg, setCgState] = useState<"pattern" | "platform" | "name">(() => (localStorage.getItem("cookieGrouping") as "pattern" | "platform" | "name" | null) ?? "pattern");
  const setCg = (v: string) => { localStorage.setItem("cookieGrouping", v); setCgState(v as typeof cg); };
  // The filters go to the server; it answers one line per check, and the rows under a check page by page.
  const params: ListParams = { jf, sev, bu, conf, info: showInfo, cg };
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== "" && v !== false).map(([k, v]) => [k, v === true ? "1" : String(v)]));
  const res = useLoad<{ rows: IssueGroup[]; facets: { organizations: string[] } }>(`/api/issues?${qs}`);
  if (!res.data) return <p className="text-sm text-zinc-500">{res.error ?? "Loading…"}</p>;
  const bus = res.data.facets.organizations;
  const sorted = res.data.rows;
  return (
    <Card title="Issues by check" right={<a href="/api/export/findings.csv" className="inline-flex items-center gap-1 text-xs text-sky-700"><Download size={12} /> Export all findings (CSV)</a>}>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <Select label="Jurisdiction" value={jf} onChange={setJf} options={[["scored", `Scored (${scoredIds.join(", ")})`], ["", "All"], ...meta.jurisdictions.map((j) => [j.id, j.id] as [string, string])]} />
        <Select label="Severity" value={sev} onChange={setSev} options={[["", "All"], ...SEV_ORDER.map((s) => [s, s] as [string, string])]} />
        <Select label="Confidence" value={conf} onChange={setConf} options={[["", "All"], ["counted", "Counts when confirmed only"], ["confirmed", "Confirmed"], ["likely", "Likely"], ["check", "Check by hand"]]} />
        <Select label="Organization" value={bu} onChange={setBu} options={[["", "All"], ...bus.map((b) => [b, b] as [string, string])]} />
        <Select label="Group cookies by" value={cg} onChange={setCg} options={[["pattern", "Similar names"], ["platform", "Platform"], ["name", "Exact name"]]} />
        <label className="flex items-center gap-1 text-xs text-zinc-600"><input type="checkbox" checked={showInfo} onChange={(e) => setShowInfo(e.target.checked)} /> Include scan status (blocked, not live)</label>
      </div>
      {sorted.length === 0 && <p className="text-sm text-zinc-500">No findings match.</p>}
      <div className={`divide-y divide-zinc-100 ${res.loadedUrl !== `/api/issues?${qs}` ? "opacity-60" : ""}`}>
        {sorted.map((g) => (
          <div key={g.id} className="py-2">
            <button className="flex w-full items-center gap-2 text-left" onClick={() => setOpen(open === g.id ? null : g.id)}>
              {open === g.id ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <SevBadge s={meta.checks[g.id]?.severity ?? "info"} />
              <span className="font-medium">{meta.checks[g.id]?.title ?? g.id}</span>
              <span className="ml-auto text-sm tabular-nums text-zinc-700">{g.sites} site{g.sites === 1 ? "" : "s"} · {g.findings} finding{g.findings === 1 ? "" : "s"}{g.isCookie && g.subjects !== g.names ? ` · ${g.subjects} group${g.subjects === 1 ? "" : "s"} of ${g.names} cookie names` : ""}</span>
            </button>
            {open === g.id && (
              <div className="ml-6 mt-2">
                <p className="mb-2 text-xs text-zinc-500">{meta.checks[g.id]?.help}</p>
                <IssueSubjects meta={meta} id={g.id} isCookie={g.isCookie} cg={cg} params={params} />
              </div>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}

export function IssueSubjects({ meta, id, isCookie, cg, params }: { meta: Meta; id: string; isCookie: boolean; cg: "pattern" | "platform" | "name"; params: ListParams }) {
  const pg = useServerList<PageOf<IssueSubject>>("issue-rows", `/api/issues/${encodeURIComponent(id)}`, params, { defaultSize: 25 });
  if (!pg.data) return <p className="text-xs text-zinc-500">{pg.error ?? "Loading…"}</p>;
  return (
    <div id={pg.anchor} className={pg.stale ? "opacity-60" : ""}>
      {pg.pager}
      <table className="w-full text-xs">
        <thead className="bg-zinc-50 text-left text-zinc-600"><tr><th className="px-2 py-1">{isCookie ? (cg === "platform" ? "Platform" : cg === "pattern" ? "Cookie (similar names)" : "Cookie") : "Subject"}</th><th className="px-2">Sites</th><th className="px-2">Where</th></tr></thead>
        <tbody>
          {pg.rows.map((r) => (
            <tr key={r.subject} className="border-b border-zinc-100 align-top">
              <td className="px-2 py-1">
                {r.cookiePattern ? (
                  <>
                    {cg === "platform"
                      ? <div className="font-medium">{r.subject}</div>
                      : <a href={cookieHref(cg === "pattern" ? r.subject : r.cookiePattern)} className="font-mono text-sky-700 hover:underline" title="Open in the Cookies list">{r.subject}</a>}
                    {cg !== "platform" && r.platform && <div className="text-zinc-500">{r.platform}</div>}
                    {cg === "platform" && <div className="mt-0.5 flex flex-wrap gap-x-2">{r.patterns.map((p) => <a key={p} href={cookieHref(p)} className="font-mono text-sky-700 hover:underline">{p}</a>)}</div>}
                    {cg !== "name" && r.names.length > 1 && (
                      <details className="text-zinc-500"><summary className="cursor-pointer">{r.names.length} names</summary>
                        <div className="font-mono">{r.names.slice(0, 30).join(", ")}{r.names.length > 30 ? ` and ${r.names.length - 30} more` : ""}</div></details>
                    )}
                  </>
                ) : <span className="font-mono">{r.subject}</span>}
              </td>
              <td className="px-2 tabular-nums">{r.sites}</td>
              <td className="px-2"><ShowMore items={r.where} render={(w) => {
                const extra = [w.jurisdiction, w.severity !== meta.checks[id]?.severity ? w.severity : "", w.confidence !== "confirmed" ? CONFIDENCE[w.confidence]?.label.toLowerCase() ?? w.confidence : "",
                  w.names.length > 1 ? `${w.names.length} names` : ""].filter(Boolean).join(", ");
                return <a key={`${w.siteId}|${w.jurisdiction}`} href={`#/site/${w.siteId}/${w.jurisdiction}`} title={r.cookiePattern ? w.names.join(", ") : undefined} className="mr-2 inline-block text-sky-700">{w.siteUrl.replace(/^https?:\/\//, "")} <span className="text-zinc-500">({extra})</span></a>;
              }} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      {pg.bottomPager}
    </div>
  );
}

