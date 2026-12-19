import { type ReactNode } from "react";
import { AlertTriangle, Ban, CheckCircle2, CircleDashed, CornerUpRight, Eye, Globe, HelpCircle, WifiOff, XCircle } from "lucide-react";
import { type Status, type Confidence, type CountMode, type Severity, type Summary, type Health, type Hop, type HealthRulesT } from "./types";
import { fmtDate } from "./api";
export function RedirectChain({ hops, className = "" }: { hops: Hop[]; className?: string }) {
  return (
    <ol className={`space-y-0.5 ${className}`} aria-label="Redirect chain">
      {hops.map((h, i) => {
        const end = i === hops.length - 1;
        const bad = !!h.error || (h.status ?? 0) >= 400;
        return (
          <li key={i} className="flex items-baseline gap-1.5">
            <span className="w-4 shrink-0 text-right text-zinc-400">{i === 0 ? "" : "→"}</span>
            <span className="break-all font-mono">{h.url}</span>
            <span className={`shrink-0 whitespace-nowrap ${bad ? "font-medium text-[#a12324]" : "text-zinc-500"}`}>
              {h.error ? h.error.replace(/^net::/, "") : h.status ?? ""}{h.via === "script" ? (h.status || h.error ? ", " : "") + "script redirect" : ""}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
// "Count" switch: all findings, or confirmed compliance findings only. Views remount when it changes.
export let COUNT_MODE: CountMode = "all";
export function setCountMode(m: CountMode) { COUNT_MODE = m; }
export const shown = (x?: { status: Status; statusConfirmed?: Status }): Status | undefined =>
  x ? (COUNT_MODE === "confirmed" ? x.statusConfirmed ?? x.status : x.status) : undefined;

export const CONFIDENCE: Record<Confidence, { label: string; cls: string; help: string }> = {
  confirmed: { label: "Confirmed", cls: "text-zinc-700 ring-zinc-300", help: "Seen directly. Any cookie category came from the site's OneTrust, the reviewed overrides, or the vendor's own domain." },
  likely: { label: "Likely", cls: "text-zinc-600 ring-zinc-200 border-dashed", help: "Seen directly, but a cookie's category was inferred from its name only." },
  check: { label: "Check by hand", cls: "text-zinc-600 ring-zinc-200 border-dotted", help: "Depends on the scanner recognising a banner, button or link. It may have missed it." },
};
export const ConfidenceBadge = ({ c }: { c?: Confidence }) => {
  const x = CONFIDENCE[c ?? "likely"];
  return <span title={x.help} className={`rounded border px-1.5 py-0.5 text-[11px] ring-0 ${x.cls}`}>{x.label}</span>;
};
export const KB_MATCH: Record<string, string> = { reviewed: "reviewed list", domain: "vendor domain", name: "by name", generic: "name too generic", none: "" };

export const cookieHref = (key: string) => `#/cookies/${encodeURIComponent(key)}`;

// Status palette: good / warning / critical; non-compliance states are neutral. Always icon + label.
export const STATUS: Record<Status, { label: string; cls: string; dot: string; Icon: typeof CheckCircle2 }> = {
  "compliant": { label: "Compliant", cls: "bg-[#0aac23]/10 text-[#006c10] ring-[#0aac23]/30", dot: "#0aac23", Icon: CheckCircle2 },
  "at-risk": { label: "At risk", cls: "bg-[#fbb315]/15 text-[#7a5200] ring-[#fbb315]/50", dot: "#fbb315", Icon: AlertTriangle },
  "non-compliant": { label: "Non-compliant", cls: "bg-[#dc3c3d]/10 text-[#a12324] ring-[#dc3c3d]/30", dot: "#dc3c3d", Icon: XCircle },
  "not-testable": { label: "Not testable", cls: "bg-zinc-100 text-zinc-700 ring-zinc-300", dot: "#8a8a8a", Icon: Ban },
  "redirected": { label: "Redirected", cls: "bg-violet-50 text-violet-800 ring-violet-200", dot: "#9b87d6", Icon: CornerUpRight },
  "not-live": { label: "Not live", cls: "bg-zinc-100 text-zinc-500 ring-zinc-200", dot: "#c2c2c2", Icon: CircleDashed },
  "unknown": { label: "Unknown", cls: "bg-zinc-100 text-zinc-600 ring-zinc-300", dot: "#a3a3a3", Icon: HelpCircle },
  "reference": { label: "Reference", cls: "bg-sky-50 text-sky-800 ring-sky-200", dot: "#6aa6d6", Icon: Globe },
  "needs-review": { label: "Needs review", cls: "bg-white text-zinc-700 ring-zinc-400 border border-dashed border-zinc-400", dot: "#6b6b6b", Icon: Eye },
};
export const STATUS_ORDER: Status[] = ["non-compliant", "at-risk", "needs-review", "compliant", "not-testable", "unknown", "redirected", "not-live", "reference"];
export const SEV: Record<Severity, string> = {
  critical: "bg-[#dc3c3d] text-white", high: "bg-[#dc3c3d] text-white", medium: "bg-[#fbb315] text-[#0b0b0b]",
  low: "bg-zinc-200 text-zinc-800", info: "bg-zinc-100 text-zinc-600",
};
export const SEV_ORDER: Severity[] = ["critical", "high", "medium", "low", "info"];

export function StatusBadge({ status }: { status?: Status }) {
  if (!status) return <span className="text-zinc-400 text-xs">not scanned</span>;
  const s = STATUS[status];
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ring-1 whitespace-nowrap ${s.cls}`}>
      <s.Icon size={12} aria-hidden /> {s.label}
    </span>
  );
}
/** Dead / failing marker; nothing for an active site. */
export const isOffline = (h?: Health, rules?: HealthRulesT) => !!h && (h.state === "dead" || h.failures >= (rules?.offline ?? 3));
export const OFFLINE_HELP = (rules?: HealthRulesT) => `Offline: the site failed to load ${rules?.offline ?? 3} scans or checks in a row. Sites and Site inventory hide offline sites unless you choose to show them. It stays offline until a scan or check reaches it again.`;

/** The Sites and Site inventory "Show" filter: online sites (the default), offline sites, or all. */
export function OnlineSelect({ value, onChange, all, offline }: { value: string; onChange: (v: string) => void; all?: number; offline?: number }) {
  const n = (x?: number) => (x === undefined ? "" : ` (${x})`);
  return <Select label="Show" value={value} onChange={onChange}
    options={[["online", `Online sites${n(all === undefined || offline === undefined ? undefined : all - offline)}`], ["offline", `Offline sites${n(offline)}`], ["all", `All sites${n(all)}`]]} />;
}

export function HealthBadge({ h, rules }: { h?: Health; rules?: HealthRulesT }) {
  if (!h || h.state === "active") return null;
  if (h.state === "dead") return <span title={h.deadReason} className="inline-flex items-center gap-1 rounded-full bg-zinc-800 px-2 py-0.5 text-[11px] font-medium text-white whitespace-nowrap"><Ban size={11} aria-hidden /> Dead{h.deadBy === "manual" ? " (by hand)" : ""}</span>;
  if (isOffline(h, rules)) return <span title={`${OFFLINE_HELP(rules)} Failed ${h.failures} time(s) in a row${h.firstFailureAt ? ` since ${fmtDate(h.firstFailureAt)}` : ""}; marked dead after ${rules?.failures ?? 3}.`}
    className="inline-flex items-center gap-1 rounded-full bg-zinc-200 px-2 py-0.5 text-[11px] font-medium text-zinc-700 whitespace-nowrap"><WifiOff size={11} aria-hidden /> Offline</span>;
  return <span title={`Failed ${h.failures} time(s) in a row${h.firstFailureAt ? ` since ${fmtDate(h.firstFailureAt)}` : ""}. Tagged offline after ${rules?.offline ?? 3}, marked dead after ${rules?.failures ?? 3}.`}
    className="inline-flex items-center gap-1 rounded-full bg-[#fff4d6] px-2 py-0.5 text-[11px] font-medium text-[#7a5200] ring-1 ring-[#e8c46b] whitespace-nowrap"><AlertTriangle size={11} aria-hidden /> Failing {h.failures} of {rules?.failures ?? 3}</span>;
}

/** One line under a status badge: where a redirected site goes, or that a redirect is broken. */
export const HOST_SWITCH_HELP = "Host switch: visitors end up on another host of the same domain. A cookie banner set up for one host may not show, or may not keep the visitor's choice, on the other. Not a failure; check the banner's domain setup.";
export const HostSwitchMark = () => <span title={HOST_SWITCH_HELP} className="ml-1 rounded bg-sky-50 px-1 text-[10px] font-medium text-sky-800 ring-1 ring-sky-200">host switch</span>;

export function StatusNote({ x }: { x?: Summary }) {
  if (!x) return null;
  const sw = x.redirect?.sameDomain ? <HostSwitchMark /> : null;
  if (x.status === "redirected" && x.redirect) {
    const label = <>→ {x.redirect.host}</>;
    return <>
      <div className="mt-0.5 max-w-[12rem] truncate text-[11px] text-zinc-500" title={`Redirects to ${x.redirect.to}. No pages of its own, so it isn't assessed.${x.redirect.siteId ? "" : " The target isn't in the site list."}`}>
        {x.redirect.siteId ? <a href={`#/site/${x.redirect.siteId}`} onClick={(e) => e.stopPropagation()} className="text-sky-700">{label}</a> : <>{label} <span className="text-zinc-400">(not listed)</span></>}
      </div>
      {sw && <div className="-ml-1 mt-0.5">{sw}</div>}
    </>;
  }
  if (x.status === "not-live" && /after redirect to /.test(x.liveReason ?? "")) return <div className="mt-0.5 text-[11px] text-[#a12324]" title={x.liveReason}>broken redirect</div>;
  if (x.redirect?.ownStart) return <div className="mt-0.5 text-[11px] text-zinc-500" title={`The start page redirects to ${x.redirect.to}; this host's own pages were assessed, starting at ${x.redirect.ownStart}.`}>start page redirects{sw}</div>;
  return null;
}

export const SevBadge = ({ s }: { s: Severity }) => <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${SEV[s]}`}>{s}</span>;

export function Card({ title, children, right }: { title?: ReactNode; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="rounded-lg border border-zinc-200 bg-white">
      {title && <header className="flex items-center justify-between border-b border-zinc-100 px-4 py-2.5"><h2 className="text-sm font-semibold text-zinc-800">{title}</h2>{right}</header>}
      <div className="p-4">{children}</div>
    </section>
  );
}

export function Th({ label, k, sort, setSort, className = "" }: { label: string; k: string; sort: [string, number]; setSort: (s: [string, number]) => void; className?: string }) {
  const on = sort[0] === k;
  return (
    <th className={`px-3 py-2 text-left text-xs font-semibold text-zinc-600 cursor-pointer select-none whitespace-nowrap ${className}`}
      onClick={() => setSort([k, on ? -sort[1] : 1])} aria-sort={on ? (sort[1] > 0 ? "ascending" : "descending") : "none"}>
      {label}{on ? (sort[1] > 0 ? " ▲" : " ▼") : ""}
    </th>
  );
}

export const Select = ({ value, onChange, options, label }: { value: string; onChange: (v: string) => void; options: [string, string][]; label: string }) => (
  <label className="flex items-center gap-1.5 text-xs text-zinc-600">
    {label}
    <select className="rounded border border-zinc-300 bg-white px-2 py-1 text-sm text-zinc-800" value={value} onChange={(e) => onChange(e.target.value)}>
      {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>
  </label>
);

