// Admin > Settings: how findings count, this machine's location (local mode), and the
// scanner and module settings in force (read-only; they come from the environment).
import type { ReactNode } from "react";
import { useLoad } from "../shared/api";
import { useCountMode } from "../shared/countMode";
import type { Meta } from "../shared/types";
import { Card } from "../shared/ui";
import { LocationPanel } from "../shell/local";

interface OneTrustStatus { configured: boolean; host?: string; missing: string[]; error?: string; writes: boolean; canWrite: boolean; canRefresh: boolean }

export function SettingsPage({ meta }: { meta: Meta }) {
  const { mode, pickMode } = useCountMode();
  const ot = useLoad<OneTrustStatus>("/api/onetrust/status");
  const s = meta.settings;
  const row = (k: string, v: ReactNode) => <><dt className="text-zinc-500">{k}</dt><dd>{v}</dd></>;
  return (
    <div className="space-y-4">
      <Card title="Which findings count">
        <div role="group" aria-label="Which findings count toward status" className="inline-flex overflow-hidden rounded border border-zinc-300 text-sm">
          {([["all", "All findings"], ["confirmed", "Confirmed only"]] as const).map(([k, l]) => (
            <button key={k} type="button" onClick={() => pickMode(k)} aria-pressed={mode === k}
              className={`px-3 py-1 ${mode === k ? "bg-zinc-900 text-white" : "bg-white text-zinc-600 hover:bg-zinc-100"}`}>{l}</button>
          ))}
        </div>
        <p className="mt-2 text-xs text-zinc-500">All findings: any high finding makes a site non-compliant. Confirmed only: findings that are likely, need a check by hand, or are about configuration or the scanner don't count; a site with only those is Needs review. Remembered in this browser.</p>
      </Card>
      {meta.localMode && <Card title="Location check"><LocationPanel /></Card>}
      <Card title="Scanning">
        <dl className="grid grid-cols-[14rem_1fr] gap-x-3 gap-y-1 text-sm">
          {row("Mode", meta.cloud ? "Cloud: regional scanners" : "Local: this machine")}
          {row("Pages per site (default)", s.maxPages)}
          {row("Sites at a time", s.concurrency)}
          {row("Check reachability first (default)", s.reachabilityCheck ?? true ? "Yes" : "No")}
          {row("Offline after", `${s.dead?.offline ?? 3} failures in a row`)}
          {row("Dead after", `${s.dead?.failures ?? 3} failures in a row`)}
          {row("Rule set", meta.ruleSetVersion)}
          {row("Cookie knowledge base", Object.entries(meta.kb ?? {}).map(([k, v]) => `${k} ${v}`).join(" · ") || "—")}
          {row("Version", `${meta.version?.app ?? "?"}${meta.version?.build ? ` (build ${meta.version.build})` : ""}`)}
        </dl>
        <p className="mt-2 text-xs text-zinc-500">These come from the server's environment (.env locally; the deployment config in AWS). docs/DEPLOYMENT.md lists them.</p>
      </Card>
      <Card title="OneTrust module">
        {!ot.data ? <p className="text-sm text-zinc-500">{ot.error ?? "Loading…"}</p> : (
          <dl className="grid grid-cols-[14rem_1fr] gap-x-3 gap-y-1 text-sm" data-testid="onetrust-settings">
            {row("Connected", ot.data.configured ? `Yes (${ot.data.host})` : `No${ot.data.missing.length ? `: missing ${ot.data.missing.join(", ")}` : ""}`)}
            {ot.data.error && row("Error", <span className="text-[#a12324]">{ot.data.error}</span>)}
            {row("Changes to OneTrust", ot.data.writes ? "On" : "Off (ONETRUST_WRITES=false)")}
            {row("You can change OneTrust", ot.data.canWrite ? "Yes" : "No (OneTrust admin group only)")}
            {row("You can refresh OneTrust data", ot.data.canRefresh ? "Yes" : "No")}
          </dl>
        )}
      </Card>
    </div>
  );
}
