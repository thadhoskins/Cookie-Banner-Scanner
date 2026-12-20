// The Start menu: one dialog for compliance scans and reachability checks. Pages open it with
// a preset (this site, the selected sites, new sites); the header opens it for everything.
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { ChevronDown, Globe, Play, X } from "lucide-react";
import { api, post } from "../shared/api";
import type { Meta, Run } from "../shared/types";
import type { CheckCounts, CheckJob } from "../shared/reach";
import { ReachabilityBox } from "../shared/ReachBox";
import { useActivity } from "./activity";
import { LocationPanel, passName, useLocalScan } from "./local";

export type StartKind = "scan" | "check";
type Scope = "selected" | "all" | "new" | "offline" | "dead" | "list";
export interface StartPreset { kind?: StartKind; siteIds?: string[]; siteLabel?: string; scope?: Scope; maxPages?: number }
interface StartApi { open: (p?: StartPreset) => void; can: { scan: boolean; check: boolean; why?: string } }
const Ctx = createContext<StartApi>({ open: () => undefined, can: { scan: false, check: false } });
export const useStart = () => useContext(Ctx);

export function StartProvider({ meta, children }: { meta: Meta | null; children: ReactNode }) {
  const [preset, setPreset] = useState<StartPreset | null>(null);
  // In the cloud only admins start scans and checks (the hub refuses others too).
  const admin = !meta?.cloud || !!meta.user?.roles.includes("admin");
  const can = { scan: !!meta && admin, check: !!meta && admin, why: !meta ? "Loading…" : admin ? undefined : "Only admins can start scans and checks" };
  return (
    <Ctx.Provider value={{ open: (p) => setPreset(p ?? {}), can }}>
      {children}
      {preset && meta && <StartDialog meta={meta} preset={preset} onClose={() => setPreset(null)} />}
    </Ctx.Provider>
  );
}

/** The header's Start button and its menu. */
export function StartMenu() {
  const { open, can } = useStart();
  const [menu, setMenu] = useState(false);
  useEffect(() => {
    if (!menu) return;
    const f = () => setMenu(false);
    window.addEventListener("click", f);
    return () => window.removeEventListener("click", f);
  }, [menu]);
  const item = "flex w-full items-start gap-2 px-3 py-2 text-left hover:bg-zinc-50 disabled:opacity-40";
  return (
    <div className="relative">
      <button type="button" onClick={(e) => { e.stopPropagation(); setMenu(!menu); }} aria-haspopup="menu" aria-expanded={menu} disabled={!can.scan && !can.check} title={can.why}
        className="inline-flex items-center gap-1 rounded bg-zinc-900 px-3 py-1 text-sm text-white disabled:opacity-40"><Play size={13} aria-hidden /> Start <ChevronDown size={13} aria-hidden /></button>
      {menu && (
        <div role="menu" className="absolute right-0 z-30 mt-1 w-72 overflow-hidden rounded-lg border border-zinc-200 bg-white text-sm shadow-lg">
          <button role="menuitem" type="button" className={item} disabled={!can.scan} onClick={() => open({ kind: "scan" })}>
            <Play size={14} className="mt-0.5 shrink-0" /><span><span className="font-medium">Compliance scan…</span><span className="block text-xs text-zinc-500">Banner, cookies and trackers, by location</span></span></button>
          <button role="menuitem" type="button" className={item} disabled={!can.check} onClick={() => open({ kind: "check" })}>
            <Globe size={14} className="mt-0.5 shrink-0" /><span><span className="font-medium">Reachability check…</span><span className="block text-xs text-zinc-500">Is each site live, redirected, blocked or down?</span></span></button>
        </div>
      )}
    </div>
  );
}

function StartDialog({ meta, preset, onClose }: { meta: Meta; preset: StartPreset; onClose: () => void }) {
  const local = useLocalScan();
  const activity = useActivity();
  const hasSel = !!preset.siteIds?.length;
  const [kind, setKind] = useState<StartKind>(preset.kind ?? "scan");
  const [scope, setScope] = useState<Scope>(preset.scope ?? (hasSel ? "selected" : "all"));
  // Local: the pass this machine's location matches, unless another is picked.
  const [passPick, setPassPick] = useState<string | null>(null);
  const passId = passPick ?? local?.matched?.id ?? meta.passes[0]?.id;
  const usable = meta.cloud?.scanners.filter((s) => s.state === "approved") ?? [];
  const [passIds, setPassIds] = useState<string[]>(usable.map((s) => s.passId));
  const [maxPages, setMaxPages] = useState(String(preset.maxPages ?? meta.settings.maxPages));
  const [fresh, setFresh] = useState(false);
  const [reach, setReach] = useState(meta.settings.reachabilityCheck ?? true);
  const [list, setList] = useState("");
  const [counts, setCounts] = useState<CheckCounts | null>(null);
  const [fresher, setFresher] = useState<{ deadSites?: number; siteCount?: number; unscanned?: Record<string, number> }>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Rechecks and "Mark as dead" change these while the page is open, so read them again.
  useEffect(() => {
    api<{ counts?: CheckCounts }>("/api/reachability/check").then((r) => setCounts(r.counts ?? null)).catch(() => undefined);
    api<Meta & { unscanned?: Record<string, number> }>("/api/meta").then((m) => setFresher({ deadSites: m.deadSites, siteCount: m.siteCount, unscanned: m.unscanned })).catch(() => undefined);
    const f = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  }, []);
  const scanScopes: Scope[] = hasSel ? ["selected", "all", "new"] : ["all", "new"];
  const checkScopes: Scope[] = hasSel ? ["selected", "offline", "dead", "all", "list"] : ["offline", "dead", "all", "list"];
  const scopes = kind === "scan" ? scanScopes : checkScopes;
  const sc = scopes.includes(scope) ? scope : scopes[0];
  const pasted = list.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  const dead = fresher.deadSites ?? meta.deadSites ?? 0;
  const total = fresher.siteCount ?? meta.siteCount;
  const pass = meta.passes.find((p) => p.id === passId);
  const unscanned = fresher.unscanned ?? {};
  const n = (x?: number) => (x === undefined ? "" : ` (${x})`);
  const scopeLabel: Record<Scope, string> = {
    selected: preset.siteLabel ?? `${preset.siteIds?.length ?? 0} selected site(s)`,
    all: kind === "scan" ? `All sites${total === undefined ? "" : n(total - dead)}` : `All sites${n(counts?.all)}`,
    new: kind === "scan" && local ? `New sites only${pass ? ` (${unscanned[pass.jurisdiction] ?? "…"} not yet scanned in ${pass.jurisdiction})` : ""}` : "New sites only (no result there yet)",
    offline: `Offline sites${n(counts?.offline)}`,
    dead: `Dead sites${n(counts?.dead)}`,
    list: "A list of addresses",
  };
  const disabled = (s: Scope) =>
    (s === "offline" && counts?.offline === 0) || (s === "dead" && counts?.dead === 0) || (kind === "check" && s === "all" && counts?.all === 0)
    || (kind === "scan" && s === "new" && !!local && !!pass && unscanned[pass.jurisdiction] === 0);
  const ready = kind === "scan" ? (local ? !!passId : passIds.length > 0) : sc !== "list" || pasted.length > 0;

  const go = async () => {
    setBusy(true); setErr(null);
    try {
      const siteIds = sc === "selected" ? preset.siteIds : undefined;
      if (kind === "scan") {
        const common = { siteIds, scope: sc === "new" ? "new" : undefined, maxPages: Number(maxPages) || undefined, freshCrawl: fresh, reachabilityCheck: reach };
        await post<Run>("/api/runs", local ? { passId, ...common } : { passIds, ...common });
      } else {
        await post<{ job: CheckJob }>("/api/reachability/check", sc === "selected" ? { siteIds } : sc === "list" ? { list: pasted } : { filter: sc });
      }
      activity.refresh();
      activity.show();
      onClose();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  };

  const tab = (k: StartKind, label: string) => (
    <button type="button" role="tab" aria-selected={kind === k} onClick={() => setKind(k)}
      className={`flex-1 px-3 py-1.5 text-sm ${kind === k ? "bg-zinc-900 text-white" : "bg-white text-zinc-700 hover:bg-zinc-50"}`}>{label}</button>
  );
  return (
    <div className="fixed inset-0 z-40 flex items-start justify-center overflow-y-auto bg-zinc-900/30 p-4 pt-16" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="start-title" className="w-[34rem] max-w-full rounded-lg border border-zinc-200 bg-white p-5 text-sm shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between">
          <h2 id="start-title" className="text-base font-semibold">Start</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="text-zinc-500 hover:text-zinc-800"><X size={16} /></button>
        </div>
        <div role="tablist" aria-label="What to start" className="mb-4 flex overflow-hidden rounded border border-zinc-300">
          {tab("scan", "Compliance scan")}{tab("check", "Reachability check")}
        </div>

        {kind === "scan" && (
          <section className="mb-3 space-y-2" aria-label="Locations">
            <div className="text-xs font-medium text-zinc-500">Locations</div>
            {local ? <>
              <LocationPanel />
              <label className="flex items-center gap-2 text-xs text-zinc-600">Pass
                <select value={passId} onChange={(e) => setPassPick(e.target.value)} className="rounded border border-zinc-300 bg-white px-2 py-1 text-sm">
                  {meta.passes.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
                </select>
              </label>
              {local.egress && local.matched && pass && pass.id !== local.matched.id && <p className="text-xs text-[#7a5200]">This machine matches the {passName(local.matched)}, not this pass. The scan checks the location before it starts and pauses if it doesn't match.</p>}
            </> : (
              <fieldset className="flex flex-wrap gap-3 text-sm">
                <legend className="sr-only">Locations</legend>
                {!usable.length && <span className="text-xs text-[#a12324]">No approved scanners yet. See Admin › Scanners.</span>}
                {usable.map((s) => (
                  <label key={s.id} className="flex items-center gap-1"><input type="checkbox" checked={passIds.includes(s.passId)}
                    onChange={() => setPassIds((xs) => (xs.includes(s.passId) ? xs.filter((x) => x !== s.passId) : [...xs, s.passId]))} /> {s.label}</label>
                ))}
              </fieldset>
            )}
          </section>
        )}

        <fieldset className="mb-3 space-y-1">
          <legend className="mb-1 text-xs font-medium text-zinc-500">Which sites</legend>
          {scopes.map((s) => (
            <label key={s} className={`flex items-center gap-2 ${disabled(s) ? "text-zinc-400" : ""}`}>
              <input type="radio" name="start-scope" checked={sc === s} disabled={disabled(s)} onChange={() => setScope(s)} /> {scopeLabel[s]}
            </label>
          ))}
          {kind === "scan" && sc === "all" && dead > 0 && <p className="pl-6 text-xs text-zinc-500">{dead} site(s) marked dead are skipped. Check them with a reachability check.</p>}
          {kind === "scan" && sc === "selected" && <p className="pl-6 text-xs text-zinc-500">Sites picked one by one are scanned even if marked dead.</p>}
          {kind === "check" && sc === "list" && (
            <label className="block pl-6 text-xs text-zinc-600">Addresses or host names, one per line (sites not in the site list are checked but not recorded)
              <textarea value={list} onChange={(e) => setList(e.target.value)} rows={3} placeholder={"https://www.example.com/\nexample.com"} aria-label="Addresses to check"
                className="mt-1 block w-full rounded border border-zinc-300 px-2 py-1 font-mono text-xs" />
            </label>
          )}
        </fieldset>

        {kind === "scan" ? (
          <div className="mb-3 space-y-2">
            <ReachabilityBox checked={reach} onChange={setReach} />
            <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-600">
              <label className="flex items-center gap-2">Pages per site
                <input type="number" min={1} max={50} value={maxPages} onChange={(e) => setMaxPages(e.target.value)} className="w-16 rounded border border-zinc-300 px-2 py-1 text-sm" /></label>
              <label className="flex items-center gap-1"><input type="checkbox" checked={fresh} onChange={(e) => setFresh(e.target.checked)} /> Rediscover pages</label>
            </div>
          </div>
        ) : (
          <p className="mb-3 text-xs text-zinc-600">One plain request to each site, then a browser load of the start page{meta.cloud ? " (in the cloud the hub sends the plain request; offline sites it can't settle are confirmed by a scan from the home scanner)" : ""}.
            Down counts a failure, and so does redirected (the start page goes to another site and the host has no pages of its own); live and blocked bring an offline or dead site back.</p>
        )}

        <button type="button" onClick={go} disabled={busy || !ready}
          className="inline-flex w-full items-center justify-center gap-1 rounded bg-zinc-900 px-3 py-2 text-sm text-white disabled:opacity-40">
          {kind === "scan" ? <Play size={14} /> : <Globe size={14} />}
          {busy ? "Starting…" : kind === "scan" ? (local ? `Start ${pass ? passName(pass) : "scan"}` : "Start scan") : "Start check"}
        </button>
        {kind === "scan" && local && <p className="mt-2 text-xs text-zinc-500">The scan checks the location again before it starts, and pauses if it changes partway through.</p>}
        {kind === "scan" && !local && <p className="mt-2 text-xs text-zinc-500">Scanners take a minute or two to start. Progress shows in Activity.</p>}
        {err && <p role="alert" className="mt-2 text-xs text-[#a12324]">{err}</p>}
      </div>
    </div>
  );
}
