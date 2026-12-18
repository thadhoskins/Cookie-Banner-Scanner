// LOCAL MODE ONLY. Shows where this machine's traffic appears to come from, and lets the
// user start a scan from it. Remove this file (and its three uses in App.tsx) once the
// regional scanners run each jurisdiction from its own region (docs/DESIGN.md §3b).
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Loader2, MapPin, Play, RefreshCw, X } from "lucide-react";

interface PassVerdict { passId: string; ok: boolean; reason: string }
interface EgressBody {
  egress: { ip?: string; country?: string; region?: string; city?: string; sources: { name: string; ok: boolean; country?: string; region?: string; error?: string }[]; checkedAt: string };
  passes: PassVerdict[];
  matchedPassId: string | null;
  skipped: boolean;
}
interface PassDef { id: string; label: string; network: string; jurisdiction: string }
interface RunLite { id: string; state: string; passId: string; siteIds: string[]; completed: string[]; pauseReason?: string }

interface Ctx {
  egress: EgressBody | null;
  checking: boolean;
  error: string | null;
  refresh: () => void;
  passes: PassDef[];
  activeRun: RunLite | null;
  start: (opts: { passId: string; siteIds?: string[]; maxPages?: number; quickCheck?: boolean; scope?: "new" }) => Promise<void>;
}
const LocalScanContext = createContext<Ctx | null>(null);
const useLocalScan = () => useContext(LocalScanContext);

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
  return b as T;
}

export function LocalScanProvider({ enabled, passes, activeRunId, children }: { enabled: boolean; passes: PassDef[]; activeRunId: string | null; children: ReactNode }) {
  const [egress, setEgress] = useState<EgressBody | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(activeRunId);
  const [activeRun, setActiveRun] = useState<RunLite | null>(null);
  const last = useRef(0);

  const check = useCallback(async (fresh: boolean) => {
    setChecking(true);
    try {
      setEgress(await json<EgressBody>(`/api/egress${fresh ? "?refresh=1" : ""}`));
      setError(null);
    } catch (e: any) { setError(e.message); }
    last.current = Date.now();
    setChecking(false);
  }, []);

  // Check on load, every minute, and when the window regains focus (e.g. after switching VPN).
  // The server answers from its cache while the public IP is unchanged (app.ts /api/egress).
  useEffect(() => {
    if (!enabled) return;
    check(false);
    const t = setInterval(() => check(false), 60_000);
    // Not a fresh lookup: the server asks the location services again only if the public IP changed.
    const onFocus = () => { if (Date.now() - last.current > 15_000) check(false); };
    window.addEventListener("focus", onFocus);
    return () => { clearInterval(t); window.removeEventListener("focus", onFocus); };
  }, [enabled, check]);

  useEffect(() => { if (activeRunId) setRunId(activeRunId); }, [activeRunId]);

  // Follow the active run until it stops.
  useEffect(() => {
    if (!runId) return;
    let live = true;
    const poll = async () => {
      try {
        const r = await json<RunLite>(`/api/runs/${runId}`);
        if (!live) return;
        setActiveRun(r);
        if (r.state !== "running") { setRunId(null); setTimeout(() => live && setActiveRun(null), 8000); }
      } catch { /* ignore */ }
    };
    poll();
    const t = setInterval(poll, 3000);
    return () => { live = false; clearInterval(t); };
  }, [runId]);

  const start = useCallback(async (opts: { passId: string; siteIds?: string[]; maxPages?: number; quickCheck?: boolean; scope?: "new" }) => {
    const r = await json<RunLite>("/api/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(opts) });
    setRunId(r.id);
    setActiveRun(r);
  }, []);

  if (!enabled) return <>{children}</>;
  return (
    <LocalScanContext.Provider value={{ egress, checking, error, refresh: () => check(true), passes, activeRun, start }}>
      {children}
    </LocalScanContext.Provider>
  );
}

function place(e: EgressBody["egress"]): string {
  return [e.city, e.region, e.country].filter(Boolean).join(", ") || "Unknown";
}

/** Header badge: where the scanner's browser traffic appears to come from. */
export function LocationBadge() {
  const ctx = useLocalScan();
  if (!ctx) return null;
  const { egress, checking, error, refresh, passes } = ctx;
  const matched = passes.find((p) => p.id === egress?.matchedPassId);
  const unknown = !!error || (egress && !egress.egress.sources.some((s) => s.ok));
  const tone = !egress && !error ? "border-zinc-200 bg-zinc-50 text-zinc-600"
    : unknown ? "border-zinc-300 bg-zinc-100 text-zinc-700"
    : matched ? "border-[#0aac23]/40 bg-[#0aac23]/10 text-[#006c10]"
    : "border-[#fbb315]/60 bg-[#fbb315]/15 text-[#7a5200]";
  const Icon = !egress && !error ? Loader2 : unknown ? AlertTriangle : matched ? CheckCircle2 : AlertTriangle;
  const title = egress
    ? `Checked ${new Date(egress.egress.checkedAt).toLocaleTimeString()}\n${egress.egress.sources.map((s) => `${s.name}: ${s.ok ? `${s.country}${s.region ? "-" + s.region : ""}` : s.error ?? "no answer"}`).join("\n")}${egress.egress.ip ? `\nIP ${egress.egress.ip}` : ""}\nClick to check again`
    : error ?? "Checking…";
  return (
    <button onClick={refresh} title={title} aria-label={`Scanning from ${egress ? place(egress.egress) : "unknown"}. Click to check again.`}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${tone}`}>
      <MapPin size={12} aria-hidden />
      <span className="text-[11px] opacity-80">Scanning from</span>
      <span className="font-medium">{egress ? place(egress.egress) : error ? "Unknown" : "Checking…"}</span>
      <span className="opacity-80">·</span>
      <Icon size={12} className={!egress && !error ? "animate-spin" : ""} aria-hidden />
      <span>{unknown ? "location unknown" : matched ? matched.label.replace(/^\d+\.\s*/, "") : egress ? "no pass matches" : ""}</span>
      {checking && egress && <RefreshCw size={11} className="animate-spin opacity-70" aria-hidden />}
    </button>
  );
}

/** Small header indicator for a running scan. */
export function RunIndicator() {
  const ctx = useLocalScan();
  const r = ctx?.activeRun;
  if (!r) return null;
  return (
    <a href="#/runs" className="inline-flex items-center gap-1 text-xs text-sky-700">
      {r.state === "running" ? <RefreshCw size={12} className="animate-spin" /> : null}
      {r.state === "running" ? `Scanning ${r.completed.length}/${r.siteIds.length}` : r.state === "paused" ? "Scan paused" : `Scan ${r.state}`}
    </a>
  );
}

/** "Scan now": starts the pass that matches this machine's current location. */
export function ScanNowButton({ siteId, siteName, totalSites, deadSites = 0, defaultMaxPages, defaultQuickCheck = true, label = "Scan now", compact, initialScope }: {
  siteId?: string; siteName?: string; totalSites?: number; deadSites?: number; defaultMaxPages: number; defaultQuickCheck?: boolean; label?: string; compact?: boolean;
  /** Which "What to scan" option starts picked. */
  initialScope?: "site" | "all" | "new";
}) {
  const ctx = useLocalScan();
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<"site" | "all" | "new">(initialScope ?? (siteId ? "site" : "all"));
  const [maxPages, setMaxPages] = useState(String(defaultMaxPages));
  const [quick, setQuick] = useState(defaultQuickCheck);
  // Rechecks and "Mark as dead" change this while the page is open, so read it again on open.
  const [deadNow, setDeadNow] = useState<number | null>(null);
  const [unscanned, setUnscanned] = useState<Record<string, number>>({});
  useEffect(() => {
    if (!open) return;
    json<{ deadSites?: number; unscanned?: Record<string, number> }>("/api/meta").then((m) => { setDeadNow(m.deadSites ?? 0); setUnscanned(m.unscanned ?? {}); }).catch(() => undefined);
  }, [open]);
  const dead = deadNow ?? deadSites;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { setScope(initialScope ?? (siteId ? "site" : "all")); }, [siteId, initialScope]);
  if (!ctx) return null;
  const { egress, refresh, checking, passes, activeRun, start } = ctx;
  const running = activeRun?.state === "running";
  const matched = passes.find((p) => p.id === egress?.matchedPassId);

  const go = async () => {
    if (!matched) return;
    setBusy(true); setMsg(null);
    try {
      await start({ passId: matched.id, siteIds: scope === "site" && siteId ? [siteId] : undefined, scope: scope === "new" ? "new" : undefined, maxPages: Number(maxPages) || undefined, quickCheck: quick });
      setOpen(false);
      window.location.hash = "/runs";
    } catch (e: any) { setMsg(e.message); }
    setBusy(false);
  };

  return (
    <div className="relative inline-block">
      <button onClick={() => setOpen(!open)} disabled={running}
        title={running ? "A scan is already running" : undefined}
        className={`inline-flex items-center gap-1 rounded bg-zinc-900 text-white disabled:opacity-40 ${compact ? "px-2.5 py-1 text-xs" : "px-3 py-1.5 text-sm"}`}>
        <Play size={compact ? 12 : 14} aria-hidden /> {label}
      </button>
      {open && (
        <div role="dialog" aria-label="Start a scan" className="absolute right-0 z-20 mt-2 w-96 rounded-lg border border-zinc-200 bg-white p-4 text-sm shadow-lg">
          <div className="mb-3 flex items-center justify-between">
            <div className="font-semibold">Start a scan from this machine</div>
            <button onClick={() => setOpen(false)} aria-label="Close" className="text-zinc-500"><X size={14} /></button>
          </div>
          <div className="mb-3 rounded bg-zinc-50 p-2.5">
            <div className="text-xs text-zinc-500">This machine appears to be in</div>
            <div className="font-medium">{egress ? place(egress.egress) : "Checking…"}</div>
            {egress && (
              matched
                ? <div className="mt-1 text-xs text-[#006c10]">✓ Matches the {matched.label.replace(/^\d+\.\s*/, "")}: results will count for {matched.jurisdiction}.</div>
                : <div className="mt-1 text-xs text-[#7a5200]">No pass matches this location. Connect the VPN for the region you want to scan ({passes.filter((p) => p.id !== "us").map((p) => p.network.replace(/^VPN with an? /, "")).join("; ")}), then check again.</div>
            )}
            <button onClick={refresh} className="mt-1.5 inline-flex items-center gap-1 text-xs text-sky-700">
              <RefreshCw size={11} className={checking ? "animate-spin" : ""} /> Check location again
            </button>
          </div>
          <fieldset className="mb-3 space-y-1">
            <legend className="mb-1 text-xs text-zinc-500">What to scan</legend>
            {siteId && (
              <label className="flex items-center gap-2"><input type="radio" checked={scope === "site"} onChange={() => setScope("site")} /> This site{siteName ? ` (${siteName})` : ""}</label>
            )}
            <label className="flex items-center gap-2"><input type="radio" checked={scope === "all"} onChange={() => setScope("all")} /> All sites{totalSites !== undefined ? ` (${totalSites - dead})` : ""}</label>
            <label className="flex items-center gap-2" title="Sites with no scan from this location yet, for example ones added since the last pass.">
              <input type="radio" checked={scope === "new"} onChange={() => setScope("new")} disabled={!!matched && unscanned[matched.jurisdiction] === 0} />
              New sites only{matched ? ` (${unscanned[matched.jurisdiction] ?? "…"} not yet scanned in ${matched.jurisdiction})` : ": not yet scanned from this location"}
            </label>
            {scope === "all" && dead > 0 && <p className="pl-6 text-xs text-zinc-500">{dead} site(s) marked dead are skipped. Recheck them on the Unreachable tab.</p>}
          </fieldset>
          <label className="mb-3 flex items-start gap-2 text-xs text-zinc-600">
            <input type="checkbox" className="mt-0.5" checked={quick} onChange={(e) => setQuick(e.target.checked)} />
            <span>Quick check first: one plain request to each site, and skip the ones whose name doesn't resolve or that refuse connections.</span>
          </label>
          <label className="mb-3 flex items-center gap-2 text-xs text-zinc-600">
            Pages per site
            <input type="number" min={1} max={50} value={maxPages} onChange={(e) => setMaxPages(e.target.value)} className="w-16 rounded border border-zinc-300 px-2 py-1 text-sm" />
          </label>
          <button onClick={go} disabled={!matched || busy}
            className="inline-flex w-full items-center justify-center gap-1 rounded bg-zinc-900 px-3 py-2 text-sm text-white disabled:opacity-40">
            <Play size={14} /> {busy ? "Starting…" : matched ? `Start ${matched.label.replace(/^\d+\.\s*/, "")}` : "Start"}
          </button>
          <p className="mt-2 text-xs text-zinc-500">The scan checks the location again before it starts, and pauses if it changes partway through.</p>
          {msg && <p className="mt-2 text-xs text-[#a12324]">{msg}</p>}
        </div>
      )}
    </div>
  );
}
