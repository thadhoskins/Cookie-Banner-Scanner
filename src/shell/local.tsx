// LOCAL MODE ONLY. Where this machine's traffic appears to come from, which decides the
// location a local scan counts for. Shown in the Start dialog, on Settings and on Scanners.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Loader2, MapPin, RefreshCw } from "lucide-react";

interface PassVerdict { passId: string; ok: boolean; reason: string }
export interface EgressBody {
  egress: { ip?: string; country?: string; region?: string; city?: string; sources: { name: string; ok: boolean; country?: string; region?: string; error?: string }[]; checkedAt: string };
  passes: PassVerdict[];
  matchedPassId: string | null;
  skipped: boolean;
}
interface PassDef { id: string; label: string; network: string; jurisdiction: string }

interface Ctx {
  egress: EgressBody | null;
  checking: boolean;
  error: string | null;
  refresh: () => void;
  passes: PassDef[];
  matched?: PassDef;
}
const LocalScanContext = createContext<Ctx | null>(null);
/** The location check (local mode); null in the cloud. */
export const useLocalScan = () => useContext(LocalScanContext);

async function json<T>(url: string): Promise<T> {
  const r = await fetch(url);
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
  return b as T;
}

export function LocalScanProvider({ enabled, passes, children }: { enabled: boolean; passes: PassDef[]; children: ReactNode }) {
  const [egress, setEgress] = useState<EgressBody | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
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

  if (!enabled) return <>{children}</>;
  const matched = passes.find((p) => p.id === egress?.matchedPassId);
  return (
    <LocalScanContext.Provider value={{ egress, checking, error, refresh: () => check(true), passes, matched }}>
      {children}
    </LocalScanContext.Provider>
  );
}

export function place(e: EgressBody["egress"]): string {
  return [e.city, e.region, e.country].filter(Boolean).join(", ") || "Unknown";
}
export const passName = (p: { label: string }) => p.label.replace(/^\d+\.\s*/, "");

/** A badge: where the scanner's browser traffic appears to come from. Click to check again. */
export function LocationBadge() {
  const ctx = useLocalScan();
  if (!ctx) return null;
  const { egress, checking, error, refresh, matched } = ctx;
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
    <button type="button" onClick={refresh} title={title} aria-label={`Scanning from ${egress ? place(egress.egress) : "unknown"}. Click to check again.`}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${tone}`}>
      <MapPin size={12} aria-hidden />
      <span className="text-[11px] opacity-80">Scanning from</span>
      <span className="font-medium">{egress ? place(egress.egress) : error ? "Unknown" : "Checking…"}</span>
      <span className="opacity-80">·</span>
      <Icon size={12} className={!egress && !error ? "animate-spin" : ""} aria-hidden />
      <span>{unknown ? "location unknown" : matched ? passName(matched) : egress ? "no pass matches" : ""}</span>
      {checking && egress && <RefreshCw size={11} className="animate-spin opacity-70" aria-hidden />}
    </button>
  );
}

/** The location check in full: where this machine is, which pass it matches, and "Check location again". */
export function LocationPanel() {
  const ctx = useLocalScan();
  if (!ctx) return null;
  const { egress, refresh, checking, passes, matched } = ctx;
  return (
    <div className="rounded bg-zinc-50 p-2.5 text-sm" data-testid="location">
      <div className="text-xs text-zinc-500">This machine appears to be in</div>
      <div className="font-medium">{egress ? place(egress.egress) : "Checking…"}</div>
      {egress && (
        matched
          ? <div className="mt-1 text-xs text-[#006c10]">✓ Matches the {passName(matched)}: results will count for {matched.jurisdiction}.</div>
          : <div className="mt-1 text-xs text-[#7a5200]">No pass matches this location. Connect the VPN for the region you want to scan ({passes.filter((p) => p.id !== "us").map((p) => p.network.replace(/^VPN with an? /, "")).join("; ")}), then check again.</div>
      )}
      {egress && <ul className="mt-1 text-xs [overflow-wrap:anywhere]">
        {egress.passes.map((p) => <li key={p.passId} className={p.ok ? "text-[#006c10]" : "text-zinc-500"}>{p.ok ? "✓" : "✗"} {passes.find((x) => x.id === p.passId)?.label ?? p.passId}: {p.reason}</li>)}
      </ul>}
      <button type="button" onClick={refresh} className="mt-1.5 inline-flex items-center gap-1 text-xs text-sky-700">
        <RefreshCw size={11} className={checking ? "animate-spin" : ""} /> Check location again
      </button>
    </div>
  );
}
