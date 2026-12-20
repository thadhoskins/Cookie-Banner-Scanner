import { Fragment, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Download, Globe, RefreshCw } from "lucide-react";
import { type Health, type Meta, type Hop, type HealthRulesT, type PageOf } from "../shared/types";
import { post, useDebounced, fmtDate } from "../shared/api";
import { useUrlState, useUrlList, useUrlSort, clearQuery } from "../shared/url";
import { RedirectChain, isOffline, HealthBadge, Card, Th, Select } from "../shared/ui";
import { useServerList, Paged } from "../shared/list";
import { type Verdict, VERDICT, VERDICT_ORDER, healthNow } from "../shared/reach";
import { type StartPreset, useStart } from "../shell/start";
import { useActivity } from "../shell/activity";
// ------------------------------------------------------------------ unreachable sites

export type ReachGroup = "list" | "dead" | "offline" | "blocked" | "other";
export interface ReachLocation { redirects?: Hop[]; jurisdiction: string; reachable: boolean; tags: string[]; reason?: string; status?: number; finalUrl?: string; finishedAt: string; runId: string }
export interface ReachRow { health?: Health & { failedTotal?: number; recorded?: number }; key: string; source: "scan" | "list" | "inventory"; siteId?: string; url: string; host: string; name: string; organization: string; owners: string[]; tags: string[]; groups: ReachGroup[]; reason: string; locations: ReachLocation[]; lastChecked?: string; row?: number }
export interface ReachReport { rows: ReachRow[]; notScanned: number; listSize: number; tags: Record<string, { label: string; group: ReachGroup; help: string }>; groups: Record<ReachGroup, { label: string; help: string }> }
export const GROUP_CLS: Record<ReachGroup, string> = {
  list: "bg-violet-50 text-violet-800 ring-violet-200",
  dead: "bg-[#dc3c3d]/10 text-[#a12324] ring-[#dc3c3d]/30",
  offline: "bg-[#fbb315]/15 text-[#7a5200] ring-[#fbb315]/50",
  blocked: "bg-sky-50 text-sky-800 ring-sky-200",
  other: "bg-zinc-100 text-zinc-700 ring-zinc-300",
};
export const GROUP_ORDER: ReachGroup[] = ["dead", "offline", "blocked", "list", "other"];
export const SOURCE_LABEL: Record<ReachRow["source"], string> = { scan: "Scan", list: "Site list", inventory: "Inventory check" };

export function TagChip({ tag, info, on, count, onClick }: { tag: string; info: ReachReport["tags"][string]; on?: boolean; count?: number; onClick?: () => void }) {
  const cls = `inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs ring-1 whitespace-nowrap ${GROUP_CLS[info.group]} ${on ? "ring-2 ring-zinc-900 font-medium" : ""}`;
  return onClick
    ? <button type="button" onClick={(e) => { e.stopPropagation(); onClick(); }} aria-pressed={on} title={info.help} className={cls}>{info.label}{count !== undefined && <span className="tabular-nums opacity-70">{count}</span>}</button>
    : <span title={info.help} className={cls}>{info.label}</span>;
}


/** The reachability check: on its own, for the offline list, the dead list, everything, or a pasted list. */
export function ReachabilityChecks({ meta, onFinished }: { meta: Meta; onFinished: () => void }) {
  // The job and the counts come from Activity, which follows the check while it runs.
  const activity = useActivity();
  const start = useStart();
  const job = activity.check;
  const counts = activity.counts;
  const [show, setShow] = useState<"" | Verdict | "changed">("");
  // Collapsed or open, remembered across visits.
  const [open, setOpen] = useState(() => localStorage.getItem("reachChecksOpen") !== "0");
  const toggle = () => setOpen((o) => { localStorage.setItem("reachChecksOpen", o ? "0" : "1"); return !o; });
  const running = job?.state === "running";
  // When a check finishes, the list below is loaded again.
  const was = useRef(running);
  useEffect(() => { if (was.current && !running) { onFinished(); setShow(""); } was.current = running; }, [running]);
  const rules = meta.settings.dead ?? { failures: 3 };
  const can = start.can.check && !running;
  const open_ = (p: StartPreset) => start.open({ kind: "check", ...p });
  const byVerdict = job ? job.rows.reduce<Partial<Record<Verdict, number>>>((m, r) => ((m[r.verdict] = (m[r.verdict] ?? 0) + 1), m), {}) : {};
  const changed = job ? job.rows.filter((r) => r.change).length : 0;
  const rows = job ? job.rows.filter((r) => !show || (show === "changed" ? !!r.change : r.verdict === show)) : [];
  const btn = "inline-flex items-center gap-1 rounded border border-zinc-300 bg-white px-3 py-1.5 text-sm hover:bg-zinc-50 disabled:opacity-40";
  const chip = (k: "" | Verdict | "changed", label: string, n: number, cls = "") => (
    <button key={k || "all"} type="button" onClick={() => setShow(k)} aria-pressed={show === k}
      className={`rounded px-1.5 py-0.5 ${show === k ? "bg-zinc-200" : "hover:bg-zinc-100"} ${cls}`}>{label}: {n}</button>
  );
  const summary = job && (
    <span className="flex flex-wrap items-center gap-x-3 text-xs">
      <span className="text-zinc-600">{running ? `Checking ${job.label}: ${job.rows.length} of ${job.total}…` : `Last check (${job.label}): ${job.state}, ${fmtDate(job.finishedAt ?? job.startedAt)}`}</span>
      {VERDICT_ORDER.filter((v) => byVerdict[v]).map((v) => <span key={v} className={VERDICT[v].cls}>{VERDICT[v].label}: {byVerdict[v]}</span>)}
    </span>
  );
  return (
    <section className="rounded-lg border border-zinc-200 bg-white">
      <header className={open ? "border-b border-zinc-100" : ""}>
        <button type="button" onClick={toggle} aria-expanded={open} aria-controls="reach-checks-body"
          className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-left hover:bg-zinc-50">
          {open ? <ChevronDown size={14} aria-hidden className="text-zinc-500" /> : <ChevronRight size={14} aria-hidden className="text-zinc-500" />}
          <h2 className="text-sm font-semibold text-zinc-800">Reachability check</h2>
          {!open && (summary ?? <span className="text-xs text-zinc-500">Is a site live, redirected, blocked or down? Check offline sites ({counts?.offline ?? "…"}), dead sites, everything, or a list</span>)}
          <span className="ml-auto text-xs text-sky-700">{open ? "Collapse" : "Expand"}</span>
        </button>
        {!open && running && <div className="h-1 bg-zinc-100"><div className="h-full bg-sky-600" style={{ width: `${(100 * job!.rows.length) / Math.max(1, job!.total)}%` }} /></div>}
      </header>
      {open && <div id="reach-checks-body" className="space-y-3 p-4">
        <p className="text-xs text-zinc-600">
          One plain request to each site, then a browser load of the start page{meta.cloud ? " (in the cloud the hub sends the plain request; offline sites it can't settle are confirmed by a scan from the home scanner)" : ""}.
          Results count toward site health: down counts a failure, and so does redirected (the start page goes to another site and the host has no pages of its own, so there is nothing to assess); live and blocked count as working and bring an offline or dead site back. A site whose start page redirects but that still serves pages of its own is live.
          A site is offline after {meta.settings.dead?.offline ?? 3} failures in a row and dead at {rules.failures} failures in a row.
          Scans can run the same check first (the "Check reachability first" box). Checks start from Start › Reachability check, or the buttons below.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={btn} disabled={!can || counts?.offline === 0} onClick={() => open_({ scope: "offline" })}
            title="Every offline site (dead included): has anything come back?"><RefreshCw size={14} /> Check offline sites ({counts?.offline ?? "…"})…</button>
          <button type="button" className={btn} disabled={!can || counts?.dead === 0} onClick={() => open_({ scope: "dead" })}
            title="Only the sites marked dead."><RefreshCw size={14} /> Check dead sites ({counts?.dead ?? "…"})…</button>
          <button type="button" className={btn} disabled={!can || counts?.all === 0} onClick={() => open_({ scope: "all" })}
            title="Every company-owned site in the list."><Globe size={14} /> Check all sites ({counts?.all ?? "…"})…</button>
          <button type="button" className={btn} disabled={!can} onClick={() => open_({ scope: "list" })}
            title="Addresses or host names; sites not in the site list are checked but not recorded."><Globe size={14} /> Check a list…</button>
          {running && <button type="button" className="text-xs text-sky-700" onClick={() => post("/api/reachability/check/cancel").then(activity.refresh)}>Stop</button>}
        </div>
        {job && (
          <div className="rounded bg-zinc-50 p-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-medium">Check of {job.label}: {running ? `${job.rows.length} of ${job.total}…` : `${job.state}, ${job.rows.length} of ${job.total}`}</span>
              <span className="text-zinc-500">{fmtDate(job.finishedAt ?? job.startedAt)}</span>
              {chip("", "All", job.rows.length)}
              {VERDICT_ORDER.filter((v) => byVerdict[v]).map((v) => chip(v, VERDICT[v].label, byVerdict[v]!, VERDICT[v].cls))}
              {changed > 0 && chip("changed", "Changed", changed)}
            </div>
            {running && <div className="mt-1.5 h-1.5 overflow-hidden rounded bg-zinc-200"><div className="h-full bg-sky-600" style={{ width: `${(100 * job.rows.length) / Math.max(1, job.total)}%` }} /></div>}
            {job.error && <p className="mt-1 text-[#a12324]">{job.error}</p>}
            {!!job.unknown?.length && <p className="mt-1 text-[#7a5200]">Not checked (not in the list and not an address): {job.unknown.join(", ")}</p>}
            {job.runIds && <p className="mt-1 text-zinc-700">{job.confirming} offline site(s) the plain request couldn't settle are being confirmed by a scan from the home scanner ({job.runIds.join(", ")}). Sites that work are brought back when the results arrive; see <a className="text-sky-700" href="#/runs">Scans</a>.</p>}
            {rows.length > 0 && <Paged items={rows} k="checkrows">{(page) => (
              <table className="mt-2 w-full">
                <thead className="text-left text-zinc-500"><tr><th className="pr-3 font-normal">Site</th><th className="pr-3 font-normal">Result</th><th className="pr-3 font-normal">Detail</th><th className="pr-3 font-normal">Status now</th><th className="font-normal">Change</th></tr></thead>
                <tbody>
                  {page.map((r) => (
                    <tr key={r.siteId} className="align-top">
                      <td className="py-0.5 pr-3">{r.inList ? <a className="text-sky-700" href={`#/site/${r.siteId}`}>{r.url}</a> : r.url}</td>
                      <td className={`pr-3 whitespace-nowrap font-medium ${VERDICT[r.verdict].cls}`} title={VERDICT[r.verdict].help}>{VERDICT[r.verdict].label}{r.confirmed ? "" : <span className="font-normal text-zinc-500" title="Decided by the plain request alone, without a browser load."> (unconfirmed)</span>}</td>
                      <td className="pr-3 text-zinc-600">{r.detail}</td>
                      <td className="pr-3 whitespace-nowrap text-zinc-700">{healthNow(r)}</td>
                      <td className="text-zinc-700">{r.change ?? ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}</Paged>}
          </div>
        )}
      </div>}
    </section>
  );
}

export const healthText = (h?: Health, rules?: HealthRulesT) =>
  !h || h.state === "active" ? "Active" : h.state === "dead" ? `Dead since ${fmtDate(h.deadSince)}${h.deadBy === "manual" ? " (by hand)" : ""}` : `${isOffline(h, rules) ? "Offline · " : ""}Failing ${h.failures} of ${rules?.failures ?? 3}`;

/** Failed scans and checks: in a row (what marks a site offline and dead), and among the recent ones. */
export function FailedScans({ h, rules }: { h?: Health & { failedTotal?: number; recorded?: number }; rules?: HealthRulesT }) {
  const n = h?.failures ?? 0;
  const limit = rules?.failures ?? 3;
  const cls = h?.state === "dead" ? "text-zinc-800" : n >= (rules?.offline ?? 3) ? "text-[#a12324]" : n > 0 ? "text-[#7a5200]" : "text-zinc-500";
  return (
    <span title={`${n} failed scan(s) or check(s) in a row since the last success. Offline at ${rules?.offline ?? 3}, dead at ${limit}.${h?.recorded ? ` ${h.failedTotal ?? 0} of the last ${h.recorded} scans and checks failed.` : ""}`}>
      <span className={`font-semibold tabular-nums ${cls}`}>{n}</span> <span className="text-zinc-500">in a row</span>
      {!!h?.recorded && <div className="mt-0.5 text-[11px] text-zinc-500">{h.failedTotal ?? 0} of last {h.recorded}</div>}
    </span>
  );
}

export function UnreachableView({ meta, go }: { meta: Meta; go: (to: string) => void }) {
  const [hs, setHs] = useUrlState<"" | "active" | "failing" | "dead">("status");
  const [q, setQ] = useUrlState("q");
  const [tags, setTags] = useUrlList("tags");
  const [match, setMatch] = useUrlState<"any" | "all">("match", "any");
  const [group, setGroup] = useUrlState<ReachGroup | "">("group");
  const [org, setOrg] = useUrlState("org");
  const [loc, setLoc] = useUrlState("in");
  const [src, setSrc] = useUrlState("found");
  const [sort, setSort] = useUrlSort(["group", 1]);
  const qd = useDebounced(q);
  const res = useServerList<PageOf<ReachRow> & Omit<ReachReport, "rows"> & { facets: { all: number; dead: number; organizations: string[]; tagCounts: Record<string, number>; groupCounts: Record<string, number> } }>(
    "unreachable", "/api/unreachable", { q: qd, tags: tags.join(","), match: tags.length > 1 ? match : "", group, org, loc, src, hs, sort: sort[0], dir: sort[1] });
  const pg = res;
  const T = res.data?.tags ?? {};
  const F = res.data?.facets;
  const orgs = F?.organizations ?? [];
  const toggle = (t: string) => setTags((x) => (x.includes(t) ? x.filter((y) => y !== t) : [...x, t]));
  const clear = clearQuery;

  if (!res.data) return <p className="text-sm text-zinc-500">{res.error ?? "Loading…"}</p>;
  const { groups } = res.data;
  // How many listed rows carry each tag (whatever the other filters).
  const tagCount = (t: string) => F!.tagCounts[t] ?? 0;
  const usedTags = Object.keys(T).filter((t) => tagCount(t) > 0);
  const filtering = !!(q || tags.length || group || org || loc || src || hs);
  return (
    <div className="space-y-4">
      <ReachabilityChecks meta={meta} onFinished={res.reload} />
      <div className="grid gap-3 sm:grid-cols-5">
        {GROUP_ORDER.map((g) => {
          const n = F!.groupCounts[g] ?? 0;
          return (
            <button key={g} type="button" onClick={() => setGroup(group === g ? "" : g)} aria-pressed={group === g} title={groups[g].help}
              className={`rounded-lg border bg-white p-3 text-left ${group === g ? "border-zinc-900 ring-1 ring-zinc-900" : "border-zinc-200 hover:border-zinc-400"}`}>
              <div className="text-xs text-zinc-500">{groups[g].label}</div>
              <div className="text-2xl font-semibold tabular-nums">{n}</div>
            </button>
          );
        })}
      </div>
      <Card title={`Unreachable sites and list rows (${res.data.total} of ${F!.all})`}
        right={<a href="/api/export/unreachable.csv" className="inline-flex items-center gap-1 text-xs text-sky-700"><Download size={12} /> Export CSV</a>}>
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <input type="search" className="w-72 rounded border border-zinc-300 px-2 py-1 text-sm" placeholder="Search URL, name, organization, owner, reason" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search" />
          <Select label="Organization" value={org} onChange={setOrg} options={[["", "All"], ...orgs.map((o) => [o, o] as [string, string])]} />
          <Select label="Failed in" value={loc} onChange={setLoc} options={[["", "Any location"], ...meta.jurisdictions.map((j) => [j.id, j.id] as [string, string])]} />
          <Select label="Found by" value={src} onChange={setSrc} options={[["", "Anything"], ["scan", "Scan"], ["list", "Site list"], ["inventory", "Inventory check"]]} />
          <Select label="Status" value={hs} onChange={(v) => setHs(v as typeof hs)} options={[["", "Any"], ["dead", "Dead"], ["failing", "Failing"], ["active", "Active"]]} />
          {filtering && <button type="button" onClick={clear} className="text-xs text-sky-700">Clear filters</button>}
        </div>
        <div className="mb-3 flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-xs text-zinc-600">Tags</span>
          {usedTags.length === 0 && <span className="text-xs text-zinc-400">none</span>}
          {usedTags.map((t) => <TagChip key={t} tag={t} info={T[t]} on={tags.includes(t)} count={tagCount(t)} onClick={() => toggle(t)} />)}
          {tags.length > 1 && (
            <span role="group" aria-label="Tag match" className="ml-2 inline-flex overflow-hidden rounded border border-zinc-300 text-xs">
              {(["any", "all"] as const).map((m) => <button key={m} type="button" onClick={() => setMatch(m)} aria-pressed={match === m}
                className={`px-2 py-0.5 ${match === m ? "bg-zinc-900 text-white" : "bg-white text-zinc-600"}`}>{m === "any" ? "Any tag" : "All tags"}</button>)}
            </span>
          )}
        </div>
        {F!.all === 0 ? (
          <p className="text-sm text-zinc-500">Nothing unreachable{res.data.notScanned ? " among the scanned sites" : ""}.</p>
        ) : (
          <div id={pg.anchor} className={`overflow-x-auto ${pg.stale ? "opacity-60" : ""}`}>
            {pg.pager}
            <table className="w-full text-sm">
              <thead className="border-b border-zinc-200 bg-zinc-50">
                <tr>
                  <Th label="Site" k="site" sort={sort} setSort={setSort} />
                  <Th label="Organization" k="org" sort={sort} setSort={setSort} />
                  <Th label="Status" k="health" sort={sort} setSort={setSort} />
                  <Th label="Failed scans" k="failures" sort={sort} setSort={setSort} />
                  <Th label="Tags" k="group" sort={sort} setSort={setSort} />
                  <th className="px-3 py-2 text-left text-xs font-semibold text-zinc-600">By location</th>
                  <th className="px-3 py-2 text-left text-xs font-semibold text-zinc-600">Details</th>
                  <Th label="Last checked" k="last" sort={sort} setSort={setSort} />
                </tr>
              </thead>
              <tbody>
                {pg.rows.map((r) => {
                  // Each distinct redirect chain once, labelled with the locations that saw it.
                  const chains = new Map<string, { hops: Hop[]; where: string[] }>();
                  for (const l of r.locations) if (!l.reachable && l.redirects?.length) {
                    const k = JSON.stringify(l.redirects.map((h) => [h.url, h.status, h.error]));
                    const c = chains.get(k) ?? { hops: l.redirects, where: [] }; c.where.push(l.jurisdiction); chains.set(k, c);
                  }
                  const open = () => r.siteId && go(`site/${r.siteId}`);
                  const rowCls = r.siteId ? "cursor-pointer hover:bg-zinc-50" : "";
                  return (
                    <Fragment key={r.key}>
                      <tr className={`align-top ${chains.size ? "" : "border-b border-zinc-100"} ${rowCls}`} onClick={open}>
                        <td className="min-w-[16rem] px-3 py-2">
                          <div className="font-medium">{r.name}</div>
                          {r.url ? <div className="whitespace-nowrap font-mono text-xs text-zinc-500">{r.url}</div> : <div className="text-xs text-zinc-400">no URL</div>}
                          <div className="text-[11px] text-zinc-400">{SOURCE_LABEL[r.source]}{r.row ? ` · row ${r.row}` : ""}</div>
                        </td>
                        <td className="px-3 py-2 text-zinc-600">{r.organization || "—"}{r.owners.length > 0 && <div className="text-xs text-zinc-500">{r.owners.join(", ")}</div>}</td>
                        <td className="px-3 py-2 text-xs whitespace-nowrap" title={r.health?.deadReason}>{r.source !== "scan" ? <span className="text-zinc-400">—</span>
                          : r.health?.state && r.health.state !== "active" ? <><HealthBadge h={r.health} rules={meta.settings.dead} /><div className="mt-0.5 text-[11px] text-zinc-500">{r.health.state === "dead" ? `since ${fmtDate(r.health.deadSince)}` : `since ${fmtDate(r.health.firstFailureAt)}`}</div></>
                          : r.health?.restoredAt && r.health.restoredAt > (r.lastChecked ?? "") ? <span className="text-[#006c10]" title="A recheck or someone brought it back after this scan. The next pass scans it again.">Back {fmtDate(r.health.restoredAt)}<div className="text-[11px] text-zinc-500">not rescanned yet</div></span>
                          : <span className="text-zinc-600">{healthText(r.health, meta.settings.dead)}</span>}</td>
                        <td className="px-3 py-2 text-xs whitespace-nowrap">{r.source !== "scan" ? <span className="text-zinc-400">—</span> : <FailedScans h={r.health} rules={meta.settings.dead} />}</td>
                        <td className="px-3 py-2"><div className="flex max-w-xs flex-wrap gap-1">{r.tags.map((t) => <TagChip key={t} tag={t} info={T[t]} on={tags.includes(t)} onClick={() => toggle(t)} />)}</div></td>
                        <td className="px-3 py-2 text-xs">
                          {r.locations.length === 0 ? <span className="text-zinc-400">not scanned</span> : r.locations.map((l) => (
                            <div key={l.jurisdiction} className="flex max-w-xs gap-2" title={l.reason}>
                              <span className="w-12 shrink-0 font-medium">{l.jurisdiction}</span>
                              {l.reachable ? <span className="text-[#006c10]">reachable</span> : <span className="text-[#a12324]">{l.tags.map((t) => T[t]?.label ?? t).join(", ")}</span>}
                            </div>
                          ))}
                        </td>
                        <td className="max-w-sm break-words px-3 py-2 text-xs text-zinc-600">{r.reason}</td>
                        <td className="px-3 py-2 text-xs text-zinc-500 whitespace-nowrap">{r.source === "scan" ? fmtDate(r.lastChecked) : <>imported<br />{fmtDate(r.lastChecked)}</>}</td>
                      </tr>
                      {chains.size > 0 && (
                        <tr className={`border-b border-zinc-100 ${rowCls}`} onClick={open}>
                          <td colSpan={8} className="px-3 pb-2.5 pt-0">
                            {[...chains.values()].map((c, i) => (
                              <div key={i} className="rounded bg-zinc-50 px-2 py-1.5 text-xs text-zinc-700">
                                <div className="mb-0.5 text-[11px] text-zinc-500">Redirect chain{r.locations.length > 1 ? ` (${c.where.join(", ")})` : ""}</div>
                                <RedirectChain hops={c.hops} />
                              </div>
                            ))}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
                {res.data.total === 0 && <tr><td colSpan={8} className="px-3 py-4 text-sm text-zinc-500">Nothing matches these filters.</td></tr>}
              </tbody>
            </table>
            {pg.bottomPager}
          </div>
        )}
        <p className="mt-3 text-xs text-zinc-500">
          Built from each site's latest scan in every location, and from rows of the last imports that had no usable URL.
          {res.data.notScanned > 0 && <> {res.data.notScanned} of {res.data.listSize} site(s) in the list haven't been scanned yet, so they can't show here.</>}
          {" "}A site is listed when any location couldn't reach it; <i>Some locations only</i> marks one that worked elsewhere.
        </p>
      </Card>
    </div>
  );
}

