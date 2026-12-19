// Cloud mode: scans run on the regional scanners (docs/SCANNERS.md). This file has the
// scanner status panel (Admin > Scanners) and the signed-in user's menu.
import { useState } from "react";
import { CheckCircle2, LogOut, Server, TriangleAlert } from "lucide-react";

export interface ScannerStatusT { state: string; at: string; detail?: string; egress?: { country?: string; region?: string; matches: boolean; reason: string }; image?: { version: string; ruleSetVersion: string }; jobsDone: number }
export type RegistrationStateT = "pending" | "approved" | "disabled" | "removed";
export interface ScannerT {
  id: string; passId: string; jurisdiction?: string; label: string; region: string; maxTasks: number; status: ScannerStatusT | null;
  /** Registration (scanners register themselves when deployed; an admin approves them). */
  state: RegistrationStateT; note?: string; registeredAt?: string; decidedBy?: string; decidedAt?: string; imageVersion?: string;
}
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

const REG_TEXT: Record<RegistrationStateT, string> = { approved: "Approved", pending: "Waiting for approval", disabled: "Disabled", removed: "Removed" };
const REG_STYLE: Record<RegistrationStateT, string> = {
  approved: "bg-[#006c10]/10 text-[#006c10]", pending: "bg-[#b35c00]/10 text-[#8a4600]", disabled: "bg-zinc-200 text-zinc-700", removed: "bg-zinc-100 text-zinc-500",
};

/** The scanners: registration state, last status and location check; approve or disable (admins). */
export function ScannerPanel({ cloud, user, onChange }: { cloud: CloudMeta; user?: UserT; onChange?: (scanners: ScannerT[]) => void }) {
  const admin = !!user?.roles.includes("admin");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const act = async (s: ScannerT, action: "approve" | "disable") => {
    const other = cloud.scanners.find((x) => x.id !== s.id && x.state === "approved" && x.passId === s.passId);
    const ask = action === "approve"
      ? `Approve scanner ${s.id} (${s.label}, ${s.region})? The hub will send it jobs and start its tasks.${other ? ` Scanner ${other.id} stops getting ${s.label} jobs.` : ""}`
      : `Disable scanner ${s.id} (${s.label}, ${s.region})? The hub stops sending it jobs. Runs already queued for it wait until it is approved again.`;
    if (!window.confirm(ask)) return;
    setBusy(s.id); setErr(null);
    try { const r = await post<{ scanners: ScannerT[] }>(`/api/scanners/${encodeURIComponent(s.id)}/${action}`, {}); onChange?.(r.scanners); }
    catch (e: any) { setErr(e.message); }
    setBusy(null);
  };
  const pending = cloud.scanners.filter((s) => s.state === "pending").length;
  return (
    <div className="space-y-1.5">
      {pending > 0 && <p role="status" className="text-xs text-[#8a4600]"><TriangleAlert size={12} className="mr-1 inline" />{pending} scanner(s) registered and waiting for an admin to approve them.</p>}
      <ul className="grid gap-2 sm:grid-cols-3">
        {cloud.scanners.map((s) => {
          const st = s.status;
          const bad = s.state === "approved" && (st?.state === "egress-mismatch" || st?.state === "error");
          return (
            <li key={s.id} className={`rounded border p-2.5 text-xs ${bad ? "border-[#dc3c3d]/40 bg-[#dc3c3d]/5" : s.state === "approved" ? "border-zinc-200 bg-white" : "border-dashed border-zinc-300 bg-zinc-50"}`}>
              <div className="flex items-center gap-1.5 text-sm font-medium"><Server size={14} className="text-zinc-500" /> {s.label} <span className="font-normal text-zinc-500">· {s.jurisdiction}</span>
                <span className={`ml-auto rounded px-1.5 py-0.5 text-[11px] font-normal ${REG_STYLE[s.state]}`}>{REG_TEXT[s.state]}</span></div>
              <div className="text-zinc-500">Scanner {s.id} · {s.region} · up to {s.maxTasks} task(s)</div>
              {s.note && s.state !== "approved" && <div className="mt-0.5 text-zinc-600">{s.note}</div>}
              {s.decidedBy && <div className="text-zinc-500">{REG_TEXT[s.state]} by {s.decidedBy}{s.decidedAt ? ` · ${ago(s.decidedAt)}` : ""}</div>}
              {st ? (
                <div className="mt-1 space-y-0.5">
                  <div className={bad ? "text-[#a12324]" : "text-zinc-700"}>{bad ? <TriangleAlert size={12} className="mr-1 inline" /> : null}{STATE_TEXT[st.state] ?? st.state} · {ago(st.at)}</div>
                  {st.egress && <div className={st.egress.matches ? "text-[#006c10]" : "text-[#a12324]"}>{st.egress.matches ? <CheckCircle2 size={12} className="mr-1 inline" /> : null}Location {st.egress.country ?? "?"}{st.egress.region ? `-${st.egress.region}` : ""}{st.egress.matches ? "" : `: ${st.egress.reason}`}</div>}
                  {st.image && <div className="text-zinc-500">Image {st.image.version} · rules {st.image.ruleSetVersion}</div>}
                </div>
              ) : <div className="mt-1 text-zinc-500">Not run yet{s.registeredAt ? ` · registered ${ago(s.registeredAt)}` : ""}</div>}
              {admin && (s.state === "pending" || s.state === "disabled") && (
                <button onClick={() => act(s, "approve")} disabled={busy === s.id} className="mt-1.5 inline-flex items-center gap-1 rounded bg-zinc-900 px-2 py-1 text-xs text-white disabled:opacity-40"><CheckCircle2 size={12} /> Approve</button>
              )}
              {admin && s.state === "approved" && (
                <button onClick={() => act(s, "disable")} disabled={busy === s.id} className="mt-1.5 rounded border border-zinc-300 px-2 py-1 text-xs text-zinc-700 disabled:opacity-40">Disable</button>
              )}
            </li>
          );
        })}
      </ul>
      {err && <p role="alert" className="text-xs text-[#a12324]">{err}</p>}
    </div>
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
