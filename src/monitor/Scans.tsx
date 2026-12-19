import { useEffect, useRef, useState } from "react";
import { Play, Square } from "lucide-react";
import { type Meta, type Run, type PageOf } from "../shared/types";
import { post, useLoad, fmtDate } from "../shared/api";
import { Card } from "../shared/ui";
import { useServerList } from "../shared/list";
import { RunLog } from "../shared/RunLog";
import { useStart } from "../shell/start";
import { useActivity } from "../shell/activity";
// ------------------------------------------------------------------ scans (runs)

export function RunsView({ meta }: { meta: Meta }) {
  const runs = useServerList<PageOf<Run>>("runs", "/api/runs", {}, { defaultSize: 25 });
  const start = useStart();
  const activity = useActivity();
  const [msg, setMsg] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(meta.activeRun);
  const active = useLoad<Run>(activeId ? `/api/runs/${activeId}` : null);
  // A scan started from the Start menu shows here too.
  const runningId = activity.runs.find((r) => r.state === "running")?.id;
  useEffect(() => { if (runningId && !activeId) setActiveId(runningId); runs.reload(); }, [runningId]);
  useEffect(() => {
    if (!activeId) return;
    const t = setInterval(() => { active.reload(); runs.reload(); }, 2000);
    return () => clearInterval(t);
  }, [activeId]);
  const watched = useRef<string | null>(null); // runs opened with "Log" stay open
  useEffect(() => { if (active.data && active.data.state !== "running" && watched.current !== activeId) setTimeout(() => setActiveId(null), 2500); }, [active.data?.state]);
  const resume = async (id: string) => { try { const r = await post<Run>(`/api/runs/${id}/resume`); setActiveId(r.id); activity.refresh(); } catch (e: any) { setMsg(e.message); } };
  const cancel = async (id: string) => { try { await post(`/api/runs/${id}/cancel`); activity.refresh(); } catch (e: any) { setMsg(e.message); } };
  const run = active.data;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" disabled={!start.can.scan} title={start.can.why} onClick={() => start.open({ kind: "scan" })}
          className="inline-flex items-center gap-1 rounded bg-zinc-900 px-3 py-1.5 text-sm text-white disabled:opacity-40"><Play size={14} /> Start a scan…</button>
        <span className="text-xs text-zinc-500">Or use Start at the top of any page. Running scans also show in Activity.</span>
        {msg && <p role="alert" className="text-sm text-[#a12324]">{msg}</p>}
      </div>
      {run && (
        <Card title={`Run ${run.id}`} right={<span className="text-xs">{run.state}{run.state === "running" && <button onClick={() => cancel(run.id)} className="ml-2 inline-flex items-center gap-1 rounded border border-zinc-300 px-2 py-0.5"><Square size={10} /> Stop</button>}</span>}>
          <div className="mb-2 text-sm">{run.completed.length} / {run.siteIds.length} sites done{run.failed.length ? ` · ${run.failed.length} failed` : ""}</div>
          <div className="mb-2 h-2 w-full rounded-full bg-zinc-100"><div className="h-2 rounded-full bg-zinc-800" style={{ width: `${(run.completed.length / Math.max(1, run.siteIds.length)) * 100}%` }} /></div>
          {run.pauseReason && <p className="mb-2 text-sm text-[#7a5200]">{run.pauseReason}</p>}
          {run.progress.map((p) => <div key={p.siteId} className="text-xs text-zinc-600">{p.siteId}: {p.step}</div>)}
          <RunLog run={run} />
        </Card>
      )}
      <Card title="Past runs">
        {!runs.data?.total ? <p className="text-sm text-zinc-500">No runs yet.</p> : <div id={runs.anchor}>{runs.pager}
          <table className="w-full text-sm">
            <thead className="bg-zinc-50 text-left text-xs text-zinc-600"><tr><th className="px-2 py-1.5">Started</th><th className="px-2">Pass</th><th className="px-2">State</th><th className="px-2">Sites</th><th className="px-2">Location</th><th /></tr></thead>
            <tbody>
              {runs.rows.map((r) => (
                <tr key={r.id} className="border-b border-zinc-100">
                  <td className="px-2 py-1.5 text-zinc-600">{fmtDate(r.startedAt)}</td><td className="px-2">{r.passId} → {r.jurisdiction}</td>
                  <td className="px-2">{r.state}{r.pauseReason && <div className="text-xs text-[#7a5200]">{r.pauseReason}</div>}</td>
                  <td className="px-2 tabular-nums">{r.completed.length}/{r.siteIds.length}</td>
                  <td className="px-2 text-xs text-zinc-600">{r.egress?.country ?? ""}{r.egress?.region ? `-${r.egress.region}` : ""}</td>
                  <td className="px-2 text-right">
                    {(r.state === "paused" || (!meta.cloud && (r.state === "cancelled" || r.state === "failed"))) && !activeId && <button onClick={() => resume(r.id)} className="rounded border border-zinc-300 px-2 py-0.5 text-xs">Resume</button>}
                    {r.state === "running" && r.id !== activeId && <button onClick={() => setActiveId(r.id)} className="rounded border border-zinc-300 px-2 py-0.5 text-xs">Watch</button>}
                    {r.state !== "running" && r.id !== activeId && <button onClick={() => { watched.current = r.id; setActiveId(r.id); }} className="ml-1 rounded border border-zinc-300 px-2 py-0.5 text-xs">Log</button>}
                    <a href={`/api/runs/${encodeURIComponent(r.id)}/diagnostics`} download className="ml-1 rounded border border-zinc-300 px-2 py-0.5 text-xs" title="A JSON file with the run's full log, location checks, failures by cause and settings, for troubleshooting">Diagnostics</a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {runs.bottomPager}</div>}
      </Card>
    </div>
  );
}


