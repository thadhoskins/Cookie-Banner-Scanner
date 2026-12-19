import { useState } from "react";
import type { Run } from "./types";

/** A run's log: newest at the bottom, warnings and errors highlighted, with a filter and the diagnostics download. */
export function RunLog({ run }: { run: Run }) {
  const [problems, setProblems] = useState(false);
  const lines = (run.log ?? []).filter((l) => !problems || /\b(WARN|ERROR)\b/.test(l)).slice(-300);
  const warn = (run.log ?? []).filter((l) => /\bWARN\b/.test(l)).length, err = (run.log ?? []).filter((l) => /\bERROR\b/.test(l)).length;
  return (
    <div className="mt-2">
      <div className="mb-1 flex flex-wrap items-center gap-3 text-xs text-zinc-600">
        <label className="inline-flex items-center gap-1"><input type="checkbox" checked={problems} onChange={(e) => setProblems(e.target.checked)} /> Warnings and errors only</label>
        <span>{err} error(s), {warn} warning(s)</span>
        <a href={`/api/runs/${encodeURIComponent(run.id)}/diagnostics`} download className="ml-auto underline">Download diagnostics</a>
      </div>
      <pre className="max-h-72 overflow-auto rounded bg-zinc-900 p-2 text-[11px] text-zinc-100">
        {lines.map((l, i) => <div key={i} className={/\bERROR\b/.test(l) ? "text-red-300" : /\bWARN\b/.test(l) ? "text-amber-200" : ""}>{l}</div>)}
        {!lines.length && <div className="text-zinc-400">{problems ? "No warnings or errors." : "No log yet."}</div>}
      </pre>
    </div>
  );
}
