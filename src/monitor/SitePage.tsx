import { useMemo, useState } from "react";
import { Ban, ChevronDown, ChevronRight, CornerUpRight, ExternalLink, Play, RefreshCw } from "lucide-react";
import { type Status, type HealthEvent, type Health, type Meta, type Cookie, type ControlLook, type SiteScan, type PageOf } from "../shared/types";
import { api, useLoad, fmtDate } from "../shared/api";
import { OneTrustPanel } from "../onetrust/SitePanel";
import { RedirectChain, COUNT_MODE, shown, ConfidenceBadge, KB_MATCH, cookieHref, StatusBadge, HealthBadge, HostSwitchMark, SevBadge, Card } from "../shared/ui";
import { useServerList, Paged } from "../shared/list";
import { type CheckRow, VERDICT } from "../shared/reach";
import { useStart } from "../shell/start";
import type { SiteRowT } from "./Sites";
// ------------------------------------------------------------------ site detail

export function SiteView({ meta, id, initialJ }: { meta: Meta; id: string; initialJ?: string }) {
  const res = useLoad<SiteRowT>(`/api/results?site=${encodeURIComponent(id)}`);
  const start = useStart();
  const row = res.data && res.data.site.id === id ? res.data : undefined;
  const avail = meta.jurisdictions.filter((j) => row?.results[j.id]);
  const [j, setJ] = useState<string | null>(initialJ ?? null);
  const cur = j && row?.results[j] ? j : avail[0]?.id;
  const [runOverride, setRunOverride] = useState<string | null>(null);
  const runId = runOverride ?? (cur ? row?.results[cur]?.runId : undefined);
  const scan = useLoad<SiteScan>(runId ? `/api/scans/${runId}/${encodeURIComponent(id)}` : null);
  if (res.error && res.loadedUrl?.includes(encodeURIComponent(id))) return <p className="text-sm text-zinc-500">Site not found. <a className="text-sky-700" href="#/sites">Back to sites</a></p>;
  if (!row) return <p className="text-sm text-zinc-500">Loading…</p>;
  const s = row.site;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <a href="#/sites" className="text-xs text-sky-700">← Sites</a>
          <h1 className="text-xl font-semibold">{s.name}</h1>
          <a href={s.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm text-sky-700">{s.url} <ExternalLink size={12} /></a>
          <div className="mt-1 text-xs text-zinc-600">
            {s.businessUnit || "No organization"} · {s.environment} {s.archivedOrg && "· archived organization"} · Owners: {s.ownerNames.join(", ") || "none listed"}
            {s.pairedWith && <> · Paired with <a className="text-sky-700" href={`#/site/${s.pairedWith}`}>{s.pairedWith}</a></>}
            {s.excludePaths.length > 0 && <> · Excludes {s.excludePaths.join(", ")}</>}
          </div>
        </div>
        <div className="flex items-start gap-2">
          <button type="button" disabled={!start.can.scan} title={start.can.why ?? (meta.cloud ? "Scan from every location's scanner" : undefined)}
            onClick={() => start.open({ kind: "scan", siteIds: [s.id], siteLabel: `This site (${s.name})`, maxPages: s.maxPages })}
            className="inline-flex items-center gap-1 rounded bg-zinc-900 px-3 py-1.5 text-sm text-white disabled:opacity-40"><Play size={14} /> Scan this site</button>
          {meta.jurisdictions.map((x) => (
            <button key={x.id} disabled={!row.results[x.id]} onClick={() => { setJ(x.id); setRunOverride(null); }}
              className={`rounded-lg border px-3 py-2 text-left disabled:opacity-40 ${cur === x.id ? "border-zinc-900 bg-white shadow-sm" : "border-zinc-200 bg-white"}`}>
              <div className="text-xs font-semibold">{x.id}</div>
              <StatusBadge status={shown(row.results[x.id])} />
            </button>
          ))}
        </div>
      </div>
      <HealthPanel meta={meta} siteId={s.id} onChange={res.reload} />
      <OneTrustPanel siteId={s.id} host={s.host} ot={row.ot} onChange={res.reload} />
      {!cur ? <Card><p className="text-sm text-zinc-500">Not scanned yet.</p></Card> :
        !scan.data ? <p className="text-sm text-zinc-500">{scan.error ?? "Loading scan…"}</p> :
        <ScanDetail meta={meta} scan={scan.data} />}
      <SiteHistory siteId={s.id} runId={runId} pick={(h) => { setJ(h.jurisdiction); setRunOverride(h.runId); }} />
    </div>
  );
}

export type HistRow = { runId: string; jurisdiction: string; status: Status; statusConfirmed?: Status; findings: number; finishedAt: string };
export function SiteHistory({ siteId, runId, pick }: { siteId: string; runId?: string; pick: (h: HistRow) => void }) {
  const pg = useServerList<PageOf<HistRow>>("history", `/api/sites/${encodeURIComponent(siteId)}/history`, {}, { defaultSize: 25 });
  if (!pg.data?.total) return null;
  return (
    <Card title={`History (${pg.data.total})`}>
      <div id={pg.anchor} className={pg.stale ? "opacity-60" : ""}>
        {pg.pager}
        <table className="text-sm">
          <tbody>
            {pg.rows.map((h) => (
              <tr key={h.runId} className={`cursor-pointer hover:bg-zinc-50 ${h.runId === runId ? "font-medium" : ""}`} onClick={() => pick(h)}>
                <td className="py-1 pr-4 text-zinc-600">{fmtDate(h.finishedAt)}</td><td className="pr-4">{h.jurisdiction}</td>
                <td className="pr-4"><StatusBadge status={shown(h)} /></td><td className="text-xs text-zinc-500">{h.findings} finding(s) · run {h.runId}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {pg.bottomPager}
      </div>
    </Card>
  );
}

export const SOURCE_NAME: Record<HealthEvent["source"], string> = { scan: "Scan", check: "Reachability check", "quick-check": "Quick check", recheck: "Recheck", manual: "By hand" };

/** Reachability of one site: failure count, dead state, the reachability check and manual mark/restore. */
export function HealthPanel({ meta, siteId, onChange }: { meta: Meta; siteId: string; onChange: () => void }) {
  const h = useLoad<Health>(`/api/sites/${encodeURIComponent(siteId)}/health`);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const rules = meta.settings.dead ?? { failures: 3 };
  const act = async (what: string, fn: () => Promise<string>) => {
    setBusy(what); setMsg(null);
    try { setMsg({ ok: true, text: await fn() }); } catch (e: any) { setMsg({ ok: false, text: e.message }); }
    setBusy(null); h.reload(); onChange();
  };
  const post = (path: string, body?: unknown) => api<any>(`/api/sites/${encodeURIComponent(siteId)}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const recheck = () => act("recheck", async () => {
    const r = await post("check");
    if (r.queued) return r.detail;
    const c: CheckRow = r.check;
    return `${VERDICT[c.verdict].label}: ${c.detail}.${c.change ? ` ${c.change.charAt(0).toUpperCase()}${c.change.slice(1)}.` : ""}`;
  });
  const markDead = () => {
    const note = window.prompt("Mark this site dead? Passes will skip it until someone brings it back. (A reachability check that finds it working does not bring back a site marked dead by hand.)\n\nNote (optional, e.g. 'retired in 2025'):", "");
    if (note === null) return;
    act("dead", async () => { await post("health", { action: "mark-dead", note: note.trim() || undefined }); return "Marked dead. Passes skip it now."; });
  };
  const restore = () => act("restore", async () => { await post("health", { action: "restore" }); return "Brought back: the next pass scans it again."; });
  const d = h.data;
  if (!d) return null;
  const events = [...(d.events ?? [])].reverse();
  const tone = d.state === "dead" ? "border-zinc-400 bg-zinc-100" : d.state === "failing" ? "border-[#e8c46b] bg-[#fffaf0]" : "border-zinc-200 bg-white";
  const btn = "inline-flex items-center gap-1 rounded border border-zinc-300 bg-white px-2.5 py-1 text-xs hover:bg-zinc-50 disabled:opacity-40";
  return (
    <section aria-label="Reachability" className={`rounded-lg border p-3 text-sm ${tone}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="font-semibold">Reachability</span>
        {d.state === "active" ? <span className="text-xs text-zinc-600">Active{d.lastOkAt ? ` · last answered ${fmtDate(d.lastOkAt)}` : ""}{d.restoredAt ? ` · brought back ${fmtDate(d.restoredAt)}` : ""}</span>
          : <HealthBadge h={d} rules={rules} />}
        {d.state === "dead" && <span className="text-xs text-zinc-700">since {fmtDate(d.deadSince)}. Passes skip this site.</span>}
        {d.state === "failing" && <span className="text-xs text-zinc-700">since {fmtDate(d.firstFailureAt)}. Marked dead at {rules.failures} failures in a row.</span>}
        <span className="ml-auto flex flex-wrap gap-2">
          {(meta.localMode || meta.cloud) && <button type="button" className={btn} disabled={!!busy} onClick={recheck} title={meta.cloud ? "A plain request from the hub; if the site is offline and that doesn't settle it, a scan from the home scanner. Brings back an offline or dead site that works." : "A plain request, then a browser load of the start page: live, blocked, down, or redirected with no pages of its own (counts as a failure). Brings back an offline or dead site that works."}>
            <RefreshCw size={12} className={busy === "recheck" ? "animate-spin" : ""} /> {busy === "recheck" ? "Checking…" : "Check reachability"}</button>}
          {d.state !== "dead" && <button type="button" className={btn} disabled={!!busy} onClick={markDead}><Ban size={12} /> Mark as dead</button>}
          {d.state === "dead" && <button type="button" className={btn} disabled={!!busy} onClick={restore}><Play size={12} /> Bring back</button>}
        </span>
      </div>
      {d.state === "dead" && d.deadReason && <p className="mt-1.5 text-xs text-zinc-700">{d.deadReason}</p>}
      {msg && <p role="status" className={`mt-1.5 text-xs ${msg.ok ? "text-zinc-800" : "text-[#a12324]"}`}>{msg.text}</p>}
      {events.length > 0 && (
        <details className="mt-1.5">
          <summary className="cursor-pointer text-xs text-sky-700">Recent scans and checks ({events.length})</summary>
          <table className="mt-1 text-xs">
            <tbody>
              {events.slice(0, 15).map((e, i) => (
                <tr key={i} className="align-top">
                  <td className="py-0.5 pr-3 whitespace-nowrap text-zinc-500">{fmtDate(e.at)}</td>
                  <td className="pr-3 whitespace-nowrap">{SOURCE_NAME[e.source]}{e.jurisdiction ? ` · ${e.jurisdiction}` : ""}</td>
                  <td className={`pr-3 whitespace-nowrap font-medium ${e.outcome === "ok" ? "text-[#006c10]" : e.outcome === "fail" ? "text-[#a12324]" : "text-zinc-500"}`}>{e.outcome === "ok" ? "answered" : e.outcome === "fail" ? "failed" : "—"}</td>
                  <td className="text-zinc-600">{e.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </section>
  );
}

export const LINK_KIND: Record<string, string> = { privacy: "Privacy", "cookie-policy": "Cookie policy", dnss: "Do Not Sell / opt-out", banner: "Banner link" };
export function Look({ label, c }: { label: string; c?: ControlLook }) {
  if (!c) return <tr className="border-b border-zinc-100"><td className="py-1 pr-3 font-medium">{label}</td><td colSpan={5} className="text-zinc-400">not found on the first layer</td></tr>;
  return (
    <tr className="border-b border-zinc-100">
      <td className="py-1 pr-3 font-medium">{label}</td><td className="pr-3">“{c.text}”</td><td className="pr-3 tabular-nums">{c.width}×{c.height}px</td>
      <td className="pr-3 tabular-nums">{c.fontSize}px / {c.fontWeight}</td><td className="pr-3">{c.filled ? "filled" : c.bordered ? "outlined" : "plain text"}</td><td className="tabular-nums">{c.contrast}:1</td>
    </tr>
  );
}
export function DesignTab({ scan }: { scan: SiteScan }) {
  const d = scan.design;
  const links = scan.scenarios.find((s) => s.scenario === "S0")?.linkChecks ?? [];
  const withdraw = scan.scenarios.find((s) => s.scenario === "S2")?.links.withdraw;
  return (
    <div className="space-y-4 text-sm">
      <section>
        <h3 className="mb-1 font-medium">Links checked ({links.length})</h3>
        {links.length === 0 ? <p className="text-xs text-zinc-500">No privacy, cookie-policy, opt-out or banner links were found, or link checks are turned off.</p> : (
          <table className="w-full text-xs">
            <thead className="bg-zinc-50 text-left text-zinc-600"><tr><th className="px-2 py-1.5">Kind</th><th className="px-2">Link text</th><th className="px-2">Address</th><th className="px-2">Result</th><th className="px-2">Page title</th></tr></thead>
            <tbody>{links.map((l) => (
              <tr key={l.href} className="border-b border-zinc-100">
                <td className="px-2 py-1">{LINK_KIND[l.kind] ?? l.kind}</td><td className="px-2">{l.text}</td>
                <td className="px-2 font-mono"><a href={l.href} target="_blank" rel="noreferrer" className="text-sky-700">{l.href}</a>{l.finalUrl && l.finalUrl !== l.href ? <div className="text-zinc-500">→ {l.finalUrl}</div> : null}</td>
                <td className={`px-2 ${l.ok ? (l.unexpectedTarget ? "text-[#7a5200]" : "text-zinc-700") : "text-[#a12324]"}`}>
                  {l.blocked ? "bot check (not judged)" : l.ok ? (l.unexpectedTarget ? `works (${l.status}), but doesn't look like the right page` : `works (${l.status})`) : l.problem}</td>
                <td className="px-2 text-zinc-600">{l.title}</td>
              </tr>))}</tbody>
          </table>
        )}
        {withdraw !== undefined && <p className="mt-1 text-xs text-zinc-600">Way to change the choice after accepting: {withdraw.length ? withdraw.join(" | ") : "none found"}</p>}
      </section>
      <section>
        <h3 className="mb-1 font-medium">Banner design</h3>
        {!d ? <p className="text-xs text-zinc-500">Not checked: no banner was shown, this is a reference location, or the check is turned off.</p> : (
          <div className="space-y-2 text-xs text-zinc-700">
            <table className="w-full"><thead className="text-left text-zinc-500"><tr><th className="py-1">Control</th><th>Text</th><th>Size</th><th>Font</th><th>Style</th><th>Text contrast</th></tr></thead>
              <tbody><Look label="Accept" c={d.accept} /><Look label="Reject" c={d.reject} />{d.settings && <Look label="Settings" c={d.settings} />}</tbody></table>
            <ul className="space-y-0.5">
              <li>Blocks the page: {d.blocksPage ? "yes" : "no"}{d.scrollLocked ? " · scrolling locked" : ""}</li>
              {d.impliedWording && <li>Wording: “{d.impliedWording}”</li>}
              {d.navigation && <li>Moving to another page without choosing: banner {d.navigation.bannerGone ? "went away" : "stayed"}{d.navigation.trackers.length + d.navigation.cookies.length ? `; then loaded ${[...d.navigation.trackers, ...d.navigation.cookies].join(", ")}` : "; nothing non-essential loaded"}</li>}
              {d.closeTest && <li>Closing the banner ({d.closeTest.method}): {d.closeTest.trackers.length + d.closeTest.cookies.length ? `then loaded ${[...d.closeTest.trackers, ...d.closeTest.cookies].join(", ")}` : "nothing non-essential loaded"}</li>}
              {d.toggles && <li>Settings switches ({d.toggles.via}): {d.toggles.items.length ? d.toggles.items.map((t) => `${t.label} ${t.checked ? "on" : "off"}${t.disabled ? " (fixed)" : ""}`).join(" · ") : "none read"}</li>}
              {d.errors.length > 0 && <li className="text-zinc-500">Probe notes: {d.errors.join("; ")}</li>}
            </ul>
            {d.screenshots.length > 0 && <div className="flex gap-2">{d.screenshots.map((k) => <a key={k} href={`/evidence/${k}`} target="_blank" rel="noreferrer"><img src={`/evidence/${k}`} alt={`Screenshot ${k}`} className="h-24 rounded border border-zinc-200" /></a>)}</div>}
          </div>
        )}
      </section>
    </div>
  );
}
export function Evidence({ ev }: { ev: Record<string, unknown> }) {
  const [open, setOpen] = useState(false);
  if (!ev || Object.keys(ev).length === 0) return null;
  return (
    <div>
      <button className="inline-flex items-center text-xs text-sky-700" onClick={() => setOpen(!open)}>{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Evidence</button>
      {open && <pre className="mt-1 max-h-64 overflow-auto rounded bg-zinc-50 p-2 text-[11px] text-zinc-700">{JSON.stringify(ev, null, 2)}</pre>}
    </div>
  );
}

export const SCENARIO_NAMES: Record<string, string> = { S0: "No choice made", S1: "Rejected / opted out", S2: "Accepted", S3: "GPC signal on" };

export function ScanDetail({ meta, scan }: { meta: Meta; scan: SiteScan }) {
  const [tab, setTab] = useState<"findings" | "scenarios" | "cookies" | "trackers" | "design">("findings");
  const real = scan.findings.filter((f) => f.severity !== "info");
  const info = scan.findings.filter((f) => f.severity === "info");
  const cookieRows = useMemo(() => {
    const m = new Map<string, { c: Cookie; in: Record<string, boolean>; after: boolean }>();
    for (const s of scan.scenarios) for (const c of s.cookies) {
      const k = `${c.name}|${c.domain}`;
      const r = m.get(k) || { c, in: {}, after: false };
      r.in[s.scenario] = true;
      if (s.scenario === "S1" && c.setAfterAction) r.after = true;
      m.set(k, r);
    }
    return [...m.values()].sort((a, b) => a.c.name.localeCompare(b.c.name));
  }, [scan]);
  const trackerRows = useMemo(() => {
    const m = new Map<string, { vendor: string; category: string; hosts: Set<string>; in: Record<string, boolean>; afterReject: boolean; loader: boolean; gcs: Set<string> }>();
    for (const s of scan.scenarios) for (const r of s.requests) {
      if (!r.tracker) continue;
      const x = m.get(r.tracker.vendor) || { vendor: r.tracker.vendor, category: r.tracker.category, hosts: new Set(), in: {}, afterReject: false, loader: !!r.loader, gcs: new Set() };
      x.hosts.add(r.host); x.in[s.scenario] = true;
      if (s.scenario === "S1" && r.afterAction) x.afterReject = true;
      if (r.consentMode?.gcs) x.gcs.add(`${s.scenario}:${r.consentMode.gcs}`);
      m.set(r.tracker.vendor, x);
    }
    return [...m.values()].sort((a, b) => a.vendor.localeCompare(b.vendor));
  }, [scan]);
  const sids = scan.scenarios.map((s) => s.scenario);
  const ot = scan.scenarios.find((s) => s.cmp.onetrust)?.cmp.onetrust;
  return (
    <Card title={<span>{scan.jurisdiction} · {meta.passes.find((p) => p.id === scan.passId)?.label} <span className="font-normal text-zinc-500">· {fmtDate(scan.finishedAt)}</span></span>}
      right={<StatusBadge status={shown(scan)} />}>
      <div className="mb-3 grid gap-x-6 gap-y-1 text-xs text-zinc-600 md:grid-cols-3">
        <div>Location: {scan.egress ? `${scan.egress.country ?? "?"}${scan.egress.region ? "-" + scan.egress.region : ""} (${scan.geoMethod})` : scan.geoMethod}</div>
        <div>CMP: {scan.cmpVendor}{ot?.ruleName ? ` · OneTrust rule “${ot.ruleName}”${ot.ruleType ? ` (${ot.ruleType})` : ""}` : ""}</div>
        <div>Pages: {scan.scenarios[0]?.pages.length ?? 0} · Rules {scan.ruleSetVersion}</div>
        {!scan.live.live && <div className="text-zinc-800">Not live: {scan.live.reason}</div>}
        {scan.live.redirects && <div className="md:col-span-3"><span>Start page redirects:</span><RedirectChain hops={scan.live.redirects} className="mt-0.5" /></div>}
        {scan.error && <div className="text-[#a12324]">Error: {scan.error}</div>}
      </div>
      {scan.redirect && (
        <div className={`mb-3 flex gap-2 rounded px-3 py-2 text-sm ${scan.redirect.ownStart ? "bg-zinc-50 text-zinc-700" : "bg-violet-50 text-violet-900"}`}>
          <CornerUpRight size={16} aria-hidden className="mt-0.5 shrink-0" />
          {scan.redirect.ownStart
            ? <span>The start page redirects to <b className="break-all">{scan.redirect.to}</b>, but this host has pages of its own, so those were assessed, starting at <span className="break-all">{scan.redirect.ownStart}</span>.</span>
            : <span>Redirects to <b className="break-all">{scan.redirect.to}</b>. This host has no pages of its own, so it isn't assessed for compliance: nothing the target site does counts here. The target is assessed as its own site when it's in the site list.</span>}
          {scan.redirect.sameDomain && <span className="ml-auto shrink-0"><HostSwitchMark /></span>}
        </div>
      )}
      <div className="mb-3 flex gap-1 border-b border-zinc-200">
        {([["findings", `Findings (${real.length})`], ["scenarios", "Scenarios"], ["cookies", `Cookies (${cookieRows.length})`], ["trackers", `Trackers (${trackerRows.length})`], ["design", "Banner & links"]] as const).map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)} className={`-mb-px border-b-2 px-3 py-1.5 text-sm ${tab === k ? "border-zinc-900 font-medium" : "border-transparent text-zinc-500"}`}>{l}</button>
        ))}
      </div>
      {tab === "findings" && (
        <div className="space-y-2">
          {real.length === 0 && <p className="text-sm text-zinc-500">No findings.</p>}
          {[...real, ...info].map((f, i) => (
            <div key={i} className="rounded border border-zinc-100 p-2.5">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <SevBadge s={f.severity} />
                {f.severity !== "info" && <ConfidenceBadge c={f.confidence} />}
                <span className="font-medium">{meta.checks[f.checkId]?.title ?? f.checkId}</span>
                {f.subject !== "-" && (meta.cookieChecks?.includes(f.checkId) && scan.cookiePatterns?.[f.subject]
                  ? <a href={cookieHref(scan.cookiePatterns[f.subject])} title="Open in the Cookies list" className="rounded bg-zinc-100 px-1 font-mono text-xs text-sky-700 hover:underline">{f.subject}</a>
                  : <code className="rounded bg-zinc-100 px-1 text-xs">{f.subject}</code>)}
                {f.scenario && <span className="text-xs text-zinc-500">{f.scenario} · {SCENARIO_NAMES[f.scenario]}</span>}
                {f.source === "model" && <span className="text-xs text-violet-700">model-assisted</span>}
                {COUNT_MODE === "confirmed" && f.severity !== "info" && !(f.confidence === "confirmed" && (meta.checks[f.checkId]?.kind ?? "compliance") === "compliance") &&
                  <span className="text-xs text-zinc-500">not counted toward status</span>}
              </div>
              <p className="mt-1 text-sm text-zinc-700">{f.message}</p>
              <p className="text-xs text-zinc-500">{meta.checks[f.checkId]?.help}</p>
              <Evidence ev={f.evidence} />
            </div>
          ))}
        </div>
      )}
      {tab === "scenarios" && (
        <div className="grid gap-3 md:grid-cols-2">
          {scan.scenarios.map((s) => (
            <div key={s.scenario} className="rounded border border-zinc-200 p-3 text-sm">
              <div className="font-medium">{s.scenario} · {SCENARIO_NAMES[s.scenario]}</div>
              <ul className="mt-1 space-y-0.5 text-xs text-zinc-700">
                <li>Banner: {s.cmp.bannerShown ? `shown (${s.cmp.vendor})` : `not shown${s.cmp.vendor !== "none" ? ` (${s.cmp.vendor} present)` : ""}`}</li>
                {s.scenario === "S1" && <li>Reject: {s.cmp.rejectMethod ?? s.cmp.clickResult ?? "not attempted"}{s.cmp.bannerReappearedAfterReload ? " · banner came back after reload" : ""}</li>}
                {s.scenario === "S2" && <li>Accept: {s.cmp.acceptMethod ?? s.cmp.clickResult ?? "not attempted"}</li>}
                {s.cmp.onetrust?.activeGroups && <li>OneTrust active groups: {s.cmp.onetrust.activeGroups.join(", ")}</li>}
                {s.cmp.onetrust?.consentGroups && <li>OptanonConsent groups: {Object.entries(s.cmp.onetrust.consentGroups).map(([k, v]) => `${k}:${v}`).join(", ")}</li>}
                <li>Pages visited: {s.pages.length}{s.pageErrors.length ? ` · ${s.pageErrors.length} failed` : ""} · {s.cookies.length} cookies · {s.requests.filter((r) => r.tracker).length} tracker requests · {Math.round(s.durationMs / 1000)}s</li>
                {s.scenario === "S0" && <li>Privacy links: {s.links.privacy.length ? s.links.privacy.slice(0, 2).join(" | ") : "none"}{" · "}Opt-out links: {s.links.dnss.length ? s.links.dnss.slice(0, 2).join(" | ") : "none"}</li>}
                {s.blocked && <li className="text-[#a12324]">Blocked: {s.blocked.detail}</li>}
              </ul>
              {s.screenshots.length > 0 && (
                <div className="mt-2 flex gap-2">
                  {s.screenshots.map((k) => <a key={k} href={`/evidence/${k}`} target="_blank" rel="noreferrer"><img src={`/evidence/${k}`} alt={`Screenshot ${k}`} className="h-24 rounded border border-zinc-200" /></a>)}
                </div>
              )}
              {s.pageErrors.length > 0 && <details className="mt-1 text-xs text-zinc-500"><summary>Page errors</summary>{s.pageErrors.map((e, i) => <div key={i}>{e.url}: {e.error}</div>)}</details>}
            </div>
          ))}
        </div>
      )}
      {tab === "design" && <DesignTab scan={scan} />}
      {tab === "cookies" && (
        <div className="overflow-x-auto"><Paged items={cookieRows} k="scan-cookies" reset={scan.runId + scan.siteId} size={50}>{(page) => (
          <table className="w-full text-xs">
            <thead className="bg-zinc-50 text-left text-zinc-600"><tr><th className="px-2 py-1.5">Name</th><th className="px-2">Domain</th><th className="px-2">Category (KB)</th><th className="px-2">OneTrust group</th><th className="px-2">Expires</th>{sids.map((x) => <th key={x} className="px-2 text-center">{x}</th>)}<th className="px-2">After reject</th><th className="px-2">Value shape</th></tr></thead>
            <tbody>
              {page.map(({ c, in: inS, after }) => (
                <tr key={c.name + c.domain} className="border-b border-zinc-100">
                  <td className="px-2 py-1 font-mono">{scan.cookiePatterns?.[c.name] ? <a href={cookieHref(scan.cookiePatterns[c.name])} className="text-sky-700 hover:underline" title="Open in the Cookies list">{c.name}</a> : c.name}
                    {scan.cookiePatterns?.[c.name] && scan.cookiePatterns[c.name] !== c.name && <div className="text-[10px] text-zinc-400">{scan.cookiePatterns[c.name]}</div>}</td><td className="px-2">{c.domain} <span className="text-zinc-400">{c.party}</span></td>
                  <td className="px-2" title={c.kbHint}>{c.kbCategory === "unknown" ? "unclassified" : c.kbCategory}{c.kbPlatform ? ` · ${c.kbPlatform}` : ""}
                    {c.kbMatch && KB_MATCH[c.kbMatch] && <span className="ml-1 text-zinc-400">({KB_MATCH[c.kbMatch]})</span>}</td>
                  <td className="px-2">{c.otCategory ? `${c.otCategory}${ot?.groupNames?.[c.otCategory] ? ` · ${ot.groupNames[c.otCategory]}` : ""}` : ot?.cookieGroups ? <span className="text-zinc-400">not listed</span> : ""}</td>
                  <td className="px-2 tabular-nums">{c.expiresDays === null ? "session" : `${c.expiresDays} d`}</td>
                  {sids.map((x) => <td key={x} className="px-2 text-center">{inS[x] ? "●" : ""}</td>)}
                  <td className="px-2">{after ? "set/refreshed" : ""}</td><td className="px-2 text-zinc-500">{c.valueShape}</td>
                </tr>
              ))}
            </tbody>
          </table>)}</Paged>
          <p className="mt-2 text-xs text-zinc-500">Cookie values are never stored; only their shape and a hash.</p>
        </div>
      )}
      {tab === "trackers" && <Paged items={trackerRows} k="scan-trackers" reset={scan.runId + scan.siteId} size={50}>{(page) => (
        <table className="w-full text-xs">
          <thead className="bg-zinc-50 text-left text-zinc-600"><tr><th className="px-2 py-1.5">Vendor</th><th className="px-2">Category</th><th className="px-2">Hosts</th>{sids.map((x) => <th key={x} className="px-2 text-center">{x}</th>)}<th className="px-2">After reject</th><th className="px-2">Consent Mode</th></tr></thead>
          <tbody>
            {page.map((t) => (
              <tr key={t.vendor} className="border-b border-zinc-100">
                <td className="px-2 py-1">{t.vendor}{t.loader && <span className="ml-1 text-zinc-400">(tag loader)</span>}</td><td className="px-2">{t.category}</td>
                <td className="px-2 text-zinc-600">{[...t.hosts].join(", ")}</td>
                {sids.map((x) => <td key={x} className="px-2 text-center">{t.in[x] ? "●" : ""}</td>)}
                <td className="px-2">{t.afterReject ? "yes" : ""}</td><td className="px-2 text-zinc-600">{[...t.gcs].join(" ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}</Paged>}
    </Card>
  );
}

