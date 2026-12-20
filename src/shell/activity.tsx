// One place for everything running: compliance scans, reachability checks and OneTrust jobs.
// The header's Activity button shows how many are running and opens this panel; Admin >
// Activity and logs shows the same lists in full.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Activity as ActivityIcon, ChevronDown, ChevronRight, Loader2, Square, X } from "lucide-react";
import { api, fmtDate, post } from "../shared/api";
import type { Meta, PageOf, Run } from "../shared/types";
import { type CheckCounts, type CheckJob, VERDICT, VERDICT_ORDER, type Verdict } from "../shared/reach";
import { RunLog } from "../shared/RunLog";

export interface OneTrustJobT {
  id: string; kind: "refresh" | "schedule" | "publish" | "categorize" | "onboard" | "advance" | "suggest"; label: string; state: "running" | "done" | "failed"; by: { name: string };
  startedAt: string; finishedAt?: string; progress?: { step: string; done: number; total: number }; ok?: number; failed?: number;
  errors?: { part: string; error: string }[]; error?: string;
  /** A change: the review it came from, and what happened to each website. */
  reviewId?: string; outcomes?: { domainId: string; domainName: string; success: boolean; message: string; nextScanDate?: string; scriptType?: string }[];
}
interface ActivityState {
  runs: Run[];
  check: CheckJob | null;
  counts: CheckCounts | null;
  oneTrust: OneTrustJobT | null;
  running: number;
  open: boolean;
  show: () => void;
  hide: () => void;
  /** Loads everything again now (after starting something). */
  refresh: () => void;
}
const Ctx = createContext<ActivityState | null>(null);
export const useActivity = () => useContext(Ctx)!;

export function ActivityProvider({ meta, children }: { meta: Meta | null; children: ReactNode }) {
  const [runs, setRuns] = useState<Run[]>([]);
  const [check, setCheck] = useState<CheckJob | null>(null);
  const [counts, setCounts] = useState<CheckCounts | null>(null);
  const [oneTrust, setOneTrust] = useState<OneTrustJobT | null>(null);
  const [open, setOpen] = useState(false);
  const [tick, setTick] = useState(0);
  const busy = useRef(false);
  const load = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    const [r, c, o] = await Promise.allSettled([
      api<PageOf<Run>>("/api/runs?page=0&size=10"),
      api<{ job: CheckJob | null; counts?: CheckCounts }>("/api/reachability/check"),
      api<{ job: OneTrustJobT | null }>("/api/onetrust/job"),
    ]);
    if (r.status === "fulfilled") setRuns(r.value.rows);
    if (c.status === "fulfilled") { setCheck(c.value.job); if (c.value.counts) setCounts(c.value.counts); }
    if (o.status === "fulfilled") setOneTrust(o.value.job);
    busy.current = false;
  }, []);
  const running = runs.filter((r) => r.state === "running").length + (check?.state === "running" ? 1 : 0) + (oneTrust?.state === "running" ? 1 : 0);
  // Every 2 s while something runs or the panel is open; every 20 s otherwise.
  const fast = running > 0 || open;
  useEffect(() => {
    if (!meta) return;
    load();
    const t = setInterval(load, fast ? 2000 : 20_000);
    return () => clearInterval(t);
  }, [!!meta, fast, tick, load]);
  const value: ActivityState = {
    runs, check, counts, oneTrust, running, open,
    show: () => setOpen(true), hide: () => setOpen(false), refresh: () => setTick((x) => x + 1),
  };
  return <Ctx.Provider value={value}>{children}{open && meta && <ActivityPanel meta={meta} onClose={() => setOpen(false)} />}</Ctx.Provider>;
}

/** The header button: "Activity", with the number of jobs running. */
export function ActivityButton() {
  const a = useActivity();
  return (
    <button type="button" onClick={a.open ? a.hide : a.show} aria-expanded={a.open} aria-controls="activity-panel"
      className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-sm ${a.open ? "border-zinc-900 bg-zinc-900 text-white" : "border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-50"}`}>
      {a.running ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <ActivityIcon size={14} aria-hidden />} Activity
      <span data-testid="activity-count" aria-label={`${a.running} running`} className={`rounded-full px-1.5 text-[11px] tabular-nums ${a.running ? "bg-sky-600 text-white" : a.open ? "bg-white/20" : "bg-zinc-100 text-zinc-600"}`}>{a.running}</span>
    </button>
  );
}

function ActivityPanel({ meta, onClose }: { meta: Meta; onClose: () => void }) {
  useEffect(() => {
    const f = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  }, []);
  return (
    <aside id="activity-panel" role="dialog" aria-label="Activity" className="fixed inset-y-0 right-0 z-30 flex w-[30rem] max-w-full flex-col border-l border-zinc-200 bg-white shadow-xl">
      <header className="flex items-center justify-between border-b border-zinc-100 px-4 py-3">
        <h2 className="text-sm font-semibold">Activity</h2>
        <button type="button" onClick={onClose} aria-label="Close activity" className="text-zinc-500 hover:text-zinc-800"><X size={16} /></button>
      </header>
      <div className="flex-1 space-y-5 overflow-y-auto p-4"><ActivityLists meta={meta} limit={5} /></div>
      <footer className="border-t border-zinc-100 px-4 py-2 text-xs"><a href="#/activity" onClick={onClose} className="text-sky-700">All activity and logs →</a></footer>
    </aside>
  );
}

const STATE_CLS: Record<string, string> = { running: "text-sky-700", done: "text-[#006c10]", paused: "text-[#7a5200]", failed: "text-[#a12324]", cancelled: "text-zinc-500" };
const Bar = ({ done, total }: { done: number; total: number }) => (
  <div className="mt-1 h-1.5 overflow-hidden rounded bg-zinc-100" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
    <div className="h-full bg-sky-600" style={{ width: `${(100 * done) / Math.max(1, total)}%` }} />
  </div>
);
const small = "rounded border border-zinc-300 bg-white px-2 py-0.5 text-xs hover:bg-zinc-50";

/** The jobs: scans, the reachability check and the OneTrust job. */
export function ActivityLists({ meta, limit }: { meta: Meta; limit: number }) {
  const a = useActivity();
  const [err, setErr] = useState<string | null>(null);
  const act = async (p: Promise<unknown>) => { setErr(null); try { await p; } catch (e: any) { setErr(e.message); } a.refresh(); };
  const runs = a.runs.slice(0, limit);
  return (
    <>
      {err && <p role="alert" className="text-xs text-[#a12324]">{err}</p>}
      <section aria-label="Compliance scans">
        <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-500">Compliance scans</h3>
        {runs.length === 0 ? <p className="text-xs text-zinc-500">No scans yet.</p> : (
          <ul className="space-y-2">{runs.map((r) => <RunItem key={r.id} run={r} cloud={!!meta.cloud} act={act} />)}</ul>
        )}
      </section>
      <section aria-label="Reachability check">
        <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-500">Reachability check</h3>
        {!a.check ? <p className="text-xs text-zinc-500">No check yet.</p> : <CheckItem job={a.check} act={act} />}
      </section>
      <section aria-label="OneTrust">
        <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-500">OneTrust</h3>
        {!a.oneTrust ? <p className="text-xs text-zinc-500">No OneTrust job yet.</p> : <OneTrustItem job={a.oneTrust} />}
      </section>
    </>
  );
}

function RunItem({ run: r, cloud, act }: { run: Run; cloud: boolean; act: (p: Promise<unknown>) => void }) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState<Run | null>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    const f = () => api<Run>(`/api/runs/${encodeURIComponent(r.id)}`).then((x) => live && setFull(x)).catch(() => undefined);
    f();
    const t = r.state === "running" ? setInterval(f, 2000) : undefined;
    return () => { live = false; if (t) clearInterval(t); };
  }, [open, r.state]);
  const resumable = r.state === "paused" || (!cloud && (r.state === "cancelled" || r.state === "failed"));
  return (
    <li className="rounded border border-zinc-200 p-2 text-xs" data-testid="activity-run">
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="inline-flex items-center gap-1 font-medium">
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}Scan {r.passId} → {r.jurisdiction}
        </button>
        <span className={STATE_CLS[r.state] ?? ""}>{r.state}</span>
        <span className="ml-auto tabular-nums text-zinc-600">{r.completed.length}/{r.siteIds.length} sites{r.failed.length ? ` · ${r.failed.length} failed` : ""}</span>
      </div>
      <div className="text-[11px] text-zinc-500">{fmtDate(r.startedAt)} · {r.id}</div>
      {r.state === "running" && <Bar done={r.completed.length} total={r.siteIds.length} />}
      {r.pauseReason && <p className="mt-1 text-[#7a5200]">{r.pauseReason}</p>}
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {r.state === "running" && <button type="button" className={small} onClick={() => act(post(`/api/runs/${encodeURIComponent(r.id)}/cancel`))}><Square size={9} className="mr-1 inline" />Stop</button>}
        {resumable && <button type="button" className={small} onClick={() => act(post(`/api/runs/${encodeURIComponent(r.id)}/resume`))}>Resume</button>}
        <a href={`/api/runs/${encodeURIComponent(r.id)}/diagnostics`} download className={small} title="A JSON file with the run's full log, location checks, failures by cause and settings, for troubleshooting">Diagnostics</a>
      </div>
      {open && (full ? <>
        {full.progress.map((p) => <div key={p.siteId} className="text-zinc-600">{p.siteId}: {p.step}</div>)}
        <RunLog run={full} />
      </> : <p className="mt-1 text-zinc-500">Loading the log…</p>)}
      {!open && r.logTail && r.logTail.length > 0 && <div className="mt-1 truncate font-mono text-[10px] text-zinc-500" title={r.logTail.at(-1)}>{r.logTail.at(-1)}</div>}
    </li>
  );
}

function CheckItem({ job, act }: { job: CheckJob; act: (p: Promise<unknown>) => void }) {
  const running = job.state === "running";
  const by = job.rows.reduce<Partial<Record<Verdict, number>>>((m, r) => ((m[r.verdict] = (m[r.verdict] ?? 0) + 1), m), {});
  return (
    <div className="rounded border border-zinc-200 p-2 text-xs" data-testid="activity-check">
      <div className="flex items-center gap-2">
        <span className="font-medium">Check of {job.label}</span>
        <span className={STATE_CLS[job.state] ?? ""}>{job.state}</span>
        <span className="ml-auto tabular-nums text-zinc-600">{job.rows.length}/{job.total}</span>
      </div>
      <div className="text-[11px] text-zinc-500">{fmtDate(job.finishedAt ?? job.startedAt)}</div>
      {running && <Bar done={job.rows.length} total={job.total} />}
      <div className="mt-1 flex flex-wrap gap-x-3">{VERDICT_ORDER.filter((v) => by[v]).map((v) => <span key={v} className={VERDICT[v].cls}>{VERDICT[v].label}: {by[v]}</span>)}</div>
      {job.error && <p className="mt-1 text-[#a12324]">{job.error}</p>}
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {running && <button type="button" className={small} onClick={() => act(post("/api/reachability/check/cancel"))}><Square size={9} className="mr-1 inline" />Stop</button>}
        <a href="#/reachability" className={small}>Results</a>
      </div>
    </div>
  );
}

function OneTrustItem({ job }: { job: OneTrustJobT }) {
  const p = job.progress;
  return (
    <div className="rounded border border-zinc-200 p-2 text-xs" data-testid="activity-onetrust">
      <div className="flex items-center gap-2">
        <span className="font-medium">{job.label}</span>
        <span className={STATE_CLS[job.state] ?? ""}>{job.state}</span>
        {p && <span className="ml-auto tabular-nums text-zinc-600">{p.step} {p.done}/{p.total}</span>}
      </div>
      <div className="text-[11px] text-zinc-500">{fmtDate(job.finishedAt ?? job.startedAt)} · by {job.by?.name}</div>
      {job.state === "running" && p && <Bar done={p.done} total={p.total} />}
      {job.ok !== undefined && <div className="mt-1">{job.ok} done{job.failed ? `, ${job.failed} failed` : ""}</div>}
      {job.errors?.map((e) => <p key={e.part} className="mt-1 text-[#7a5200]">{e.part}: {e.error}</p>)}
      {job.error && <p className="mt-1 text-[#a12324]">{job.error}</p>}
    </div>
  );
}
