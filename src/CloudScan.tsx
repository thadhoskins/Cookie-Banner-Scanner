// Cloud mode: scans run on the regional scanners (docs/SCANNERS.md). This file has the
// scanner status panel, the "Start a scan" form, the per-site and new-sites buttons, and the
// signed-in user's menu.
import { useState } from "react";
import { CheckCircle2, LogOut, Play, Server, TriangleAlert } from "lucide-react";

export interface ScannerStatusT { state: string; at: string; detail?: string; egress?: { country?: string; region?: string; matches: boolean; reason: string }; image?: { version: string; ruleSetVersion: string }; jobsDone: number }
export interface ScannerT { id: string; passId: string; jurisdiction?: string; label: string; region: string; maxTasks: number; status: ScannerStatusT | null }
export interface CloudMeta { scanners: ScannerT[]; homePass: string }
export interface UserT { name: string; email?: string; roles: string[] }

async function post<T>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const b = await r.json().catch(() => ({}));
  if (r.status === 401) { window.location.href = `/auth/login?next=${encodeURIComponent(location.pathname + location.hash)}`; throw new Error("Sign in to continue"); }
  if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
  return b as T;
}

const ago = (iso: string) => {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};

const STATE_TEXT: Record<string, string> = {
  starting: "Starting", ready: "Scanning", draining: "Finishing", stopped: "Idle (stopped after its queue emptied)",
  interrupted: "Interrupted (Spot); jobs went back to the queue", "egress-mismatch": "Location check failed", error: "Error",
};

export function ScannerPanel({ cloud }: { cloud: CloudMeta }) {
  return (
    <ul className="grid gap-2 sm:grid-cols-3">
      {cloud.scanners.map((s) => {
        const st = s.status;
        const bad = st?.state === "egress-mismatch" || st?.state === "error";
        return (
          <li key={s.id} className={`rounded border p-2.5 text-xs ${bad ? "border-[#dc3c3d]/40 bg-[#dc3c3d]/5" : "border-zinc-200 bg-white"}`}>
            <div className="flex items-center gap-1.5 text-sm font-medium"><Server size={14} className="text-zinc-500" /> {s.label} <span className="font-normal text-zinc-500">· {s.jurisdiction}</span></div>
            <div className="text-zinc-500">{s.region} · up to {s.maxTasks} task(s)</div>
            {st ? (
              <div className="mt-1 space-y-0.5">
                <div className={bad ? "text-[#a12324]" : "text-zinc-700"}>{bad ? <TriangleAlert size={12} className="mr-1 inline" /> : null}{STATE_TEXT[st.state] ?? st.state} · {ago(st.at)}</div>
                {st.egress && <div className={st.egress.matches ? "text-[#006c10]" : "text-[#a12324]"}>{st.egress.matches ? <CheckCircle2 size={12} className="mr-1 inline" /> : null}Location {st.egress.country ?? "?"}{st.egress.region ? `-${st.egress.region}` : ""}{st.egress.matches ? "" : `: ${st.egress.reason}`}</div>}
                {st.image && <div className="text-zinc-500">Image {st.image.version} · rules {st.image.ruleSetVersion}</div>}
              </div>
            ) : <div className="mt-1 text-zinc-500">Not run yet</div>}
          </li>
        );
      })}
    </ul>
  );
}

/** The Scans page form: locations, which sites, pages per site. */
export function CloudScanForm({ cloud, user, defaultMaxPages, onStarted }: { cloud: CloudMeta; user?: UserT; defaultMaxPages: number; onStarted: (runId: string) => void }) {
  const [passIds, setPassIds] = useState<string[]>(cloud.scanners.map((s) => s.passId));
  const [scope, setScope] = useState<"all" | "new">("all");
  const [maxPages, setMaxPages] = useState(String(defaultMaxPages));
  const [fresh, setFresh] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const admin = !!user?.roles.includes("admin");
  const toggle = (p: string) => setPassIds((xs) => (xs.includes(p) ? xs.filter((x) => x !== p) : [...xs, p]));
  const start = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await post<{ id: string; runs: { id: string; passId: string; siteIds: string[] }[] }>("/api/runs", { passIds, scope, maxPages: Number(maxPages), freshCrawl: fresh });
      setMsg({ ok: true, text: `Started ${r.runs.length} run(s): ${r.runs.map((x) => `${x.passId} (${x.siteIds.length} sites)`).join(", ")}. Scanners take a minute or two to start.` });
      onStarted(r.id);
    } catch (e: any) { setMsg({ ok: false, text: e.message }); }
    setBusy(false);
  };
  return (
    <div className="space-y-3">
      <ScannerPanel cloud={cloud} />
      <div className="flex flex-wrap items-end gap-3">
        <fieldset className="flex items-center gap-3 text-xs text-zinc-700">
          <legend className="sr-only">Locations</legend>
          {cloud.scanners.map((s) => (
            <label key={s.id} className="flex items-center gap-1"><input type="checkbox" checked={passIds.includes(s.passId)} onChange={() => toggle(s.passId)} /> {s.label}</label>
          ))}
        </fieldset>
        <label className="flex items-center gap-1.5 text-xs text-zinc-600">Sites
          <select className="rounded border border-zinc-300 px-2 py-1 text-sm" value={scope} onChange={(e) => setScope(e.target.value as "all" | "new")}>
            <option value="all">All active sites</option><option value="new">New sites only (no result there yet)</option>
          </select>
        </label>
        <label className="flex items-center gap-1.5 text-xs text-zinc-600">Pages per site <input type="number" min={1} max={50} className="w-16 rounded border border-zinc-300 px-2 py-1 text-sm" value={maxPages} onChange={(e) => setMaxPages(e.target.value)} /></label>
        <label className="flex items-center gap-1 text-xs text-zinc-600"><input type="checkbox" checked={fresh} onChange={(e) => setFresh(e.target.checked)} /> Rediscover pages</label>
        <button onClick={start} disabled={busy || !passIds.length || !admin} title={admin ? "" : "Only admins can start scans"}
          className="inline-flex items-center gap-1 rounded bg-zinc-900 px-3 py-1.5 text-sm text-white disabled:opacity-40"><Play size={14} /> {busy ? "Starting…" : "Start scan"}</button>
      </div>
      {msg && <p role="status" className={`text-sm ${msg.ok ? "text-zinc-800" : "text-[#a12324]"}`}>{msg.text}</p>}
    </div>
  );
}

/** "Scan this site" (every location) or "Scan the new sites", in cloud mode. */
export function CloudScanButton({ siteId, label, user }: { siteId?: string; label: string; user?: UserT }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const admin = !!user?.roles.includes("admin");
  const go = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await post<{ runs: { id: string; passId: string }[] }>("/api/runs", siteId ? { siteIds: [siteId] } : { scope: "new" });
      setMsg({ ok: true, text: `Queued in ${r.runs.map((x) => x.passId).join(", ")}. Results in a few minutes; see Scans.` });
    } catch (e: any) { setMsg({ ok: false, text: e.message }); }
    setBusy(false);
  };
  return (
    <span className="inline-flex flex-col items-end">
      <button type="button" onClick={go} disabled={busy || !admin} title={admin ? "Scan from every location's scanner" : "Only admins can start scans"}
        className="inline-flex items-center gap-1 rounded bg-zinc-900 px-3 py-1.5 text-sm text-white disabled:opacity-40"><Play size={14} /> {busy ? "Queuing…" : label}</button>
      {msg && <span role="status" className={`mt-1 max-w-xs text-right text-xs ${msg.ok ? "text-zinc-700" : "text-[#a12324]"}`}>{msg.text}</span>}
    </span>
  );
}

export function UserMenu({ user }: { user?: UserT }) {
  if (!user) return null;
  return (
    <span className="inline-flex items-center gap-2">
      <span title={user.email}>{user.name}{user.roles.includes("admin") ? " · admin" : ""}</span>
      <a href="/auth/logout" className="inline-flex items-center gap-1 text-sky-700"><LogOut size={12} /> Sign out</a>
    </span>
  );
}
