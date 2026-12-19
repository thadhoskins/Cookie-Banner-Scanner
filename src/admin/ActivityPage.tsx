// Admin > Activity and logs: every job (as in the Activity panel, in full), the server's
// structured log (local mode) and the OneTrust change log.
import { useState } from "react";
import { fmtDate, useDebounced, useLoad } from "../shared/api";
import type { Meta } from "../shared/types";
import { Card, Select } from "../shared/ui";
import { FilterBar } from "../shared/table";
import { useUrlState } from "../shared/url";
import { ActivityLists } from "../shell/activity";

interface LogEventT { t: string; level: "debug" | "info" | "warn" | "error"; event: string; msg: string; runId?: string; passId?: string; siteId?: string; host?: string }
interface AuditT { at: string; by: { name: string }; action: string; phase: string; jobId: string; ok?: number; failed?: number; error?: string; outcomes?: { domainName: string; success: boolean; message: string }[] }
const LEVEL_CLS: Record<string, string> = { error: "text-[#a12324]", warn: "text-[#7a5200]", info: "text-zinc-700", debug: "text-zinc-400" };

export function ActivityPage({ meta }: { meta: Meta }) {
  return (
    <div className="space-y-4">
      <Card title="Activity"><div className="grid gap-5 lg:grid-cols-3"><ActivityLists meta={meta} limit={10} /></div></Card>
      <LogCard />
      <AuditCard />
    </div>
  );
}

function LogCard() {
  const [level, setLevel] = useUrlState("level", "info");
  const [q, setQ] = useUrlState("q");
  const [hours, setHours] = useUrlState("hours", "24");
  const qd = useDebounced(q);
  const [n, setN] = useState(0);
  const logs = useLoad<{ events: LogEventT[]; note?: string }>(`/api/logs?limit=300&hours=${hours}${level !== "debug" ? `&level=${level}` : ""}${qd ? `&q=${encodeURIComponent(qd)}` : ""}`, [n]);
  return (
    <Card title="Server log" right={<button type="button" onClick={() => setN((x) => x + 1)} className="text-xs text-sky-700">Reload</button>}>
      <FilterBar q={q} setQ={setQ} placeholder="Search the log" filtering={!!q || level !== "info" || hours !== "24"} onClear={() => { setQ(""); setLevel("info"); setHours("24"); }}>
        <Select label="At least" value={level} onChange={setLevel} options={[["debug", "Debug"], ["info", "Info"], ["warn", "Warnings"], ["error", "Errors"]]} />
        <Select label="From the last" value={hours} onChange={setHours} options={[["1", "hour"], ["24", "day"], ["168", "week"]]} />
      </FilterBar>
      {logs.data?.note ? <p className="text-sm text-zinc-600">{logs.data.note}</p> : !logs.data ? <p className="text-sm text-zinc-500">{logs.error ?? "Loading…"}</p> : (
        <pre className="max-h-96 overflow-auto rounded bg-zinc-50 p-2 text-[11px]" data-testid="server-log">
          {logs.data.events.length === 0 && <div className="text-zinc-500">Nothing logged that matches.</div>}
          {logs.data.events.map((e, i) => (
            <div key={i} className={LEVEL_CLS[e.level]}>{e.t.replace("T", " ").slice(0, 19)} {e.level.toUpperCase().padEnd(5)} {e.event} {e.msg}{e.runId ? ` [${e.runId}]` : ""}</div>
          ))}
        </pre>
      )}
      <p className="mt-2 text-xs text-zinc-500">Also on the command line: <code>npm run logs</code>. Secrets, tokens and full IP addresses are never logged.</p>
    </Card>
  );
}

function AuditCard() {
  const audit = useLoad<{ entries: AuditT[] }>("/api/onetrust/audit?limit=50");
  return (
    <Card title="OneTrust changes">
      {!audit.data ? <p className="text-sm text-zinc-500">{audit.error ?? "Loading…"}</p> : audit.data.entries.length === 0 ? <p className="text-sm text-zinc-500">No changes made to OneTrust from here yet.</p> : (
        <table className="w-full text-sm" data-testid="onetrust-audit">
          <thead className="bg-zinc-50 text-left text-xs text-zinc-600"><tr><th className="px-2 py-1.5">When</th><th className="px-2">Who</th><th className="px-2">Change</th><th className="px-2">Result</th></tr></thead>
          <tbody>{audit.data.entries.map((e, i) => (
            <tr key={i} className="border-b border-zinc-100 align-top">
              <td className="px-2 py-1 text-xs text-zinc-600 whitespace-nowrap">{fmtDate(e.at)}</td>
              <td className="px-2 text-xs">{e.by.name}</td>
              <td className="px-2 text-xs">{e.action === "schedule" ? "Scan schedule" : e.action === "publish" ? "Script publishing" : e.action} · {e.phase}</td>
              <td className="px-2 text-xs">{e.error ? <span className="text-[#a12324]">{e.error}</span> : e.ok !== undefined ? `${e.ok} done${e.failed ? `, ${e.failed} failed` : ""}` : ""}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </Card>
  );
}
