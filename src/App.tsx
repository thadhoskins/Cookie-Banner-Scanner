import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle, Ban, CheckCircle2, ChevronDown, ChevronRight, CircleDashed, CornerUpRight, Download, ExternalLink, Eye, Globe, HelpCircle,
  Play, RefreshCw, Square, Upload, WifiOff, XCircle,
} from "lucide-react";
import { LocalScanProvider, LocationBadge, RunIndicator, ScanNowButton } from "./LocalScan";
import { ReachabilityBox } from "./ReachBox";
import { CloudScanButton, CloudScanForm, UserMenu, type CloudMeta, type UserT } from "./CloudScan";

// ------------------------------------------------------------------ types (mirror scanner/types.ts)

type Status = "compliant" | "at-risk" | "non-compliant" | "unknown" | "not-live" | "not-testable" | "reference" | "needs-review" | "redirected";
type Confidence = "confirmed" | "likely" | "check";
type CountMode = "all" | "confirmed";
type Severity = "critical" | "high" | "medium" | "low" | "info";
interface Site { id: string; url: string; host: string; name: string; maxPages?: number; businessUnit: string; ownerNames: string[]; environment: string; archivedOrg: boolean; trimbleOwned: boolean; pairedWith?: string; excludePaths: string[] }
interface Summary { status: Status; statusConfirmed?: Status; counts: Partial<Record<Severity, number>>; countsConfirmed?: Partial<Record<Severity, number>>; runId: string; passId: string; finishedAt: string; cmpVendor: string; pages: number; liveReason?: string; blocked?: string; redirect?: { to: string; host: string; ownStart?: string; sameDomain?: boolean; siteId?: string } }
interface Jurisdiction { id: string; name: string; regime: string; scenarios: string[] }
interface Pass { id: string; label: string; network: string; jurisdiction: string }
interface HealthEvent { at: string; source: "scan" | "check" | "quick-check" | "recheck" | "manual"; outcome: "ok" | "fail" | "neutral"; jurisdiction?: string; runId?: string; tags: string[]; detail?: string }
interface Health { siteId?: string; state: "active" | "failing" | "dead"; failures: number; firstFailureAt?: string; lastFailureAt?: string; lastOkAt?: string; deadSince?: string; deadBy?: "auto" | "manual"; deadReason?: string; restoredAt?: string; events?: HealthEvent[] }
interface Meta { version?: { app: string; build: string | null }; siteCount?: number; deadSites?: number; cookieChecks?: string[]; jurisdictions: Jurisdiction[]; passes: Pass[]; checks: Record<string, { title: string; severity: Severity; help: string; kind?: string }>; ruleSetVersion: string; statusMode?: CountMode; settings: { maxPages: number; concurrency: number; reachabilityCheck?: boolean; dead?: HealthRulesT }; activeRun: string | null; kb: Record<string, number>; localMode?: boolean; cloud?: CloudMeta; user?: UserT }
interface FlatFinding { cookie?: { pattern: string; platform?: string }; siteId: string; siteUrl: string; businessUnit: string; environment: string; jurisdiction: string; regime: string; runId: string; checkId: string; severity: Severity; subject: string; scenario: string; message: string; confidence: Confidence; counted: boolean }
interface Finding { checkId: string; severity: Severity; subject: string; scenario?: string; message: string; evidence: Record<string, unknown>; source: string; confidence?: Confidence }
interface Cookie { name: string; domain: string; expiresDays: number | null; party: string; kbCategory: string; kbPlatform?: string; kbMatch?: string; kbHint?: string; otCategory?: string; setAfterAction?: boolean; firstSeenPage: string; valueShape: string }
interface Req { url: string; host: string; party: string; tracker?: { vendor: string; category: string }; loader?: boolean; afterAction?: boolean; consentMode?: { gcs?: string }; page: string }
interface Scenario { scenario: string; pages: string[]; pageErrors: { url: string; error: string }[]; cookies: Cookie[]; requests: Req[]; cmp: any; links: { dnss: string[]; privacy: string[]; withdraw?: string[] }; linkChecks?: LinkCheck[]; screenshots: string[]; blocked?: { kind: string; detail: string }; durationMs: number }
interface Hop { url: string; status?: number; error?: string; via?: "http" | "script" }
/** A start page redirect chain: each URL with the status it answered, the last one red when it failed. */
function RedirectChain({ hops, className = "" }: { hops: Hop[]; className?: string }) {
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
interface LinkCheck { kind: string; text: string; href: string; ok: boolean; status?: number; finalUrl?: string; title?: string; problem?: string; unexpectedTarget?: boolean; blocked?: boolean }
interface ControlLook { text: string; width: number; height: number; fontSize: number; fontWeight: number; filled: boolean; bordered: boolean; contrast: number }
interface DesignProbe { accept?: ControlLook; reject?: ControlLook; settings?: ControlLook; blocksPage?: boolean; scrollLocked?: boolean; impliedWording?: string;
  navigation?: { toPage: string; bannerGone: boolean; trackers: string[]; cookies: string[] }; closeTest?: { method: string; trackers: string[]; cookies: string[]; bannerGone: boolean };
  toggles?: { via: string; items: { label: string; checked: boolean; disabled: boolean }[] }; screenshots: string[]; errors: string[] }
interface SiteScan { cookiePatterns?: Record<string, string>; design?: DesignProbe; runId: string; siteId: string; siteUrl: string; jurisdiction: string; passId: string; geoMethod: string; egress?: any; live: { live: boolean; reason?: string; finalUrl?: string; status?: number; redirects?: Hop[] }; redirect?: { to: string; from?: string; ownStart?: string; sameDomain?: boolean }; scenarios: Scenario[]; findings: Finding[]; status: Status; statusConfirmed?: Status; cmpVendor: string; startedAt: string; finishedAt: string; error?: string; overrideCheck?: { ruleId?: string }; ruleSetVersion: string }
interface Run { id: string; passId: string; jurisdiction: string; startedAt: string; finishedAt?: string; state: string; pauseReason?: string; siteIds: string[]; completed: string[]; failed: string[]; progress: { siteId: string; step: string }[]; log?: string[]; logTail?: string[]; egress?: any }

// ------------------------------------------------------------------ helpers

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  const body = await r.json().catch(() => ({}));
  // Cloud mode: the session ended; sign in again and come back here.
  if (r.status === 401 && body.login) { window.location.href = `${body.login}?next=${encodeURIComponent(location.pathname + location.hash)}`; throw new Error("Sign in to continue"); }
  // The page is reloaded from disk after a git pull, but the server keeps running the old code until restarted.
  if (r.status === 404 && body.error === "Unknown API route") throw new Error("The server is running older code than this page. Restart it: press Ctrl+C in the server window, then run npm run dev again (or npm run build, then npm start).");
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body as T;
}

function useLoad<T>(url: string | null, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The URL the data came from: the old data stays on screen while the next page loads.
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!url) return;
    let live = true;
    api<T>(url).then((d) => { if (live) { setData(d); setError(null); setLoadedUrl(url); } }).catch((e) => { if (live) { setError(String(e.message)); setLoadedUrl(url); } });
    return () => { live = false; };
  }, [url, n, ...deps]);
  return { data, error, loadedUrl, reload: useCallback(() => setN((x) => x + 1), []) };
}

/** A value that only changes after it has stopped changing for `ms` (search boxes). */
function useDebounced<T>(value: T, ms = 250) {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}

function useHashRoute(): [string[], (to: string) => void] {
  const parse = () => (window.location.hash.replace(/^#\/?/, "") || "overview").split("/").map(decodeURIComponent);
  const [route, setRoute] = useState(parse);
  useEffect(() => {
    const f = () => setRoute(parse());
    window.addEventListener("hashchange", f);
    return () => window.removeEventListener("hashchange", f);
  }, []);
  return [route, (to) => { window.location.hash = "/" + to; }];
}

// "Count" switch: all findings, or confirmed compliance findings only. Views remount when it changes.
let COUNT_MODE: CountMode = "all";
const shown = (x?: { status: Status; statusConfirmed?: Status }): Status | undefined =>
  x ? (COUNT_MODE === "confirmed" ? x.statusConfirmed ?? x.status : x.status) : undefined;

const CONFIDENCE: Record<Confidence, { label: string; cls: string; help: string }> = {
  confirmed: { label: "Confirmed", cls: "text-zinc-700 ring-zinc-300", help: "Seen directly. Any cookie category came from the site's OneTrust, the reviewed overrides, or the vendor's own domain." },
  likely: { label: "Likely", cls: "text-zinc-600 ring-zinc-200 border-dashed", help: "Seen directly, but a cookie's category was inferred from its name only." },
  check: { label: "Check by hand", cls: "text-zinc-600 ring-zinc-200 border-dotted", help: "Depends on the scanner recognising a banner, button or link. It may have missed it." },
};
const ConfidenceBadge = ({ c }: { c?: Confidence }) => {
  const x = CONFIDENCE[c ?? "likely"];
  return <span title={x.help} className={`rounded border px-1.5 py-0.5 text-[11px] ring-0 ${x.cls}`}>{x.label}</span>;
};
const KB_MATCH: Record<string, string> = { reviewed: "reviewed list", domain: "vendor domain", name: "by name", generic: "name too generic", none: "" };

const cookieHref = (key: string) => `#/cookies/${encodeURIComponent(key)}`;
const fmtDate = (s?: string) => (s ? new Date(s).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—");

// Status palette: good / warning / critical; non-compliance states are neutral. Always icon + label.
const STATUS: Record<Status, { label: string; cls: string; dot: string; Icon: typeof CheckCircle2 }> = {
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
const STATUS_ORDER: Status[] = ["non-compliant", "at-risk", "needs-review", "compliant", "not-testable", "unknown", "redirected", "not-live", "reference"];
const SEV: Record<Severity, string> = {
  critical: "bg-[#dc3c3d] text-white", high: "bg-[#dc3c3d] text-white", medium: "bg-[#fbb315] text-[#0b0b0b]",
  low: "bg-zinc-200 text-zinc-800", info: "bg-zinc-100 text-zinc-600",
};
const SEV_ORDER: Severity[] = ["critical", "high", "medium", "low", "info"];

function StatusBadge({ status }: { status?: Status }) {
  if (!status) return <span className="text-zinc-400 text-xs">not scanned</span>;
  const s = STATUS[status];
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ring-1 whitespace-nowrap ${s.cls}`}>
      <s.Icon size={12} aria-hidden /> {s.label}
    </span>
  );
}
/** Dead / failing marker; nothing for an active site. */
type HealthRulesT = { failures: number; offline?: number };
const isOffline = (h?: Health, rules?: HealthRulesT) => !!h && (h.state === "dead" || h.failures >= (rules?.offline ?? 3));
const OFFLINE_HELP = (rules?: HealthRulesT) => `Offline: the site failed to load ${rules?.offline ?? 3} scans or checks in a row. Sites and Site list hide offline sites unless you choose to show them. It stays offline until a scan or check reaches it again.`;

/** The Sites and Site list "Show" filter: online sites (the default), offline sites, or all. */
function OnlineSelect({ value, onChange, all, offline }: { value: string; onChange: (v: string) => void; all?: number; offline?: number }) {
  const n = (x?: number) => (x === undefined ? "" : ` (${x})`);
  return <Select label="Show" value={value} onChange={onChange}
    options={[["online", `Online sites${n(all === undefined || offline === undefined ? undefined : all - offline)}`], ["offline", `Offline sites${n(offline)}`], ["all", `All sites${n(all)}`]]} />;
}

function HealthBadge({ h, rules }: { h?: Health; rules?: HealthRulesT }) {
  if (!h || h.state === "active") return null;
  if (h.state === "dead") return <span title={h.deadReason} className="inline-flex items-center gap-1 rounded-full bg-zinc-800 px-2 py-0.5 text-[11px] font-medium text-white whitespace-nowrap"><Ban size={11} aria-hidden /> Dead{h.deadBy === "manual" ? " (by hand)" : ""}</span>;
  if (isOffline(h, rules)) return <span title={`${OFFLINE_HELP(rules)} Failed ${h.failures} time(s) in a row${h.firstFailureAt ? ` since ${fmtDate(h.firstFailureAt)}` : ""}; marked dead after ${rules?.failures ?? 3}.`}
    className="inline-flex items-center gap-1 rounded-full bg-zinc-200 px-2 py-0.5 text-[11px] font-medium text-zinc-700 whitespace-nowrap"><WifiOff size={11} aria-hidden /> Offline</span>;
  return <span title={`Failed ${h.failures} time(s) in a row${h.firstFailureAt ? ` since ${fmtDate(h.firstFailureAt)}` : ""}. Tagged offline after ${rules?.offline ?? 3}, marked dead after ${rules?.failures ?? 3}.`}
    className="inline-flex items-center gap-1 rounded-full bg-[#fff4d6] px-2 py-0.5 text-[11px] font-medium text-[#7a5200] ring-1 ring-[#e8c46b] whitespace-nowrap"><AlertTriangle size={11} aria-hidden /> Failing {h.failures} of {rules?.failures ?? 3}</span>;
}

/** One line under a status badge: where a redirected site goes, or that a redirect is broken. */
const HOST_SWITCH_HELP = "Host switch: visitors end up on another host of the same domain. A cookie banner set up for one host may not show, or may not keep the visitor's choice, on the other. Not a failure; check the banner's domain setup.";
const HostSwitchMark = () => <span title={HOST_SWITCH_HELP} className="ml-1 rounded bg-sky-50 px-1 text-[10px] font-medium text-sky-800 ring-1 ring-sky-200">host switch</span>;

function StatusNote({ x }: { x?: Summary }) {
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

const SevBadge = ({ s }: { s: Severity }) => <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${SEV[s]}`}>{s}</span>;

function Card({ title, children, right }: { title?: ReactNode; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="rounded-lg border border-zinc-200 bg-white">
      {title && <header className="flex items-center justify-between border-b border-zinc-100 px-4 py-2.5"><h2 className="text-sm font-semibold text-zinc-800">{title}</h2>{right}</header>}
      <div className="p-4">{children}</div>
    </section>
  );
}

function Th({ label, k, sort, setSort, className = "" }: { label: string; k: string; sort: [string, number]; setSort: (s: [string, number]) => void; className?: string }) {
  const on = sort[0] === k;
  return (
    <th className={`px-3 py-2 text-left text-xs font-semibold text-zinc-600 cursor-pointer select-none whitespace-nowrap ${className}`}
      onClick={() => setSort([k, on ? -sort[1] : 1])} aria-sort={on ? (sort[1] > 0 ? "ascending" : "descending") : "none"}>
      {label}{on ? (sort[1] > 0 ? " ▲" : " ▼") : ""}
    </th>
  );
}

const Select = ({ value, onChange, options, label }: { value: string; onChange: (v: string) => void; options: [string, string][]; label: string }) => (
  <label className="flex items-center gap-1.5 text-xs text-zinc-600">
    {label}
    <select className="rounded border border-zinc-300 bg-white px-2 py-1 text-sm text-zinc-800" value={value} onChange={(e) => onChange(e.target.value)}>
      {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>
  </label>
);

// ------------------------------------------------------------------ paging

const PAGE_SIZES = [25, 50, 100, 250, 0]; // 0 = all

/**
 * Paging for a list. The page size is remembered per list (localStorage "pageSize:<key>").
 * The page goes back to 1 when `resetKey` changes (filters, search, sort).
 */
function usePaged<T>(items: T[], key: string, resetKey = "", defaultSize = 50) {
  const [size, setSizeState] = useState<number>(() => {
    const v = Number(localStorage.getItem(`pageSize:${key}`));
    return PAGE_SIZES.includes(v) && localStorage.getItem(`pageSize:${key}`) !== null ? v : defaultSize;
  });
  const [page, setPageState] = useState(0);
  useEffect(() => { setPageState(0); }, [resetKey]);
  const pages = size ? Math.max(1, Math.ceil(items.length / size)) : 1;
  const cur = Math.min(page, pages - 1);
  const anchor = `list-${key}`;
  const setPage = (n: number) => {
    setPageState(Math.max(0, Math.min(n, pages - 1)));
    // Paging from the bottom of a long list: bring its top back into view.
    const el = document.getElementById(anchor);
    if (el && el.getBoundingClientRect().top < 0) el.scrollIntoView({ block: "start" });
  };
  const setSize = (n: number) => { localStorage.setItem(`pageSize:${key}`, String(n)); setSizeState(n); setPageState(0); };
  /** Show the page holding item i (for links that open one row). */
  const showIndex = (i: number) => { if (i >= 0 && size) setPageState(Math.floor(i / size)); };
  const pageItems = size ? items.slice(cur * size, cur * size + size) : items;
  const pager = <Pager total={items.length} page={cur} pages={pages} size={size} setPage={setPage} setSize={setSize} />;
  return { pageItems, pager, anchor, showIndex, offset: size ? cur * size : 0 };
}

function Pager({ total, page, pages, size, setPage, setSize }: { total: number; page: number; pages: number; size: number; setPage: (n: number) => void; setSize: (n: number) => void }) {
  if (total <= PAGE_SIZES[0]) return null;
  const from = size ? page * size + 1 : 1, to = size ? Math.min(total, (page + 1) * size) : total;
  const btn = "rounded border border-zinc-300 bg-white px-2 py-0.5 disabled:opacity-40 hover:bg-zinc-50";
  return (
    <nav aria-label="Pages" className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-xs text-zinc-600">
      <span className="tabular-nums">{from}–{to} of {total}</span>
      {pages > 1 && (
        <span className="flex items-center gap-1">
          <button type="button" className={btn} onClick={() => setPage(0)} disabled={page === 0} aria-label="First page">«</button>
          <button type="button" className={btn} onClick={() => setPage(page - 1)} disabled={page === 0} aria-label="Previous page">‹ Prev</button>
          <label className="flex items-center gap-1">Page
            <input key={page} type="number" min={1} max={pages} defaultValue={page + 1} aria-label="Page number"
              onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
              onBlur={(e) => { const n = Math.round(Number(e.target.value)); if (n >= 1 && n <= pages && n !== page + 1) setPage(n - 1); else e.target.value = String(page + 1); }}
              className="w-14 rounded border border-zinc-300 px-1 py-0.5 text-right tabular-nums" /> of {pages}
          </label>
          <button type="button" className={btn} onClick={() => setPage(page + 1)} disabled={page >= pages - 1} aria-label="Next page">Next ›</button>
          <button type="button" className={btn} onClick={() => setPage(pages - 1)} disabled={page >= pages - 1} aria-label="Last page">»</button>
        </span>
      )}
      <label className="ml-auto flex items-center gap-1">Rows per page
        <select value={size} onChange={(e) => setSize(Number(e.target.value))} className="rounded border border-zinc-300 bg-white px-1 py-0.5">
          {PAGE_SIZES.map((n) => <option key={n} value={n}>{n || "All"}</option>)}
        </select>
      </label>
    </nav>
  );
}

interface PageOf<T> { rows: T[]; total: number; page: number; size: number; pages: number }
type ListParams = Record<string, string | number | boolean | undefined | null>;

/**
 * A list the server pages: only the rows on the current page are loaded. Filters and sort go
 * to the server in `params`; changing them goes back to page 1. `focus` asks once for the page
 * holding one row (a link to one cookie). The page size is remembered per list, like usePaged.
 */
function useServerList<R extends PageOf<any>>(key: string, base: string, params: ListParams, opts: { defaultSize?: number; focus?: string; keyOf?: (row: R["rows"][number]) => string } = {}) {
  const defaultSize = opts.defaultSize ?? 50;
  const [size, setSizeState] = useState<number>(() => {
    const raw = localStorage.getItem(`pageSize:${key}`);
    return raw !== null && PAGE_SIZES.includes(Number(raw)) ? Number(raw) : defaultSize;
  });
  const filterKey = JSON.stringify(params);
  const [pg, setPg] = useState({ k: filterKey, p: 0 });
  const page = pg.k === filterKey ? pg.p : 0;
  const [focusDone, setFocusDone] = useState<string | undefined>();
  const pendingFocus = opts.focus && opts.focus !== focusDone ? opts.focus : undefined;
  // Once found, the focus stays in the URL (in place of the page number) until the reader
  // pages, resizes or filters, so the answer isn't fetched a second time.
  const [focusHeld, setFocusHeld] = useState<{ k: string; focus: string } | null>(null);
  const focus = pendingFocus ?? (focusHeld && focusHeld.k === filterKey ? focusHeld.focus : undefined);
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "" && v !== false) qs.set(k, v === true ? "1" : String(v));
  if (focus) qs.set("focus", focus);
  else qs.set("page", String(page));
  qs.set("size", String(size));
  const url = `${base}${base.includes("?") ? "&" : "?"}${qs}`;
  const res = useLoad<R>(url);
  const current = res.loadedUrl === url;
  // The server may answer another page (past the end, or the page holding `focus`): follow it.
  useEffect(() => {
    if (!res.data || !current) return;
    // Done once the row is on screen. While filters still hide it, keep asking.
    if (pendingFocus && (!opts.keyOf || res.data.rows.some((r) => opts.keyOf!(r) === pendingFocus))) { setFocusDone(pendingFocus); setFocusHeld({ k: filterKey, focus: pendingFocus }); }
    if (res.data.page !== page) setPg({ k: filterKey, p: res.data.page });
  }, [res.data, current]);
  const anchor = `list-${key}`;
  const pages = res.data?.pages ?? 1;
  const setPage = (n: number) => {
    setFocusHeld(null);
    setPg({ k: filterKey, p: Math.max(0, Math.min(n, pages - 1)) });
    const el = document.getElementById(anchor);
    if (el && el.getBoundingClientRect().top < 0) el.scrollIntoView({ block: "start" });
  };
  const setSize = (n: number) => { localStorage.setItem(`pageSize:${key}`, String(n)); setSizeState(n); setFocusHeld(null); setPg({ k: filterKey, p: 0 }); };
  const d = res.data;
  const pager = d ? <Pager total={d.total} page={d.page} pages={d.pages} size={size} setPage={setPage} setSize={setSize} /> : null;
  const rows: R["rows"] = d?.rows ?? [];
  return { ...res, rows, pager, bottomPager: rows.length >= 20 ? pager : null, anchor, stale: !current };
}

/** A list with its own pager, for lists inside other views (safe to use inside loops and after early returns). */
function Paged<T>({ items, k, reset = "", size = 25, children }: { items: T[]; k: string; reset?: string; size?: number; children: (page: T[]) => ReactNode }) {
  const pg = usePaged(items, k, reset, size);
  return <div id={pg.anchor}>{pg.pager}{children(pg.pageItems)}{pg.pageItems.length >= 20 && pg.pager}</div>;
}

/** A long inline list of links: the first `limit`, then "and N more". */
function ShowMore<T>({ items, limit = 20, render }: { items: T[]; limit?: number; render: (x: T, i: number) => ReactNode }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, limit);
  return <>{shown.map(render)}{items.length > limit && (
    <button type="button" className="text-sky-700 underline-offset-2 hover:underline" onClick={(e) => { e.stopPropagation(); setAll(!all); }}>
      {all ? "show fewer" : `and ${items.length - limit} more`}
    </button>
  )}</>;
}

// ------------------------------------------------------------------ app

export default function App() {
  const [route, go] = useHashRoute();
  const meta = useLoad<Meta>("/api/meta", [route[0]]);
  const nav: [string, string][] = [["overview", "Overview"], ["sites", "Sites"], ["issues", "Issues"], ["cookies", "Cookies"], ["runs", "Scans"], ["unreachable", "Unreachable"], ["import", "Site list"]];
  const local = !!meta.data?.localMode;
  const [modePick, setModePick] = useState<CountMode | null>(() => (localStorage.getItem("countMode") as CountMode | null));
  const mode: CountMode = modePick ?? meta.data?.statusMode ?? "all";
  COUNT_MODE = mode;
  const pickMode = (m: CountMode) => { localStorage.setItem("countMode", m); setModePick(m); };
  return (
    <LocalScanProvider enabled={local} passes={meta.data?.passes ?? []} activeRunId={meta.data?.activeRun ?? null}>
    <div className="min-h-screen bg-zinc-50 text-zinc-900">
      <header className="border-b border-zinc-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-6 gap-y-2 px-6 py-3">
          <div className="font-semibold">Cookie Compliance Monitor</div>
          <nav className="flex gap-1">
            {nav.map(([k, l]) => (
              <a key={k} href={`#/${k}`} className={`rounded px-3 py-1.5 text-sm ${route[0] === k || (k === "sites" && route[0] === "site") ? "bg-zinc-900 text-white" : "text-zinc-600 hover:bg-zinc-100"}`}>{l}</a>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-3 text-xs text-zinc-500">
            {local ? (
              <>
                <LocationBadge />
                <RunIndicator />
                <ScanNowButton totalSites={meta.data?.siteCount} deadSites={meta.data?.deadSites} defaultReachabilityCheck={meta.data?.settings.reachabilityCheck ?? true} defaultMaxPages={meta.data!.settings.maxPages} compact />
              </>
            ) : <>
              {meta.data?.activeRun && <a href="#/runs" className="inline-flex items-center gap-1 text-sky-700"><RefreshCw size={12} className="animate-spin" /> Scan running</a>}
              <UserMenu user={meta.data?.user} />
            </>}
            <div role="group" aria-label="Which findings count toward status" className="inline-flex overflow-hidden rounded border border-zinc-300"
              title="All findings: any high finding makes a site non-compliant. Confirmed only: findings that are likely, need a check by hand, or are about configuration or the scanner don't count; a site with only those is Needs review.">
              {([["all", "All findings"], ["confirmed", "Confirmed only"]] as const).map(([k, l]) => (
                <button key={k} onClick={() => pickMode(k)} aria-pressed={mode === k}
                  className={`px-2 py-1 ${mode === k ? "bg-zinc-900 text-white" : "bg-white text-zinc-600 hover:bg-zinc-100"}`}>{l}</button>
              ))}
            </div>
            <span>Rules {meta.data?.ruleSetVersion}</span>
          </div>
        </div>
      </header>
      <main key={mode} className="mx-auto max-w-7xl px-6 py-6">
        {!meta.data ? <p className="text-sm text-zinc-500">{meta.error ?? "Loading…"}</p> :
          route[0] === "sites" ? <SitesView meta={meta.data} go={go} /> :
          route[0] === "site" ? <SiteView meta={meta.data} id={route[1]} initialJ={route[2]} /> :
          route[0] === "issues" ? <IssuesView meta={meta.data} /> :
          route[0] === "runs" ? <RunsView meta={meta.data} /> :
          route[0] === "cookies" ? <CookiesView meta={meta.data} focus={route[1]} /> :
          route[0] === "unreachable" ? <UnreachableView meta={meta.data} go={go} /> :
          route[0] === "import" ? <ImportView meta={meta.data} /> :
          <Overview meta={meta.data} go={go} />}
      </main>
      {meta.data?.version && (
        <footer className="mx-auto max-w-7xl px-6 pb-6 pt-2 text-xs text-zinc-500" data-testid="version">
          Cookie Compliance Monitor v{meta.data.version.app}{meta.data.version.build ? ` · build ${meta.data.version.build}` : ""} · rules {meta.data.ruleSetVersion}
        </footer>
      )}
    </div>
    </LocalScanProvider>
  );
}

// ------------------------------------------------------------------ overview

function SegBar({ counts, total }: { counts: Partial<Record<Status, number>>; total: number }) {
  const parts = STATUS_ORDER.filter((s) => (counts[s] ?? 0) > 0);
  return (
    <div className="flex h-2 w-full gap-[2px] overflow-hidden rounded-full bg-zinc-100" role="img"
      aria-label={parts.map((s) => `${STATUS[s].label} ${counts[s]}`).join(", ")}>
      {parts.map((s) => (
        <div key={s} title={`${STATUS[s].label}: ${counts[s]} (${Math.round(((counts[s] ?? 0) / total) * 100)}%)`}
          style={{ width: `${((counts[s] ?? 0) / total) * 100}%`, background: STATUS[s].dot }} />
      ))}
    </div>
  );
}

function Overview({ meta, go }: { meta: Meta; go: (to: string) => void }) {
  const res = useLoad<{ sites: { site: Site; results: Record<string, Summary> }[] }>("/api/results");
  const fnd = useLoad<FlatFinding[]>("/api/findings");
  if (!res.data || !fnd.data) return <p className="text-sm text-zinc-500">{res.error ?? fnd.error ?? "Loading…"}</p>;
  const sites = res.data.sites;
  if (!sites.length) {
    return <Card title="Get started"><p className="text-sm text-zinc-700">No sites yet. Load the site list on the <a className="text-sky-700 underline" href="#/import">Site list</a> page, or run <code className="rounded bg-zinc-100 px-1">npm run import -- data/sites/trial.csv</code>. Then start a pass on the <a className="text-sky-700 underline" href="#/runs">Scans</a> page.</p></Card>;
  }
  const scored = new Set(meta.jurisdictions.filter((j) => j.regime !== "reference").map((j) => j.id));
  const issueGroups = new Map<string, Set<string>>();
  for (const f of fnd.data) {
    if (!scored.has(f.jurisdiction) || f.severity === "info" || (COUNT_MODE === "confirmed" && !f.counted)) continue;
    const s = issueGroups.get(f.checkId) || new Set();
    s.add(f.siteId);
    issueGroups.set(f.checkId, s);
  }
  const sevRank = (id: string) => SEV_ORDER.indexOf(meta.checks[id]?.severity ?? "info");
  const topIssues = [...issueGroups.entries()].sort((a, b) => sevRank(a[0]) - sevRank(b[0]) || b[1].size - a[1].size).slice(0, 8);
  const blocked = sites.filter((s) => Object.values(s.results).some((r) => r.status === "not-testable"));
  return (
    <div className="space-y-6">
      <div className="grid gap-4 md:grid-cols-3">
        {meta.jurisdictions.map((j) => {
          const counts: Partial<Record<Status, number>> = {};
          let n = 0;
          for (const s of sites) { const r = s.results[j.id]; if (r) { const st = shown(r)!; counts[st] = (counts[st] ?? 0) + 1; n++; } }
          const issues = (counts["non-compliant"] ?? 0) + (counts["at-risk"] ?? 0);
          return (
            <Card key={j.id} title={j.name} right={<span className="text-xs text-zinc-500">{j.regime}</span>}>
              {n === 0 ? <p className="text-sm text-zinc-500">No scans yet. Run the {meta.passes.find((p) => p.jurisdiction === j.id)?.label ?? ""}.</p> : (
                <div className="space-y-3">
                  <div>
                    <div className="text-xs text-zinc-500">{j.regime === "reference" ? "Sites scanned (for comparison, not scored)" : "Sites needing attention"}</div>
                    <div className="text-3xl font-semibold">{j.regime === "reference" ? n : issues}<span className="ml-1 text-base font-normal text-zinc-500">/ {n}</span></div>
                  </div>
                  <SegBar counts={counts} total={n} />
                  <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-zinc-600">
                    {STATUS_ORDER.filter((s) => counts[s]).map((s) => (
                      <li key={s} className="flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-full" style={{ background: STATUS[s].dot }} />{STATUS[s].label} <span className="tabular-nums font-medium text-zinc-800">{counts[s]}</span></li>
                    ))}
                  </ul>
                </div>
              )}
            </Card>
          );
        })}
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <Card title={COUNT_MODE === "confirmed" ? "Confirmed issues across the most sites" : "Issues across the most sites"} right={<a href="#/issues" className="text-xs text-sky-700">All issues →</a>}>
          {topIssues.length === 0 ? <p className="text-sm text-zinc-500">No issues found in scored jurisdictions.</p> : (
            <table className="w-full text-sm">
              <tbody>
                {topIssues.map(([id, s]) => (
                  <tr key={id} className="border-b border-zinc-100 last:border-0 cursor-pointer hover:bg-zinc-50" onClick={() => go(`issues/${id}`)}>
                    <td className="py-1.5"><SevBadge s={meta.checks[id]?.severity ?? "info"} /></td>
                    <td className="py-1.5 pl-2">{meta.checks[id]?.title ?? id}</td>
                    <td className="py-1.5 text-right tabular-nums text-zinc-700">{s.size} site{s.size === 1 ? "" : "s"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <Card title="Sites the scanner could not test">
          {blocked.length === 0 ? <p className="text-sm text-zinc-500">None.</p> : (
            <ul className="space-y-1 text-sm">
              <ShowMore items={blocked} limit={15} render={(s) => (
                <li key={s.site.id}><a className="text-sky-700" href={`#/site/${s.site.id}`}>{s.site.name}</a>
                  <span className="ml-2 text-xs text-zinc-500">{Object.entries(s.results).filter(([, r]) => r.status === "not-testable").map(([j, r]) => `${j}: ${r.blocked ?? "blocked"}`).join(" · ")}</span></li>
              )} />
            </ul>
          )}
          <p className="mt-3 text-xs text-zinc-500">Admins: these sites may need the scanner allowlisted. The scanner never solves CAPTCHAs.</p>
        </Card>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ sites table

type SiteRowT = { site: Site; results: Record<string, Summary>; health?: Health };
function SitesView({ meta, go }: { meta: Meta; go: (to: string) => void }) {
  const [online, setOnline] = useState("online");
  const [q, setQ] = useState("");
  const [bu, setBu] = useState("");
  const [env, setEnv] = useState("");
  const [cmp, setCmp] = useState("");
  const [st, setSt] = useState("");
  const [stJ, setStJ] = useState("");
  const [sort, setSort] = useState<[string, number]>(["worst", 1]);
  const qd = useDebounced(q);
  const pg = useServerList<PageOf<SiteRowT> & { facets: { all: number; offline: number; organizations: string[]; cmps: string[] } }>("sites", "/api/results",
    { q: qd, bu, env, cmp, st, stJ, online, sort: sort[0], dir: sort[1], mode: COUNT_MODE });
  const sevCount = (r: { results: Record<string, Summary> }, s: Severity) => meta.jurisdictions.filter((j) => j.regime !== "reference").reduce((n, j) => { const x = r.results[j.id]; return n + ((COUNT_MODE === "confirmed" ? x?.countsConfirmed ?? x?.counts : x?.counts)?.[s] ?? 0); }, 0);
  const res = pg;
  const bus = pg.data?.facets.organizations ?? [];
  const cmps = pg.data?.facets.cmps ?? [];
  if (!res.data) return <p className="text-sm text-zinc-500">{res.error ?? "Loading…"}</p>;
  return (
    <Card title={`Sites (${pg.data!.total} of ${pg.data!.facets.all})`}>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <input className="w-64 rounded border border-zinc-300 px-2 py-1 text-sm" placeholder="Search site, organization, owner" value={q} onChange={(e) => setQ(e.target.value)} />
        <Select label="Organization" value={bu} onChange={setBu} options={[["", "All"], ...bus.map((b) => [b, b] as [string, string])]} />
        <Select label="Environment" value={env} onChange={setEnv} options={[["", "All"], ["production", "Production"], ["non-production", "Non-production"]]} />
        <Select label="CMP" value={cmp} onChange={setCmp} options={[["", "All"], ...cmps.map((c) => [c, c] as [string, string])]} />
        <Select label="Status" value={st} onChange={setSt} options={[["", "Any"], ...STATUS_ORDER.map((s) => [s, STATUS[s].label] as [string, string]), ["not-scanned", "Not scanned"]]} />
        <Select label="in" value={stJ} onChange={setStJ} options={[["", "any jurisdiction"], ...meta.jurisdictions.map((j) => [j.id, j.id] as [string, string])]} />
        <OnlineSelect value={online} onChange={setOnline} all={pg.data?.facets.all} offline={pg.data?.facets.offline} />
      </div>
      <div id={pg.anchor} className={`overflow-x-auto ${pg.stale ? "opacity-60" : ""}`}>
        {pg.pager}
        <table className="w-full text-sm">
          <thead className="border-b border-zinc-200 bg-zinc-50">
            <tr>
              <Th label="Site" k="site" sort={sort} setSort={setSort} />
              <Th label="Organization" k="bu" sort={sort} setSort={setSort} />
              <Th label="Env" k="env" sort={sort} setSort={setSort} />
              <Th label="CMP" k="cmp" sort={sort} setSort={setSort} />
              {meta.jurisdictions.map((j) => <Th key={j.id} label={j.id} k={j.id} sort={sort} setSort={setSort} />)}
              <Th label="High" k="high" sort={sort} setSort={setSort} className="text-right" />
              <Th label="Medium" k="medium" sort={sort} setSort={setSort} className="text-right" />
              <Th label="Last scan" k="last" sort={sort} setSort={setSort} />
            </tr>
          </thead>
          <tbody>
            {pg.rows.map((r) => {
              const last = Object.values(r.results).map((x) => x.finishedAt).sort().pop();
              return (
                <tr key={r.site.id} className="border-b border-zinc-100 hover:bg-zinc-50 cursor-pointer" onClick={() => go(`site/${r.site.id}`)}>
                  <td className="px-3 py-2"><div className="flex flex-wrap items-center gap-1.5 font-medium">{r.site.name} <HealthBadge h={r.health} rules={meta.settings.dead} /></div>{r.site.archivedOrg && <span className="text-[11px] text-zinc-500">archived org</span>}</td>
                  <td className="px-3 py-2 text-zinc-600">{r.site.businessUnit || "—"}</td>
                  <td className="px-3 py-2 text-xs text-zinc-600">{r.site.environment === "production" ? "prod" : "non-prod"}</td>
                  <td className="px-3 py-2 text-xs text-zinc-600">{[...new Set(Object.values(r.results).map((x) => x.cmpVendor))].join(", ") || "—"}</td>
                  {meta.jurisdictions.map((j) => <td key={j.id} className="px-3 py-2"><StatusBadge status={shown(r.results[j.id])} /><StatusNote x={r.results[j.id]} /></td>)}
                  <td className="px-3 py-2 text-right tabular-nums">{sevCount(r, "high") || ""}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{sevCount(r, "medium") || ""}</td>
                  <td className="px-3 py-2 text-xs text-zinc-500 whitespace-nowrap">{fmtDate(last)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {pg.bottomPager}
      <p className="mt-3 text-xs text-zinc-500">High / Medium count {COUNT_MODE === "confirmed" ? "confirmed compliance findings" : "findings"} in scored jurisdictions only ({meta.jurisdictions.filter((j) => j.regime !== "reference").map((j) => j.id).join(", ")}).</p>
    </Card>
  );
}

// ------------------------------------------------------------------ site detail

function SiteView({ meta, id, initialJ }: { meta: Meta; id: string; initialJ?: string }) {
  const res = useLoad<SiteRowT>(`/api/results?site=${encodeURIComponent(id)}`);
  const row = res.data && res.data.site.id === id ? res.data : undefined;
  const avail = meta.jurisdictions.filter((j) => row?.results[j.id]);
  const [j, setJ] = useState<string | null>(initialJ ?? null);
  const cur = j && row?.results[j] ? j : avail[0]?.id;
  const [runOverride, setRunOverride] = useState<string | null>(null);
  const runId = runOverride ?? (cur ? row?.results[cur]?.runId : undefined);
  const scan = useLoad<SiteScan>(runId ? `/api/scans/${runId}/${encodeURIComponent(id)}` : null);
  if (res.error && res.loadedUrl?.includes(encodeURIComponent(id))) return <p className="text-sm text-zinc-500">Site not found. <a className="text-sky-700" href="#/sites">Back to sites</a></p>;
  if (!row) return <p className="text-sm text-zinc-500">Loading…</p>;
  const s = row.site;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <a href="#/sites" className="text-xs text-sky-700">← Sites</a>
          <h1 className="text-xl font-semibold">{s.name}</h1>
          <a href={s.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm text-sky-700">{s.url} <ExternalLink size={12} /></a>
          <div className="mt-1 text-xs text-zinc-600">
            {s.businessUnit || "No organization"} · {s.environment} {s.archivedOrg && "· archived organization"} · Owners: {s.ownerNames.join(", ") || "none listed"}
            {s.pairedWith && <> · Paired with <a className="text-sky-700" href={`#/site/${s.pairedWith}`}>{s.pairedWith}</a></>}
            {s.excludePaths.length > 0 && <> · Excludes {s.excludePaths.join(", ")}</>}
          </div>
        </div>
        <div className="flex items-start gap-2">
          {meta.localMode && <ScanNowButton siteId={s.id} siteName={s.name} defaultMaxPages={s.maxPages ?? meta.settings.maxPages} label="Scan this site" />}
          {meta.cloud && <CloudScanButton siteId={s.id} label="Scan this site" user={meta.user} />}
          {meta.jurisdictions.map((x) => (
            <button key={x.id} disabled={!row.results[x.id]} onClick={() => { setJ(x.id); setRunOverride(null); }}
              className={`rounded-lg border px-3 py-2 text-left disabled:opacity-40 ${cur === x.id ? "border-zinc-900 bg-white shadow-sm" : "border-zinc-200 bg-white"}`}>
              <div className="text-xs font-semibold">{x.id}</div>
              <StatusBadge status={shown(row.results[x.id])} />
            </button>
          ))}
        </div>
      </div>
      <HealthPanel meta={meta} siteId={s.id} onChange={res.reload} />
      {!cur ? <Card><p className="text-sm text-zinc-500">Not scanned yet.</p></Card> :
        !scan.data ? <p className="text-sm text-zinc-500">{scan.error ?? "Loading scan…"}</p> :
        <ScanDetail meta={meta} scan={scan.data} />}
      <SiteHistory siteId={s.id} runId={runId} pick={(h) => { setJ(h.jurisdiction); setRunOverride(h.runId); }} />
    </div>
  );
}

type HistRow = { runId: string; jurisdiction: string; status: Status; statusConfirmed?: Status; findings: number; finishedAt: string };
function SiteHistory({ siteId, runId, pick }: { siteId: string; runId?: string; pick: (h: HistRow) => void }) {
  const pg = useServerList<PageOf<HistRow>>("history", `/api/sites/${encodeURIComponent(siteId)}/history`, {}, { defaultSize: 25 });
  if (!pg.data?.total) return null;
  return (
    <Card title={`History (${pg.data.total})`}>
      <div id={pg.anchor} className={pg.stale ? "opacity-60" : ""}>
        {pg.pager}
        <table className="text-sm">
          <tbody>
            {pg.rows.map((h) => (
              <tr key={h.runId} className={`cursor-pointer hover:bg-zinc-50 ${h.runId === runId ? "font-medium" : ""}`} onClick={() => pick(h)}>
                <td className="py-1 pr-4 text-zinc-600">{fmtDate(h.finishedAt)}</td><td className="pr-4">{h.jurisdiction}</td>
                <td className="pr-4"><StatusBadge status={shown(h)} /></td><td className="text-xs text-zinc-500">{h.findings} finding(s) · run {h.runId}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {pg.bottomPager}
      </div>
    </Card>
  );
}

const SOURCE_NAME: Record<HealthEvent["source"], string> = { scan: "Scan", check: "Reachability check", "quick-check": "Quick check", recheck: "Recheck", manual: "By hand" };

/** Reachability of one site: failure count, dead state, the reachability check and manual mark/restore. */
function HealthPanel({ meta, siteId, onChange }: { meta: Meta; siteId: string; onChange: () => void }) {
  const h = useLoad<Health>(`/api/sites/${encodeURIComponent(siteId)}/health`);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const rules = meta.settings.dead ?? { failures: 3 };
  const act = async (what: string, fn: () => Promise<string>) => {
    setBusy(what); setMsg(null);
    try { setMsg({ ok: true, text: await fn() }); } catch (e: any) { setMsg({ ok: false, text: e.message }); }
    setBusy(null); h.reload(); onChange();
  };
  const post = (path: string, body?: unknown) => api<any>(`/api/sites/${encodeURIComponent(siteId)}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const recheck = () => act("recheck", async () => {
    const r = await post("check");
    if (r.queued) return r.detail;
    const c: CheckRow = r.check;
    return `${VERDICT[c.verdict].label}: ${c.detail}.${c.change ? ` ${c.change.charAt(0).toUpperCase()}${c.change.slice(1)}.` : ""}`;
  });
  const markDead = () => {
    const note = window.prompt("Mark this site dead? Passes will skip it until someone brings it back. (A reachability check that finds it working does not bring back a site marked dead by hand.)\n\nNote (optional, e.g. 'retired in 2025'):", "");
    if (note === null) return;
    act("dead", async () => { await post("health", { action: "mark-dead", note: note.trim() || undefined }); return "Marked dead. Passes skip it now."; });
  };
  const restore = () => act("restore", async () => { await post("health", { action: "restore" }); return "Brought back: the next pass scans it again."; });
  const d = h.data;
  if (!d) return null;
  const events = [...(d.events ?? [])].reverse();
  const tone = d.state === "dead" ? "border-zinc-400 bg-zinc-100" : d.state === "failing" ? "border-[#e8c46b] bg-[#fffaf0]" : "border-zinc-200 bg-white";
  const btn = "inline-flex items-center gap-1 rounded border border-zinc-300 bg-white px-2.5 py-1 text-xs hover:bg-zinc-50 disabled:opacity-40";
  return (
    <section aria-label="Reachability" className={`rounded-lg border p-3 text-sm ${tone}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="font-semibold">Reachability</span>
        {d.state === "active" ? <span className="text-xs text-zinc-600">Active{d.lastOkAt ? ` · last answered ${fmtDate(d.lastOkAt)}` : ""}{d.restoredAt ? ` · brought back ${fmtDate(d.restoredAt)}` : ""}</span>
          : <HealthBadge h={d} rules={rules} />}
        {d.state === "dead" && <span className="text-xs text-zinc-700">since {fmtDate(d.deadSince)}. Passes skip this site.</span>}
        {d.state === "failing" && <span className="text-xs text-zinc-700">since {fmtDate(d.firstFailureAt)}. Marked dead at {rules.failures} failures in a row.</span>}
        <span className="ml-auto flex flex-wrap gap-2">
          {(meta.localMode || meta.cloud) && <button type="button" className={btn} disabled={!!busy} onClick={recheck} title={meta.cloud ? "A plain request from the hub; if the site is offline and that doesn't settle it, a scan from the home scanner. Brings back an offline or dead site that works." : "A plain request, then a browser load of the start page: live, redirected, blocked or down. Brings back an offline or dead site that works."}>
            <RefreshCw size={12} className={busy === "recheck" ? "animate-spin" : ""} /> {busy === "recheck" ? "Checking…" : "Check reachability"}</button>}
          {d.state !== "dead" && <button type="button" className={btn} disabled={!!busy} onClick={markDead}><Ban size={12} /> Mark as dead</button>}
          {d.state === "dead" && <button type="button" className={btn} disabled={!!busy} onClick={restore}><Play size={12} /> Bring back</button>}
        </span>
      </div>
      {d.state === "dead" && d.deadReason && <p className="mt-1.5 text-xs text-zinc-700">{d.deadReason}</p>}
      {msg && <p role="status" className={`mt-1.5 text-xs ${msg.ok ? "text-zinc-800" : "text-[#a12324]"}`}>{msg.text}</p>}
      {events.length > 0 && (
        <details className="mt-1.5">
          <summary className="cursor-pointer text-xs text-sky-700">Recent scans and checks ({events.length})</summary>
          <table className="mt-1 text-xs">
            <tbody>
              {events.slice(0, 15).map((e, i) => (
                <tr key={i} className="align-top">
                  <td className="py-0.5 pr-3 whitespace-nowrap text-zinc-500">{fmtDate(e.at)}</td>
                  <td className="pr-3 whitespace-nowrap">{SOURCE_NAME[e.source]}{e.jurisdiction ? ` · ${e.jurisdiction}` : ""}</td>
                  <td className={`pr-3 whitespace-nowrap font-medium ${e.outcome === "ok" ? "text-[#006c10]" : e.outcome === "fail" ? "text-[#a12324]" : "text-zinc-500"}`}>{e.outcome === "ok" ? "answered" : e.outcome === "fail" ? "failed" : "—"}</td>
                  <td className="text-zinc-600">{e.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </section>
  );
}

const LINK_KIND: Record<string, string> = { privacy: "Privacy", "cookie-policy": "Cookie policy", dnss: "Do Not Sell / opt-out", banner: "Banner link" };
function Look({ label, c }: { label: string; c?: ControlLook }) {
  if (!c) return <tr className="border-b border-zinc-100"><td className="py-1 pr-3 font-medium">{label}</td><td colSpan={5} className="text-zinc-400">not found on the first layer</td></tr>;
  return (
    <tr className="border-b border-zinc-100">
      <td className="py-1 pr-3 font-medium">{label}</td><td className="pr-3">“{c.text}”</td><td className="pr-3 tabular-nums">{c.width}×{c.height}px</td>
      <td className="pr-3 tabular-nums">{c.fontSize}px / {c.fontWeight}</td><td className="pr-3">{c.filled ? "filled" : c.bordered ? "outlined" : "plain text"}</td><td className="tabular-nums">{c.contrast}:1</td>
    </tr>
  );
}
function DesignTab({ scan }: { scan: SiteScan }) {
  const d = scan.design;
  const links = scan.scenarios.find((s) => s.scenario === "S0")?.linkChecks ?? [];
  const withdraw = scan.scenarios.find((s) => s.scenario === "S2")?.links.withdraw;
  return (
    <div className="space-y-4 text-sm">
      <section>
        <h3 className="mb-1 font-medium">Links checked ({links.length})</h3>
        {links.length === 0 ? <p className="text-xs text-zinc-500">No privacy, cookie-policy, opt-out or banner links were found, or link checks are turned off.</p> : (
          <table className="w-full text-xs">
            <thead className="bg-zinc-50 text-left text-zinc-600"><tr><th className="px-2 py-1.5">Kind</th><th className="px-2">Link text</th><th className="px-2">Address</th><th className="px-2">Result</th><th className="px-2">Page title</th></tr></thead>
            <tbody>{links.map((l) => (
              <tr key={l.href} className="border-b border-zinc-100">
                <td className="px-2 py-1">{LINK_KIND[l.kind] ?? l.kind}</td><td className="px-2">{l.text}</td>
                <td className="px-2 font-mono"><a href={l.href} target="_blank" rel="noreferrer" className="text-sky-700">{l.href}</a>{l.finalUrl && l.finalUrl !== l.href ? <div className="text-zinc-500">→ {l.finalUrl}</div> : null}</td>
                <td className={`px-2 ${l.ok ? (l.unexpectedTarget ? "text-[#7a5200]" : "text-zinc-700") : "text-[#a12324]"}`}>
                  {l.blocked ? "bot check (not judged)" : l.ok ? (l.unexpectedTarget ? `works (${l.status}), but doesn't look like the right page` : `works (${l.status})`) : l.problem}</td>
                <td className="px-2 text-zinc-600">{l.title}</td>
              </tr>))}</tbody>
          </table>
        )}
        {withdraw !== undefined && <p className="mt-1 text-xs text-zinc-600">Way to change the choice after accepting: {withdraw.length ? withdraw.join(" | ") : "none found"}</p>}
      </section>
      <section>
        <h3 className="mb-1 font-medium">Banner design</h3>
        {!d ? <p className="text-xs text-zinc-500">Not checked: no banner was shown, this is a reference location, or the check is turned off.</p> : (
          <div className="space-y-2 text-xs text-zinc-700">
            <table className="w-full"><thead className="text-left text-zinc-500"><tr><th className="py-1">Control</th><th>Text</th><th>Size</th><th>Font</th><th>Style</th><th>Text contrast</th></tr></thead>
              <tbody><Look label="Accept" c={d.accept} /><Look label="Reject" c={d.reject} />{d.settings && <Look label="Settings" c={d.settings} />}</tbody></table>
            <ul className="space-y-0.5">
              <li>Blocks the page: {d.blocksPage ? "yes" : "no"}{d.scrollLocked ? " · scrolling locked" : ""}</li>
              {d.impliedWording && <li>Wording: “{d.impliedWording}”</li>}
              {d.navigation && <li>Moving to another page without choosing: banner {d.navigation.bannerGone ? "went away" : "stayed"}{d.navigation.trackers.length + d.navigation.cookies.length ? `; then loaded ${[...d.navigation.trackers, ...d.navigation.cookies].join(", ")}` : "; nothing non-essential loaded"}</li>}
              {d.closeTest && <li>Closing the banner ({d.closeTest.method}): {d.closeTest.trackers.length + d.closeTest.cookies.length ? `then loaded ${[...d.closeTest.trackers, ...d.closeTest.cookies].join(", ")}` : "nothing non-essential loaded"}</li>}
              {d.toggles && <li>Settings switches ({d.toggles.via}): {d.toggles.items.length ? d.toggles.items.map((t) => `${t.label} ${t.checked ? "on" : "off"}${t.disabled ? " (fixed)" : ""}`).join(" · ") : "none read"}</li>}
              {d.errors.length > 0 && <li className="text-zinc-500">Probe notes: {d.errors.join("; ")}</li>}
            </ul>
            {d.screenshots.length > 0 && <div className="flex gap-2">{d.screenshots.map((k) => <a key={k} href={`/evidence/${k}`} target="_blank" rel="noreferrer"><img src={`/evidence/${k}`} alt={`Screenshot ${k}`} className="h-24 rounded border border-zinc-200" /></a>)}</div>}
          </div>
        )}
      </section>
    </div>
  );
}
function Evidence({ ev }: { ev: Record<string, unknown> }) {
  const [open, setOpen] = useState(false);
  if (!ev || Object.keys(ev).length === 0) return null;
  return (
    <div>
      <button className="inline-flex items-center text-xs text-sky-700" onClick={() => setOpen(!open)}>{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Evidence</button>
      {open && <pre className="mt-1 max-h-64 overflow-auto rounded bg-zinc-50 p-2 text-[11px] text-zinc-700">{JSON.stringify(ev, null, 2)}</pre>}
    </div>
  );
}

const SCENARIO_NAMES: Record<string, string> = { S0: "No choice made", S1: "Rejected / opted out", S2: "Accepted", S3: "GPC signal on" };

function ScanDetail({ meta, scan }: { meta: Meta; scan: SiteScan }) {
  const [tab, setTab] = useState<"findings" | "scenarios" | "cookies" | "trackers" | "design">("findings");
  const real = scan.findings.filter((f) => f.severity !== "info");
  const info = scan.findings.filter((f) => f.severity === "info");
  const cookieRows = useMemo(() => {
    const m = new Map<string, { c: Cookie; in: Record<string, boolean>; after: boolean }>();
    for (const s of scan.scenarios) for (const c of s.cookies) {
      const k = `${c.name}|${c.domain}`;
      const r = m.get(k) || { c, in: {}, after: false };
      r.in[s.scenario] = true;
      if (s.scenario === "S1" && c.setAfterAction) r.after = true;
      m.set(k, r);
    }
    return [...m.values()].sort((a, b) => a.c.name.localeCompare(b.c.name));
  }, [scan]);
  const trackerRows = useMemo(() => {
    const m = new Map<string, { vendor: string; category: string; hosts: Set<string>; in: Record<string, boolean>; afterReject: boolean; loader: boolean; gcs: Set<string> }>();
    for (const s of scan.scenarios) for (const r of s.requests) {
      if (!r.tracker) continue;
      const x = m.get(r.tracker.vendor) || { vendor: r.tracker.vendor, category: r.tracker.category, hosts: new Set(), in: {}, afterReject: false, loader: !!r.loader, gcs: new Set() };
      x.hosts.add(r.host); x.in[s.scenario] = true;
      if (s.scenario === "S1" && r.afterAction) x.afterReject = true;
      if (r.consentMode?.gcs) x.gcs.add(`${s.scenario}:${r.consentMode.gcs}`);
      m.set(r.tracker.vendor, x);
    }
    return [...m.values()].sort((a, b) => a.vendor.localeCompare(b.vendor));
  }, [scan]);
  const sids = scan.scenarios.map((s) => s.scenario);
  const ot = scan.scenarios.find((s) => s.cmp.onetrust)?.cmp.onetrust;
  return (
    <Card title={<span>{scan.jurisdiction} · {meta.passes.find((p) => p.id === scan.passId)?.label} <span className="font-normal text-zinc-500">· {fmtDate(scan.finishedAt)}</span></span>}
      right={<StatusBadge status={shown(scan)} />}>
      <div className="mb-3 grid gap-x-6 gap-y-1 text-xs text-zinc-600 md:grid-cols-3">
        <div>Location: {scan.egress ? `${scan.egress.country ?? "?"}${scan.egress.region ? "-" + scan.egress.region : ""} (${scan.geoMethod})` : scan.geoMethod}</div>
        <div>CMP: {scan.cmpVendor}{ot?.ruleName ? ` · OneTrust rule “${ot.ruleName}”${ot.ruleType ? ` (${ot.ruleType})` : ""}` : ""}</div>
        <div>Pages: {scan.scenarios[0]?.pages.length ?? 0} · Rules {scan.ruleSetVersion}</div>
        {!scan.live.live && <div className="text-zinc-800">Not live: {scan.live.reason}</div>}
        {scan.live.redirects && <div className="md:col-span-3"><span>Start page redirects:</span><RedirectChain hops={scan.live.redirects} className="mt-0.5" /></div>}
        {scan.error && <div className="text-[#a12324]">Error: {scan.error}</div>}
      </div>
      {scan.redirect && (
        <div className={`mb-3 flex gap-2 rounded px-3 py-2 text-sm ${scan.redirect.ownStart ? "bg-zinc-50 text-zinc-700" : "bg-violet-50 text-violet-900"}`}>
          <CornerUpRight size={16} aria-hidden className="mt-0.5 shrink-0" />
          {scan.redirect.ownStart
            ? <span>The start page redirects to <b className="break-all">{scan.redirect.to}</b>, but this host has pages of its own, so those were assessed, starting at <span className="break-all">{scan.redirect.ownStart}</span>.</span>
            : <span>Redirects to <b className="break-all">{scan.redirect.to}</b>. This host has no pages of its own, so it isn't assessed for compliance: nothing the target site does counts here. The target is assessed as its own site when it's in the site list.</span>}
          {scan.redirect.sameDomain && <span className="ml-auto shrink-0"><HostSwitchMark /></span>}
        </div>
      )}
      <div className="mb-3 flex gap-1 border-b border-zinc-200">
        {([["findings", `Findings (${real.length})`], ["scenarios", "Scenarios"], ["cookies", `Cookies (${cookieRows.length})`], ["trackers", `Trackers (${trackerRows.length})`], ["design", "Banner & links"]] as const).map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)} className={`-mb-px border-b-2 px-3 py-1.5 text-sm ${tab === k ? "border-zinc-900 font-medium" : "border-transparent text-zinc-500"}`}>{l}</button>
        ))}
      </div>
      {tab === "findings" && (
        <div className="space-y-2">
          {real.length === 0 && <p className="text-sm text-zinc-500">No findings.</p>}
          {[...real, ...info].map((f, i) => (
            <div key={i} className="rounded border border-zinc-100 p-2.5">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <SevBadge s={f.severity} />
                {f.severity !== "info" && <ConfidenceBadge c={f.confidence} />}
                <span className="font-medium">{meta.checks[f.checkId]?.title ?? f.checkId}</span>
                {f.subject !== "-" && (meta.cookieChecks?.includes(f.checkId) && scan.cookiePatterns?.[f.subject]
                  ? <a href={cookieHref(scan.cookiePatterns[f.subject])} title="Open in the Cookies list" className="rounded bg-zinc-100 px-1 font-mono text-xs text-sky-700 hover:underline">{f.subject}</a>
                  : <code className="rounded bg-zinc-100 px-1 text-xs">{f.subject}</code>)}
                {f.scenario && <span className="text-xs text-zinc-500">{f.scenario} · {SCENARIO_NAMES[f.scenario]}</span>}
                {f.source === "model" && <span className="text-xs text-violet-700">model-assisted</span>}
                {COUNT_MODE === "confirmed" && f.severity !== "info" && !(f.confidence === "confirmed" && (meta.checks[f.checkId]?.kind ?? "compliance") === "compliance") &&
                  <span className="text-xs text-zinc-500">not counted toward status</span>}
              </div>
              <p className="mt-1 text-sm text-zinc-700">{f.message}</p>
              <p className="text-xs text-zinc-500">{meta.checks[f.checkId]?.help}</p>
              <Evidence ev={f.evidence} />
            </div>
          ))}
        </div>
      )}
      {tab === "scenarios" && (
        <div className="grid gap-3 md:grid-cols-2">
          {scan.scenarios.map((s) => (
            <div key={s.scenario} className="rounded border border-zinc-200 p-3 text-sm">
              <div className="font-medium">{s.scenario} · {SCENARIO_NAMES[s.scenario]}</div>
              <ul className="mt-1 space-y-0.5 text-xs text-zinc-700">
                <li>Banner: {s.cmp.bannerShown ? `shown (${s.cmp.vendor})` : `not shown${s.cmp.vendor !== "none" ? ` (${s.cmp.vendor} present)` : ""}`}</li>
                {s.scenario === "S1" && <li>Reject: {s.cmp.rejectMethod ?? s.cmp.clickResult ?? "not attempted"}{s.cmp.bannerReappearedAfterReload ? " · banner came back after reload" : ""}</li>}
                {s.scenario === "S2" && <li>Accept: {s.cmp.acceptMethod ?? s.cmp.clickResult ?? "not attempted"}</li>}
                {s.cmp.onetrust?.activeGroups && <li>OneTrust active groups: {s.cmp.onetrust.activeGroups.join(", ")}</li>}
                {s.cmp.onetrust?.consentGroups && <li>OptanonConsent groups: {Object.entries(s.cmp.onetrust.consentGroups).map(([k, v]) => `${k}:${v}`).join(", ")}</li>}
                <li>Pages visited: {s.pages.length}{s.pageErrors.length ? ` · ${s.pageErrors.length} failed` : ""} · {s.cookies.length} cookies · {s.requests.filter((r) => r.tracker).length} tracker requests · {Math.round(s.durationMs / 1000)}s</li>
                {s.scenario === "S0" && <li>Privacy links: {s.links.privacy.length ? s.links.privacy.slice(0, 2).join(" | ") : "none"}{" · "}Opt-out links: {s.links.dnss.length ? s.links.dnss.slice(0, 2).join(" | ") : "none"}</li>}
                {s.blocked && <li className="text-[#a12324]">Blocked: {s.blocked.detail}</li>}
              </ul>
              {s.screenshots.length > 0 && (
                <div className="mt-2 flex gap-2">
                  {s.screenshots.map((k) => <a key={k} href={`/evidence/${k}`} target="_blank" rel="noreferrer"><img src={`/evidence/${k}`} alt={`Screenshot ${k}`} className="h-24 rounded border border-zinc-200" /></a>)}
                </div>
              )}
              {s.pageErrors.length > 0 && <details className="mt-1 text-xs text-zinc-500"><summary>Page errors</summary>{s.pageErrors.map((e, i) => <div key={i}>{e.url}: {e.error}</div>)}</details>}
            </div>
          ))}
        </div>
      )}
      {tab === "design" && <DesignTab scan={scan} />}
      {tab === "cookies" && (
        <div className="overflow-x-auto"><Paged items={cookieRows} k="scan-cookies" reset={scan.runId + scan.siteId} size={50}>{(page) => (
          <table className="w-full text-xs">
            <thead className="bg-zinc-50 text-left text-zinc-600"><tr><th className="px-2 py-1.5">Name</th><th className="px-2">Domain</th><th className="px-2">Category (KB)</th><th className="px-2">OneTrust group</th><th className="px-2">Expires</th>{sids.map((x) => <th key={x} className="px-2 text-center">{x}</th>)}<th className="px-2">After reject</th><th className="px-2">Value shape</th></tr></thead>
            <tbody>
              {page.map(({ c, in: inS, after }) => (
                <tr key={c.name + c.domain} className="border-b border-zinc-100">
                  <td className="px-2 py-1 font-mono">{scan.cookiePatterns?.[c.name] ? <a href={cookieHref(scan.cookiePatterns[c.name])} className="text-sky-700 hover:underline" title="Open in the Cookies list">{c.name}</a> : c.name}
                    {scan.cookiePatterns?.[c.name] && scan.cookiePatterns[c.name] !== c.name && <div className="text-[10px] text-zinc-400">{scan.cookiePatterns[c.name]}</div>}</td><td className="px-2">{c.domain} <span className="text-zinc-400">{c.party}</span></td>
                  <td className="px-2" title={c.kbHint}>{c.kbCategory === "unknown" ? "unclassified" : c.kbCategory}{c.kbPlatform ? ` · ${c.kbPlatform}` : ""}
                    {c.kbMatch && KB_MATCH[c.kbMatch] && <span className="ml-1 text-zinc-400">({KB_MATCH[c.kbMatch]})</span>}</td>
                  <td className="px-2">{c.otCategory ? `${c.otCategory}${ot?.groupNames?.[c.otCategory] ? ` · ${ot.groupNames[c.otCategory]}` : ""}` : ot?.cookieGroups ? <span className="text-zinc-400">not listed</span> : ""}</td>
                  <td className="px-2 tabular-nums">{c.expiresDays === null ? "session" : `${c.expiresDays} d`}</td>
                  {sids.map((x) => <td key={x} className="px-2 text-center">{inS[x] ? "●" : ""}</td>)}
                  <td className="px-2">{after ? "set/refreshed" : ""}</td><td className="px-2 text-zinc-500">{c.valueShape}</td>
                </tr>
              ))}
            </tbody>
          </table>)}</Paged>
          <p className="mt-2 text-xs text-zinc-500">Cookie values are never stored; only their shape and a hash.</p>
        </div>
      )}
      {tab === "trackers" && <Paged items={trackerRows} k="scan-trackers" reset={scan.runId + scan.siteId} size={50}>{(page) => (
        <table className="w-full text-xs">
          <thead className="bg-zinc-50 text-left text-zinc-600"><tr><th className="px-2 py-1.5">Vendor</th><th className="px-2">Category</th><th className="px-2">Hosts</th>{sids.map((x) => <th key={x} className="px-2 text-center">{x}</th>)}<th className="px-2">After reject</th><th className="px-2">Consent Mode</th></tr></thead>
          <tbody>
            {page.map((t) => (
              <tr key={t.vendor} className="border-b border-zinc-100">
                <td className="px-2 py-1">{t.vendor}{t.loader && <span className="ml-1 text-zinc-400">(tag loader)</span>}</td><td className="px-2">{t.category}</td>
                <td className="px-2 text-zinc-600">{[...t.hosts].join(", ")}</td>
                {sids.map((x) => <td key={x} className="px-2 text-center">{t.in[x] ? "●" : ""}</td>)}
                <td className="px-2">{t.afterReject ? "yes" : ""}</td><td className="px-2 text-zinc-600">{[...t.gcs].join(" ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}</Paged>}
    </Card>
  );
}

// ------------------------------------------------------------------ issues

interface IssueGroup { id: string; sites: number; findings: number; isCookie: boolean; sev: number; subjects: number; names: number }
interface IssueSubject { subject: string; sites: number; cookiePattern?: string; names: string[]; patterns: string[]; platform?: string;
  where: { siteId: string; siteUrl: string; jurisdiction: string; severity: Severity; confidence: Confidence; names: string[] }[] }

function IssuesView({ meta }: { meta: Meta }) {
  const scoredIds = meta.jurisdictions.filter((j) => j.regime !== "reference").map((j) => j.id);
  const [jf, setJf] = useState("scored");
  const [sev, setSev] = useState("");
  const [bu, setBu] = useState("");
  const [showInfo, setShowInfo] = useState(false);
  const [conf, setConf] = useState(COUNT_MODE === "confirmed" ? "counted" : "");
  const initial = window.location.hash.split("/")[2];
  const [open, setOpen] = useState<string | null>(initial ?? null);
  const [cg, setCgState] = useState<"pattern" | "platform" | "name">(() => (localStorage.getItem("cookieGrouping") as "pattern" | "platform" | "name" | null) ?? "pattern");
  const setCg = (v: string) => { localStorage.setItem("cookieGrouping", v); setCgState(v as typeof cg); };
  // The filters go to the server; it answers one line per check, and the rows under a check page by page.
  const params: ListParams = { jf, sev, bu, conf, info: showInfo, cg };
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== "" && v !== false).map(([k, v]) => [k, v === true ? "1" : String(v)]));
  const res = useLoad<{ rows: IssueGroup[]; facets: { organizations: string[] } }>(`/api/issues?${qs}`);
  if (!res.data) return <p className="text-sm text-zinc-500">{res.error ?? "Loading…"}</p>;
  const bus = res.data.facets.organizations;
  const sorted = res.data.rows;
  return (
    <Card title="Issues by check" right={<a href="/api/export/findings.csv" className="inline-flex items-center gap-1 text-xs text-sky-700"><Download size={12} /> Export all findings (CSV)</a>}>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <Select label="Jurisdiction" value={jf} onChange={setJf} options={[["scored", `Scored (${scoredIds.join(", ")})`], ["", "All"], ...meta.jurisdictions.map((j) => [j.id, j.id] as [string, string])]} />
        <Select label="Severity" value={sev} onChange={setSev} options={[["", "All"], ...SEV_ORDER.map((s) => [s, s] as [string, string])]} />
        <Select label="Confidence" value={conf} onChange={setConf} options={[["", "All"], ["counted", "Counts when confirmed only"], ["confirmed", "Confirmed"], ["likely", "Likely"], ["check", "Check by hand"]]} />
        <Select label="Organization" value={bu} onChange={setBu} options={[["", "All"], ...bus.map((b) => [b, b] as [string, string])]} />
        <Select label="Group cookies by" value={cg} onChange={setCg} options={[["pattern", "Similar names"], ["platform", "Platform"], ["name", "Exact name"]]} />
        <label className="flex items-center gap-1 text-xs text-zinc-600"><input type="checkbox" checked={showInfo} onChange={(e) => setShowInfo(e.target.checked)} /> Include scan status (blocked, not live)</label>
      </div>
      {sorted.length === 0 && <p className="text-sm text-zinc-500">No findings match.</p>}
      <div className={`divide-y divide-zinc-100 ${res.loadedUrl !== `/api/issues?${qs}` ? "opacity-60" : ""}`}>
        {sorted.map((g) => (
          <div key={g.id} className="py-2">
            <button className="flex w-full items-center gap-2 text-left" onClick={() => setOpen(open === g.id ? null : g.id)}>
              {open === g.id ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <SevBadge s={meta.checks[g.id]?.severity ?? "info"} />
              <span className="font-medium">{meta.checks[g.id]?.title ?? g.id}</span>
              <span className="ml-auto text-sm tabular-nums text-zinc-700">{g.sites} site{g.sites === 1 ? "" : "s"} · {g.findings} finding{g.findings === 1 ? "" : "s"}{g.isCookie && g.subjects !== g.names ? ` · ${g.subjects} group${g.subjects === 1 ? "" : "s"} of ${g.names} cookie names` : ""}</span>
            </button>
            {open === g.id && (
              <div className="ml-6 mt-2">
                <p className="mb-2 text-xs text-zinc-500">{meta.checks[g.id]?.help}</p>
                <IssueSubjects meta={meta} id={g.id} isCookie={g.isCookie} cg={cg} params={params} />
              </div>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}

function IssueSubjects({ meta, id, isCookie, cg, params }: { meta: Meta; id: string; isCookie: boolean; cg: "pattern" | "platform" | "name"; params: ListParams }) {
  const pg = useServerList<PageOf<IssueSubject>>("issue-rows", `/api/issues/${encodeURIComponent(id)}`, params, { defaultSize: 25 });
  if (!pg.data) return <p className="text-xs text-zinc-500">{pg.error ?? "Loading…"}</p>;
  return (
    <div id={pg.anchor} className={pg.stale ? "opacity-60" : ""}>
      {pg.pager}
      <table className="w-full text-xs">
        <thead className="bg-zinc-50 text-left text-zinc-600"><tr><th className="px-2 py-1">{isCookie ? (cg === "platform" ? "Platform" : cg === "pattern" ? "Cookie (similar names)" : "Cookie") : "Subject"}</th><th className="px-2">Sites</th><th className="px-2">Where</th></tr></thead>
        <tbody>
          {pg.rows.map((r) => (
            <tr key={r.subject} className="border-b border-zinc-100 align-top">
              <td className="px-2 py-1">
                {r.cookiePattern ? (
                  <>
                    {cg === "platform"
                      ? <div className="font-medium">{r.subject}</div>
                      : <a href={cookieHref(cg === "pattern" ? r.subject : r.cookiePattern)} className="font-mono text-sky-700 hover:underline" title="Open in the Cookies list">{r.subject}</a>}
                    {cg !== "platform" && r.platform && <div className="text-zinc-500">{r.platform}</div>}
                    {cg === "platform" && <div className="mt-0.5 flex flex-wrap gap-x-2">{r.patterns.map((p) => <a key={p} href={cookieHref(p)} className="font-mono text-sky-700 hover:underline">{p}</a>)}</div>}
                    {cg !== "name" && r.names.length > 1 && (
                      <details className="text-zinc-500"><summary className="cursor-pointer">{r.names.length} names</summary>
                        <div className="font-mono">{r.names.slice(0, 30).join(", ")}{r.names.length > 30 ? ` and ${r.names.length - 30} more` : ""}</div></details>
                    )}
                  </>
                ) : <span className="font-mono">{r.subject}</span>}
              </td>
              <td className="px-2 tabular-nums">{r.sites}</td>
              <td className="px-2"><ShowMore items={r.where} render={(w) => {
                const extra = [w.jurisdiction, w.severity !== meta.checks[id]?.severity ? w.severity : "", w.confidence !== "confirmed" ? CONFIDENCE[w.confidence]?.label.toLowerCase() ?? w.confidence : "",
                  w.names.length > 1 ? `${w.names.length} names` : ""].filter(Boolean).join(", ");
                return <a key={`${w.siteId}|${w.jurisdiction}`} href={`#/site/${w.siteId}/${w.jurisdiction}`} title={r.cookiePattern ? w.names.join(", ") : undefined} className="mr-2 inline-block text-sky-700">{w.siteUrl.replace(/^https?:\/\//, "")} <span className="text-zinc-500">({extra})</span></a>;
              }} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      {pg.bottomPager}
    </div>
  );
}

// ------------------------------------------------------------------ cookies (across all sites)

type Category = "necessary" | "functional" | "analytics" | "marketing" | "personalization" | "unknown";
interface CookieKb { entry: string; wildcard: boolean; description?: string; retention?: string; owner?: string; privacyUrl?: string; vendorDomains?: string; reviewNote?: string }
interface CookieUse { siteId: string; siteUrl: string; organization: string; seen: Record<string, string[]>; names: string[]; otGroup?: string; otDescription?: string }
interface CookieFindingRow { checkId: string; severity: Severity; confidence: Confidence; siteId: string; siteUrl: string; jurisdiction: string; subject: string; message: string }
interface CookieRow {
  key: string; pattern: string; names: { name: string; sites: number }[]; platform?: string; category: Category; otherCategories: Category[]; kb?: CookieKb; kbMatch: string[];
  domains: string[]; party: string[]; expiresDays: { min: number | null; max: number | null; session: boolean }; sites: CookieUse[];
  beforeChoice: number; afterReject: number; withGpc: number; oneTrustGroups: string[]; oneTrustDescriptions: string[]; findings: CookieFindingRow[]; findingCounts: Record<string, number>;
}
const CAT_CLS: Record<Category, string> = {
  necessary: "bg-[#0aac23]/10 text-[#006c10] ring-[#0aac23]/30", functional: "bg-sky-50 text-sky-800 ring-sky-200",
  analytics: "bg-[#fbb315]/15 text-[#7a5200] ring-[#fbb315]/50", marketing: "bg-[#dc3c3d]/10 text-[#a12324] ring-[#dc3c3d]/30",
  personalization: "bg-violet-50 text-violet-800 ring-violet-200", unknown: "bg-zinc-100 text-zinc-600 ring-zinc-300",
};
const CatBadge = ({ c }: { c: Category }) => <span className={`rounded-full px-2 py-0.5 text-[11px] ring-1 whitespace-nowrap ${CAT_CLS[c] ?? CAT_CLS.unknown}`}>{c === "unknown" ? "unclassified" : c}</span>;
const fmtDays = (d: number | null) => d === null ? "session" : d < 1 ? "< 1 day" : d < 60 ? `${Math.round(d)} day${Math.round(d) === 1 ? "" : "s"}` : d < 730 ? `${Math.round(d / 30)} months` : `${Math.round(d / 36.5) / 10} years`;
const lifetime = (e: CookieRow["expiresDays"]) => {
  const parts = [e.session ? "session" : "", e.min === null ? "" : e.min === e.max ? fmtDays(e.min) : `${fmtDays(e.min)} – ${fmtDays(e.max)}`].filter(Boolean);
  return parts.join(", ") || "—";
};
const SCEN_SHORT: Record<string, string> = { S0: "before choice", S1: "after reject", S2: "after accept", S3: "with GPC" };

function CookiesView({ meta, focus }: { meta: Meta; focus?: string }) {
  const [grouping, setGrouping] = useState<"pattern" | "name">("pattern");
  const [q, setQ] = useState("");
  const [cat, setCat] = useState("");
  const [plat, setPlat] = useState("");
  const [party, setParty] = useState("");
  const [when, setWhen] = useState("");
  const [fnd, setFnd] = useState("");
  const [org, setOrg] = useState("");
  const [jur, setJur] = useState("");
  const [sort, setSort] = useState<[string, number]>(["sites", 1]);
  const [open, setOpen] = useState<string | null>(focus ?? null);
  // A link from a finding opens that cookie with no filters in the way.
  useEffect(() => { if (focus) { setOpen(focus); setGrouping("pattern"); setQ(""); setCat(""); setPlat(""); setParty(""); setWhen(""); setFnd(""); setOrg(""); setJur(""); } }, [focus]);
  const qd = useDebounced(q);
  const inv = useServerList<PageOf<CookieRow> & { grouping: string; sitesScanned: number; facets: { all: number; names: number; platforms: string[]; organizations: string[]; checkIds: string[] } }>(
    "cookies", "/api/cookies", { group: grouping, q: qd, cat, plat, party, when, fnd, org, jur, sort: sort[0], dir: sort[1] }, { focus, keyOf: (r) => r.key });
  const pg = inv;
  // A link to one cookie: the server answers the page that holds it; then bring it into view.
  useEffect(() => {
    if (!open || inv.stale) return;
    document.getElementById(`cookie-${open}`)?.scrollIntoView({ block: "center" });
  }, [open, inv.stale, inv.data?.page]);
  const f = inv.data?.facets;
  const rows = inv.rows;
  const platforms = f?.platforms ?? [];
  const orgs = f?.organizations ?? [];
  const checkIds = f?.checkIds ?? [];
  const filtering = !!(q || cat || plat || party || when || fnd || org || jur);
  const clear = () => { setQ(""); setCat(""); setPlat(""); setParty(""); setWhen(""); setFnd(""); setOrg(""); setJur(""); };
  if (!inv.data) return <p className="text-sm text-zinc-500">{inv.error ?? "Loading…"}</p>;
  return (
    <Card title={`Cookies (${inv.data.total} of ${f!.all}${grouping === "pattern" ? `, from ${f!.names} names` : ""}) on ${inv.data.sitesScanned} scanned site(s)`}
      right={<a href={`/api/export/cookies.csv?group=${grouping}`} className="inline-flex items-center gap-1 text-xs text-sky-700"><Download size={12} /> Export CSV</a>}>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <input type="search" aria-label="Search cookies" className="w-72 rounded border border-zinc-300 px-2 py-1 text-sm" placeholder="Search name, platform, owner, description, site" value={q} onChange={(e) => setQ(e.target.value)} />
        <Select label="Show" value={grouping} onChange={(v) => setGrouping(v as "pattern" | "name")} options={[["pattern", "Similar names together"], ["name", "Each name"]]} />
        <Select label="Category" value={cat} onChange={setCat} options={[["", "All"], ...(["necessary", "functional", "analytics", "marketing", "personalization", "unknown"] as Category[]).map((c) => [c, c === "unknown" ? "unclassified" : c] as [string, string])]} />
        <Select label="Platform" value={plat} onChange={setPlat} options={[["", "All"], ["-", "Unknown"], ...platforms.map((p) => [p, p] as [string, string])]} />
        <Select label="Party" value={party} onChange={setParty} options={[["", "Any"], ["first", "First party"], ["third", "Third party"]]} />
        <Select label="Set" value={when} onChange={setWhen} options={[["", "Any time"], ["before", "Before any choice"], ["reject", "After reject"], ["gpc", "With GPC on"]]} />
        <Select label="Findings" value={fnd} onChange={setFnd} options={[["", "Any"], ["any", "With findings"], ["none", "No findings"], ...checkIds.map((c) => [c, meta.checks[c]?.title ?? c] as [string, string])]} />
        <Select label="Organization" value={org} onChange={setOrg} options={[["", "All"], ...orgs.map((o) => [o, o] as [string, string])]} />
        <Select label="Seen in" value={jur} onChange={setJur} options={[["", "Any location"], ...meta.jurisdictions.map((j) => [j.id, j.id] as [string, string])]} />
        {filtering && <button type="button" onClick={clear} className="text-xs text-sky-700">Clear filters</button>}
      </div>
      <div id={pg.anchor} className={`overflow-x-auto ${pg.stale ? "opacity-60" : ""}`}>
        {pg.pager}
        <table className="w-full text-sm">
          <thead className="border-b border-zinc-200 bg-zinc-50">
            <tr>
              <Th label="Cookie" k="name" sort={sort} setSort={setSort} />
              <Th label="Platform / owner" k="platform" sort={sort} setSort={setSort} />
              <Th label="Category" k="category" sort={sort} setSort={setSort} />
              <Th label="Lifetime" k="life" sort={sort} setSort={setSort} />
              <Th label="Sites" k="sites" sort={sort} setSort={setSort} className="text-right" />
              <Th label="Before choice" k="before" sort={sort} setSort={setSort} className="text-right" />
              <Th label="Findings" k="findings" sort={sort} setSort={setSort} className="text-right" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const isOpen = open === r.key;
              return (
                <Fragment key={r.key}>
                  <tr id={`cookie-${r.key}`} className={`cursor-pointer border-b border-zinc-100 align-top hover:bg-zinc-50 ${isOpen ? "bg-sky-50/40" : ""} ${focus === r.key ? "ring-2 ring-inset ring-sky-300" : ""}`}
                    onClick={() => setOpen(isOpen ? null : r.key)} aria-expanded={isOpen}>
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-1 font-mono">{isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}{r.key}</div>
                      {r.names.length > 1 && <div className="ml-4 text-xs text-zinc-500">{r.names.length} names: <span className="font-mono">{r.names.slice(0, 3).map((n) => n.name).join(", ")}{r.names.length > 3 ? ", …" : ""}</span></div>}
                      {(r.kb?.description || r.oneTrustDescriptions[0]) && <div className="ml-4 max-w-md text-xs text-zinc-600">{r.kb?.description ?? r.oneTrustDescriptions[0]}</div>}
                    </td>
                    <td className="px-3 py-2 text-zinc-700">{r.platform || <span className="text-zinc-400">unknown</span>}{r.kb?.owner && r.kb.owner !== r.platform && <div className="text-xs text-zinc-500">{r.kb.owner}</div>}</td>
                    <td className="px-3 py-2"><CatBadge c={r.category} />{r.oneTrustGroups.length > 0 && <div className="mt-0.5 text-[11px] text-zinc-500">OneTrust: {r.oneTrustGroups.slice(0, 2).join(", ")}{r.oneTrustGroups.length > 2 ? "…" : ""}</div>}</td>
                    <td className="px-3 py-2 text-xs text-zinc-600 whitespace-nowrap">{lifetime(r.expiresDays)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{r.sites.length}</td>
                    <td className={`px-3 py-2 text-right tabular-nums ${r.beforeChoice && r.category !== "necessary" && r.category !== "functional" ? "text-[#a12324]" : ""}`}>{r.beforeChoice || ""}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{r.findings.length || ""}</td>
                  </tr>
                  {isOpen && (
                    <tr className="border-b border-zinc-200 bg-sky-50/40">
                      <td colSpan={7} className="px-6 pb-4 pt-1">
                        <CookieDetail r={r} meta={meta} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {inv.data.total === 0 && <tr><td colSpan={7} className="px-3 py-4 text-sm text-zinc-500">{f!.all ? "No cookies match these filters." : "No cookies yet: run a scan first."}</td></tr>}
          </tbody>
        </table>
        {pg.bottomPager}
      </div>
      <p className="mt-3 text-xs text-zinc-500">From each site's latest scan in every location. Descriptions, owners and retention come from the Open Cookie Database or the Privacy team's overrides; OneTrust descriptions come from the site's own OneTrust cookie list.
        “Similar names together” joins names that differ only by an ID, such as <span className="font-mono">_ga_ABC123</span> and <span className="font-mono">_ga_XYZ789</span> → <span className="font-mono">_ga_*</span>.</p>
    </Card>
  );
}

function CookieDetail({ r, meta }: { r: CookieRow; meta: Meta }) {
  const kb = r.kb;
  const byCheck = new Map<string, CookieFindingRow[]>();
  for (const f of r.findings) byCheck.set(f.checkId, [...(byCheck.get(f.checkId) ?? []), f]);
  const MATCH: Record<string, string> = { reviewed: "Privacy team's list", domain: "database, on the vendor's domain", name: "database, by name", generic: "name too generic to classify", none: "not in the database" };
  return (
    <div className="grid gap-4 text-xs text-zinc-700 lg:grid-cols-2">
      <section className="space-y-1">
        <h4 className="text-sm font-medium text-zinc-900">About this cookie</h4>
        <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1">
          <dt className="text-zinc-500">Description</dt><dd>{kb?.description ?? <span className="text-zinc-400">none in the knowledge base</span>}</dd>
          {r.oneTrustDescriptions.length > 0 && <><dt className="text-zinc-500">OneTrust says</dt><dd>{r.oneTrustDescriptions.map((d, i) => <div key={i}>“{d}”</div>)}</dd></>}
          <dt className="text-zinc-500">Platform</dt><dd>{r.platform ?? "—"}</dd>
          <dt className="text-zinc-500">Owner (data controller)</dt><dd>{kb?.owner ?? "—"}{kb?.privacyUrl && <> · <a href={kb.privacyUrl} target="_blank" rel="noreferrer" className="text-sky-700">privacy page <ExternalLink size={10} className="inline" /></a></>}</dd>
          <dt className="text-zinc-500">Category</dt><dd><CatBadge c={r.category} />{r.otherCategories.length > 0 && <span className="ml-2 text-zinc-500">also seen as {r.otherCategories.join(", ")}</span>}</dd>
          <dt className="text-zinc-500">Classified by</dt><dd>{r.kbMatch.map((m) => MATCH[m] ?? m).join("; ") || "—"}{kb && <> (entry <span className="font-mono">{kb.entry}{kb.wildcard ? "*" : ""}</span>)</>}</dd>
          {kb?.reviewNote && <><dt className="text-zinc-500">Privacy team note</dt><dd>{kb.reviewNote}</dd></>}
          <dt className="text-zinc-500">Retention (stated)</dt><dd>{kb?.retention ?? "—"}</dd>
          <dt className="text-zinc-500">Lifetime seen</dt><dd>{lifetime(r.expiresDays)}</dd>
          {kb?.vendorDomains && <><dt className="text-zinc-500">Vendor domains</dt><dd>{kb.vendorDomains}</dd></>}
          <dt className="text-zinc-500">Set on domains</dt><dd className="font-mono">{r.domains.slice(0, 12).join(", ")}{r.domains.length > 12 ? ` and ${r.domains.length - 12} more` : ""} <span className="font-sans text-zinc-500">({r.party.join(" and ")} party)</span></dd>
          {r.oneTrustGroups.length > 0 && <><dt className="text-zinc-500">OneTrust groups</dt><dd>{r.oneTrustGroups.join(", ")}</dd></>}
          <dt className="text-zinc-500">When it's set</dt><dd>before any choice on {r.beforeChoice} site(s) · after reject on {r.afterReject} · with GPC on {r.withGpc}</dd>
        </dl>
        {r.names.length > 1 && (
          <div className="pt-2">
            <h4 className="mb-1 text-sm font-medium text-zinc-900">Names in this group ({r.names.length})</h4>
            <div className="max-h-32 overflow-auto font-mono">{r.names.map((n) => <span key={n.name} className="mr-3 inline-block">{n.name} <span className="font-sans text-zinc-400">({n.sites})</span></span>)}</div>
          </div>
        )}
      </section>
      <section className="space-y-3">
        <div>
          <h4 className="mb-1 text-sm font-medium text-zinc-900">Findings ({r.findings.length})</h4>
          {r.findings.length === 0 ? <p className="text-zinc-500">None.</p> : [...byCheck.entries()].map(([id, fs]) => (
            <details key={id} open={byCheck.size === 1} className="mb-1">
              <summary className="cursor-pointer"><SevBadge s={meta.checks[id]?.severity ?? fs[0].severity} /> <span className="font-medium">{meta.checks[id]?.title ?? id}</span> <span className="text-zinc-500">· {new Set(fs.map((f) => f.siteId)).size} site(s)</span>
                <a href={`#/issues/${id}`} onClick={(e) => e.stopPropagation()} className="ml-2 whitespace-nowrap text-sky-700">all sites with this issue →</a></summary>
              <ul className="ml-4 mt-1 space-y-0.5"><ShowMore items={fs} render={(f, i) => (
                <li key={i}><a href={`#/site/${f.siteId}/${f.jurisdiction}`} className="text-sky-700">{f.siteUrl.replace(/^https?:\/\//, "")}</a> <span className="text-zinc-500">({f.jurisdiction}{f.subject !== r.key ? `, ${f.subject}` : ""}{f.confidence !== "confirmed" ? `, ${CONFIDENCE[f.confidence]?.label.toLowerCase()}` : ""})</span> {f.message}</li>
              )} /></ul>
            </details>
          ))}
        </div>
        <div>
          <h4 className="mb-1 text-sm font-medium text-zinc-900">Sites ({r.sites.length})</h4>
          <Paged items={r.sites} k="cookie-sites" reset={r.key}>{(page) => (
          <table className="w-full">
            <thead className="text-left text-zinc-500"><tr><th className="py-0.5 pr-3">Site</th><th className="pr-3">Organization</th><th className="pr-3">Seen</th><th>OneTrust group</th></tr></thead>
            <tbody>{page.map((s) => (
              <tr key={s.siteId} className="border-t border-zinc-100 align-top">
                <td className="py-0.5 pr-3"><a href={`#/site/${s.siteId}`} className="whitespace-nowrap text-sky-700">{s.siteUrl.replace(/^https?:\/\//, "")}</a>{r.names.length > 1 && <div className="font-mono text-[10px] text-zinc-400">{s.names.join(", ")}</div>}</td>
                <td className="pr-3">{s.organization || "—"}</td>
                <td className="pr-3">{Object.entries(s.seen).map(([j, sc]) => <div key={j}><span className="font-medium">{j}</span>: {sc.sort().map((x) => SCEN_SHORT[x] ?? x).join(", ")}</div>)}</td>
                <td>{s.otGroup ?? "—"}{s.otDescription && <div className="text-zinc-500" title={s.otDescription}>“{s.otDescription.slice(0, 80)}{s.otDescription.length > 80 ? "…" : ""}”</div>}</td>
              </tr>
            ))}</tbody>
          </table>)}</Paged>
        </div>
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ scans (runs)

function RunsView({ meta }: { meta: Meta }) {
  const runs = useServerList<PageOf<Run>>("runs", "/api/runs", {}, { defaultSize: 25 });
  const [passId, setPassId] = useState(meta.passes[0].id);
  const [maxPages, setMaxPages] = useState(String(meta.settings.maxPages));
  const [fresh, setFresh] = useState(false);
  const [reach, setReach] = useState(meta.settings.reachabilityCheck ?? true);
  const [egress, setEgress] = useState<any>(null);
  const [checking, setChecking] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(meta.activeRun);
  const active = useLoad<Run>(activeId ? `/api/runs/${activeId}` : null);
  useEffect(() => {
    if (!activeId) return;
    const t = setInterval(() => { active.reload(); runs.reload(); }, 2000);
    return () => clearInterval(t);
  }, [activeId]);
  const watched = useRef<string | null>(null); // runs opened with "Log" stay open
  useEffect(() => { if (active.data && active.data.state !== "running" && watched.current !== activeId) setTimeout(() => setActiveId(null), 2500); }, [active.data?.state]);
  const checkLoc = async () => { setChecking(true); try { setEgress(await api("/api/egress")); } catch (e: any) { setMsg(e.message); } setChecking(false); };
  const start = async () => {
    setMsg(null);
    try { const r = await api<Run>("/api/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ passId, maxPages: Number(maxPages), freshCrawl: fresh, reachabilityCheck: reach }) }); setActiveId(r.id); runs.reload(); }
    catch (e: any) { setMsg(e.message); }
  };
  const resume = async (id: string) => { try { const r = await api<Run>(`/api/runs/${id}/resume`, { method: "POST" }); setActiveId(r.id); } catch (e: any) { setMsg(e.message); } };
  const cancel = async (id: string) => { try { await api(`/api/runs/${id}/cancel`, { method: "POST" }); } catch (e: any) { setMsg(e.message); } };
  const run = active.data;
  return (
    <div className="space-y-4">
      {meta.cloud ? <Card title="Start a scan"><CloudScanForm cloud={meta.cloud} user={meta.user} defaultMaxPages={meta.settings.maxPages} defaultReachabilityCheck={meta.settings.reachabilityCheck ?? true} onStarted={(id) => { setActiveId(id); runs.reload(); }} /></Card> :
      <Card title="Start a pass">
        <ol className="mb-3 list-decimal space-y-0.5 pl-5 text-sm text-zinc-700">
          {meta.passes.map((p) => <li key={p.id}><span className="font-medium">{p.label.replace(/^\d+\.\s*/, "")}</span> → {meta.jurisdictions.find((j) => j.id === p.jurisdiction)?.name}. Network: {p.network}.</li>)}
        </ol>
        <div className="flex flex-wrap items-end gap-3">
          <Select label="Pass" value={passId} onChange={setPassId} options={meta.passes.map((p) => [p.id, p.label] as [string, string])} />
          <label className="flex items-center gap-1.5 text-xs text-zinc-600">Pages per site <input type="number" min={1} max={50} className="w-16 rounded border border-zinc-300 px-2 py-1 text-sm" value={maxPages} onChange={(e) => setMaxPages(e.target.value)} /></label>
          <label className="flex items-center gap-1 text-xs text-zinc-600"><input type="checkbox" checked={fresh} onChange={(e) => setFresh(e.target.checked)} /> Rediscover pages</label>
          <ReachabilityBox inline checked={reach} onChange={setReach} />
          <button onClick={checkLoc} className="inline-flex items-center gap-1 rounded border border-zinc-300 bg-white px-3 py-1.5 text-sm"><Globe size={14} /> {checking ? "Checking…" : "Check location"}</button>
          <button onClick={start} disabled={!!activeId} className="inline-flex items-center gap-1 rounded bg-zinc-900 px-3 py-1.5 text-sm text-white disabled:opacity-40"><Play size={14} /> Start pass</button>
        </div>
        {egress && (
          <div className="mt-3 text-sm">
            <div className="text-zinc-700">This machine appears to be in: <b>{egress.egress.country ?? "?"}{egress.egress.region ? `-${egress.egress.region}` : ""}</b> {egress.egress.city ? `(${egress.egress.city})` : ""}</div>
            <ul className="mt-1 text-xs">
              {egress.passes.map((p: any) => <li key={p.passId} className={p.ok ? "text-[#006c10]" : "text-zinc-500"}>{p.ok ? "✓" : "✗"} {meta.passes.find((x) => x.id === p.passId)?.label}: {p.reason}</li>)}
            </ul>
          </div>
        )}
        {msg && <p className="mt-2 text-sm text-[#a12324]">{msg}</p>}
      </Card>}
      {meta.cloud && msg && <p className="text-sm text-[#a12324]">{msg}</p>}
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

// ------------------------------------------------------------------ import

// ------------------------------------------------------------------ unreachable sites

type ReachGroup = "list" | "dead" | "offline" | "blocked" | "other";
interface ReachLocation { redirects?: Hop[]; jurisdiction: string; reachable: boolean; tags: string[]; reason?: string; status?: number; finalUrl?: string; finishedAt: string; runId: string }
interface ReachRow { health?: Health & { failedTotal?: number; recorded?: number }; key: string; source: "scan" | "list" | "inventory"; siteId?: string; url: string; host: string; name: string; organization: string; owners: string[]; tags: string[]; groups: ReachGroup[]; reason: string; locations: ReachLocation[]; lastChecked?: string; row?: number }
interface ReachReport { rows: ReachRow[]; notScanned: number; listSize: number; tags: Record<string, { label: string; group: ReachGroup; help: string }>; groups: Record<ReachGroup, { label: string; help: string }> }
const GROUP_CLS: Record<ReachGroup, string> = {
  list: "bg-violet-50 text-violet-800 ring-violet-200",
  dead: "bg-[#dc3c3d]/10 text-[#a12324] ring-[#dc3c3d]/30",
  offline: "bg-[#fbb315]/15 text-[#7a5200] ring-[#fbb315]/50",
  blocked: "bg-sky-50 text-sky-800 ring-sky-200",
  other: "bg-zinc-100 text-zinc-700 ring-zinc-300",
};
const GROUP_ORDER: ReachGroup[] = ["dead", "offline", "blocked", "list", "other"];
const SOURCE_LABEL: Record<ReachRow["source"], string> = { scan: "Scan", list: "Site list", inventory: "Inventory check" };

function TagChip({ tag, info, on, count, onClick }: { tag: string; info: ReachReport["tags"][string]; on?: boolean; count?: number; onClick?: () => void }) {
  const cls = `inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs ring-1 whitespace-nowrap ${GROUP_CLS[info.group]} ${on ? "ring-2 ring-zinc-900 font-medium" : ""}`;
  return onClick
    ? <button type="button" onClick={(e) => { e.stopPropagation(); onClick(); }} aria-pressed={on} title={info.help} className={cls}>{info.label}{count !== undefined && <span className="tabular-nums opacity-70">{count}</span>}</button>
    : <span title={info.help} className={cls}>{info.label}</span>;
}

type Verdict = "live" | "redirected" | "blocked" | "down" | "error";
interface CheckRow { siteId: string; url: string; host: string; name?: string; inList: boolean; at: string; ms: number; verdict: Verdict; tags: string[]; detail: string; status?: number; finalUrl?: string; confirmed: boolean; state?: Health["state"]; online?: boolean; failures?: number; change?: string }
interface CheckJob { id: string; label: string; state: "running" | "done" | "failed" | "cancelled"; startedAt: string; finishedAt?: string; total: number; rows: CheckRow[]; error?: string; runIds?: string[]; confirming?: number; unknown?: string[] }
interface CheckCounts { all: number; online: number; offline: number; dead: number }
const VERDICT: Record<Verdict, { label: string; cls: string; help: string }> = {
  live: { label: "Live", cls: "text-[#006c10]", help: "The start page loads a real page." },
  redirected: { label: "Redirected", cls: "text-[#006c10]", help: "The start page sends visitors to another site, which loads." },
  blocked: { label: "Blocked", cls: "text-[#7a5200]", help: "The site answered, but bot protection or a sign-in page kept the checker out. It is reachable." },
  down: { label: "Down", cls: "text-[#a12324]", help: "No working page: the name doesn't resolve, the connection fails or times out, or the page is gone, parked or an error." },
  error: { label: "Checker error", cls: "text-[#7a5200]", help: "The checker itself failed. This says nothing about the site; check it again." },
};
const VERDICT_ORDER: Verdict[] = ["live", "redirected", "blocked", "down", "error"];
const healthNow = (r: CheckRow) => !r.inList ? "Not in the list" : r.state === "dead" ? "Dead" : r.online === false ? `Offline (${r.failures} failures)` : r.state === "failing" ? `Online, ${r.failures} failure${r.failures === 1 ? "" : "s"}` : r.state ? "Online" : "";

/** The reachability check: on its own, for the offline list, the dead list, everything, or a pasted list. */
function ReachabilityChecks({ meta, onFinished }: { meta: Meta; onFinished: () => void }) {
  const [job, setJob] = useState<CheckJob | null>(null);
  const [counts, setCounts] = useState<CheckCounts | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [pasted, setPasted] = useState("");
  const [show, setShow] = useState<"" | Verdict | "changed">("");
  // Collapsed or open, remembered across visits.
  const [open, setOpen] = useState(() => localStorage.getItem("reachChecksOpen") !== "0");
  const toggle = () => setOpen((o) => { localStorage.setItem("reachChecksOpen", o ? "0" : "1"); return !o; });
  const running = job?.state === "running";
  const load = () => api<{ job: CheckJob | null; counts?: CheckCounts }>("/api/reachability/check").then((r) => { setJob(r.job); if (r.counts) setCounts(r.counts); return r; });
  useEffect(() => { load().catch(() => undefined); }, []);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => { load().then((r) => { if (r.job?.state !== "running") onFinished(); }).catch(() => undefined); }, 1500);
    return () => clearInterval(t);
  }, [running]);
  const start = async (body: object) => {
    setErr(null); setShow("");
    try { setJob((await api<{ job: CheckJob }>("/api/reachability/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).job); }
    catch (e: any) { setErr(e.message); }
  };
  const pastedList = pasted.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  const rules = meta.settings.dead ?? { failures: 3 };
  const can = !!(meta.localMode || meta.cloud) && !running;
  const byVerdict = job ? job.rows.reduce<Partial<Record<Verdict, number>>>((m, r) => ((m[r.verdict] = (m[r.verdict] ?? 0) + 1), m), {}) : {};
  const changed = job ? job.rows.filter((r) => r.change).length : 0;
  const rows = job ? job.rows.filter((r) => !show || (show === "changed" ? !!r.change : r.verdict === show)) : [];
  const btn = "inline-flex items-center gap-1 rounded border border-zinc-300 bg-white px-3 py-1.5 text-sm hover:bg-zinc-50 disabled:opacity-40";
  const chip = (k: "" | Verdict | "changed", label: string, n: number, cls = "") => (
    <button key={k || "all"} type="button" onClick={() => setShow(k)} aria-pressed={show === k}
      className={`rounded px-1.5 py-0.5 ${show === k ? "bg-zinc-200" : "hover:bg-zinc-100"} ${cls}`}>{label}: {n}</button>
  );
  const summary = job && (
    <span className="flex flex-wrap items-center gap-x-3 text-xs">
      <span className="text-zinc-600">{running ? `Checking ${job.label}: ${job.rows.length} of ${job.total}…` : `Last check (${job.label}): ${job.state}, ${fmtDate(job.finishedAt ?? job.startedAt)}`}</span>
      {VERDICT_ORDER.filter((v) => byVerdict[v]).map((v) => <span key={v} className={VERDICT[v].cls}>{VERDICT[v].label}: {byVerdict[v]}</span>)}
    </span>
  );
  return (
    <section className="rounded-lg border border-zinc-200 bg-white">
      <header className={open ? "border-b border-zinc-100" : ""}>
        <button type="button" onClick={toggle} aria-expanded={open} aria-controls="reach-checks-body"
          className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-left hover:bg-zinc-50">
          {open ? <ChevronDown size={14} aria-hidden className="text-zinc-500" /> : <ChevronRight size={14} aria-hidden className="text-zinc-500" />}
          <h2 className="text-sm font-semibold text-zinc-800">Reachability check</h2>
          {!open && (summary ?? <span className="text-xs text-zinc-500">Is a site live, redirected, blocked or down? Check offline sites ({counts?.offline ?? "…"}), dead sites, everything, or a list</span>)}
          <span className="ml-auto text-xs text-sky-700">{open ? "Collapse" : "Expand"}</span>
        </button>
        {!open && running && <div className="h-1 bg-zinc-100"><div className="h-full bg-sky-600" style={{ width: `${(100 * job!.rows.length) / Math.max(1, job!.total)}%` }} /></div>}
      </header>
      {open && <div id="reach-checks-body" className="space-y-3 p-4">
        <p className="text-xs text-zinc-600">
          One plain request to each site, then a browser load of the start page{meta.cloud ? " (in the cloud the hub sends the plain request; offline sites it can't settle are confirmed by a scan from the home scanner)" : ""}.
          Results count toward site health: down counts a failure; live, redirected and blocked count as working and bring an offline or dead site back.
          A site is offline after {meta.settings.dead?.offline ?? 3} failures in a row and dead at {rules.failures} failures in a row.
          Scans can run the same check first (the "Check reachability first" box).
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={btn} disabled={!can || counts?.offline === 0} onClick={() => start({ filter: "offline" })}
            title="Every offline site (dead included): has anything come back?"><RefreshCw size={14} /> Check offline sites ({counts?.offline ?? "…"})</button>
          <button type="button" className={btn} disabled={!can || counts?.dead === 0} onClick={() => start({ filter: "dead" })}
            title="Only the sites marked dead."><RefreshCw size={14} /> Check dead sites ({counts?.dead ?? "…"})</button>
          <button type="button" className={btn} disabled={!can || counts?.all === 0} onClick={() => start({ filter: "all" })}
            title="Every company-owned site in the list."><Globe size={14} /> Check all sites ({counts?.all ?? "…"})</button>
          {running && <button type="button" className="text-xs text-sky-700" onClick={() => api("/api/reachability/check/cancel", { method: "POST" })}>Stop</button>}
        </div>
        <div className="flex flex-wrap items-start gap-2">
          <label className="flex-1 text-xs text-zinc-600" style={{ minWidth: "16rem" }}>
            Or check a list: addresses or host names, one per line (sites not in the site list are checked but not recorded)
            <textarea value={pasted} onChange={(e) => setPasted(e.target.value)} rows={3} placeholder={"https://www.example.com/\nexample.com"}
              className="mt-1 block w-full rounded border border-zinc-300 px-2 py-1 font-mono text-xs" />
          </label>
          <button type="button" className={`${btn} mt-5`} disabled={!can || !pastedList.length} onClick={() => start({ list: pastedList })}>
            <Globe size={14} /> Check {pastedList.length || ""} listed</button>
        </div>
        {err && <p className="text-xs text-[#a12324]">{err}</p>}
        {job && (
          <div className="rounded bg-zinc-50 p-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-medium">Check of {job.label}: {running ? `${job.rows.length} of ${job.total}…` : `${job.state}, ${job.rows.length} of ${job.total}`}</span>
              <span className="text-zinc-500">{fmtDate(job.finishedAt ?? job.startedAt)}</span>
              {chip("", "All", job.rows.length)}
              {VERDICT_ORDER.filter((v) => byVerdict[v]).map((v) => chip(v, VERDICT[v].label, byVerdict[v]!, VERDICT[v].cls))}
              {changed > 0 && chip("changed", "Changed", changed)}
            </div>
            {running && <div className="mt-1.5 h-1.5 overflow-hidden rounded bg-zinc-200"><div className="h-full bg-sky-600" style={{ width: `${(100 * job.rows.length) / Math.max(1, job.total)}%` }} /></div>}
            {job.error && <p className="mt-1 text-[#a12324]">{job.error}</p>}
            {!!job.unknown?.length && <p className="mt-1 text-[#7a5200]">Not checked (not in the list and not an address): {job.unknown.join(", ")}</p>}
            {job.runIds && <p className="mt-1 text-zinc-700">{job.confirming} offline site(s) the plain request couldn't settle are being confirmed by a scan from the home scanner ({job.runIds.join(", ")}). Sites that work are brought back when the results arrive; see <a className="text-sky-700" href="#/runs">Scans</a>.</p>}
            {rows.length > 0 && <Paged items={rows} k="checkrows">{(page) => (
              <table className="mt-2 w-full">
                <thead className="text-left text-zinc-500"><tr><th className="pr-3 font-normal">Site</th><th className="pr-3 font-normal">Result</th><th className="pr-3 font-normal">Detail</th><th className="pr-3 font-normal">Status now</th><th className="font-normal">Change</th></tr></thead>
                <tbody>
                  {page.map((r) => (
                    <tr key={r.siteId} className="align-top">
                      <td className="py-0.5 pr-3">{r.inList ? <a className="text-sky-700" href={`#/site/${r.siteId}`}>{r.url}</a> : r.url}</td>
                      <td className={`pr-3 whitespace-nowrap font-medium ${VERDICT[r.verdict].cls}`} title={VERDICT[r.verdict].help}>{VERDICT[r.verdict].label}{r.confirmed ? "" : <span className="font-normal text-zinc-500" title="Decided by the plain request alone, without a browser load."> (unconfirmed)</span>}</td>
                      <td className="pr-3 text-zinc-600">{r.detail}</td>
                      <td className="pr-3 whitespace-nowrap text-zinc-700">{healthNow(r)}</td>
                      <td className="text-zinc-700">{r.change ?? ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}</Paged>}
          </div>
        )}
      </div>}
    </section>
  );
}

const healthText = (h?: Health, rules?: HealthRulesT) =>
  !h || h.state === "active" ? "Active" : h.state === "dead" ? `Dead since ${fmtDate(h.deadSince)}${h.deadBy === "manual" ? " (by hand)" : ""}` : `${isOffline(h, rules) ? "Offline · " : ""}Failing ${h.failures} of ${rules?.failures ?? 3}`;

/** Failed scans and checks: in a row (what marks a site offline and dead), and among the recent ones. */
function FailedScans({ h, rules }: { h?: Health & { failedTotal?: number; recorded?: number }; rules?: HealthRulesT }) {
  const n = h?.failures ?? 0;
  const limit = rules?.failures ?? 3;
  const cls = h?.state === "dead" ? "text-zinc-800" : n >= (rules?.offline ?? 3) ? "text-[#a12324]" : n > 0 ? "text-[#7a5200]" : "text-zinc-500";
  return (
    <span title={`${n} failed scan(s) or check(s) in a row since the last success. Offline at ${rules?.offline ?? 3}, dead at ${limit}.${h?.recorded ? ` ${h.failedTotal ?? 0} of the last ${h.recorded} scans and checks failed.` : ""}`}>
      <span className={`font-semibold tabular-nums ${cls}`}>{n}</span> <span className="text-zinc-500">in a row</span>
      {!!h?.recorded && <div className="mt-0.5 text-[11px] text-zinc-500">{h.failedTotal ?? 0} of last {h.recorded}</div>}
    </span>
  );
}

function UnreachableView({ meta, go }: { meta: Meta; go: (to: string) => void }) {
  const [hs, setHs] = useState<"" | "active" | "failing" | "dead">("");
  const [q, setQ] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [match, setMatch] = useState<"any" | "all">("any");
  const [group, setGroup] = useState<ReachGroup | "">("");
  const [org, setOrg] = useState("");
  const [loc, setLoc] = useState("");
  const [src, setSrc] = useState("");
  const [sort, setSort] = useState<[string, number]>(["group", 1]);
  const qd = useDebounced(q);
  const res = useServerList<PageOf<ReachRow> & Omit<ReachReport, "rows"> & { facets: { all: number; dead: number; organizations: string[]; tagCounts: Record<string, number>; groupCounts: Record<string, number> } }>(
    "unreachable", "/api/unreachable", { q: qd, tags: tags.join(","), match: tags.length > 1 ? match : "", group, org, loc, src, hs, sort: sort[0], dir: sort[1] });
  const pg = res;
  const T = res.data?.tags ?? {};
  const F = res.data?.facets;
  const orgs = F?.organizations ?? [];
  const toggle = (t: string) => setTags((x) => (x.includes(t) ? x.filter((y) => y !== t) : [...x, t]));
  const clear = () => { setQ(""); setTags([]); setGroup(""); setOrg(""); setLoc(""); setSrc(""); setHs(""); };

  if (!res.data) return <p className="text-sm text-zinc-500">{res.error ?? "Loading…"}</p>;
  const { groups } = res.data;
  // How many listed rows carry each tag (whatever the other filters).
  const tagCount = (t: string) => F!.tagCounts[t] ?? 0;
  const usedTags = Object.keys(T).filter((t) => tagCount(t) > 0);
  const filtering = !!(q || tags.length || group || org || loc || src || hs);
  return (
    <div className="space-y-4">
      <ReachabilityChecks meta={meta} onFinished={res.reload} />
      <div className="grid gap-3 sm:grid-cols-5">
        {GROUP_ORDER.map((g) => {
          const n = F!.groupCounts[g] ?? 0;
          return (
            <button key={g} type="button" onClick={() => setGroup(group === g ? "" : g)} aria-pressed={group === g} title={groups[g].help}
              className={`rounded-lg border bg-white p-3 text-left ${group === g ? "border-zinc-900 ring-1 ring-zinc-900" : "border-zinc-200 hover:border-zinc-400"}`}>
              <div className="text-xs text-zinc-500">{groups[g].label}</div>
              <div className="text-2xl font-semibold tabular-nums">{n}</div>
            </button>
          );
        })}
      </div>
      <Card title={`Unreachable sites and list rows (${res.data.total} of ${F!.all})`}
        right={<a href="/api/export/unreachable.csv" className="inline-flex items-center gap-1 text-xs text-sky-700"><Download size={12} /> Export CSV</a>}>
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <input type="search" className="w-72 rounded border border-zinc-300 px-2 py-1 text-sm" placeholder="Search URL, name, organization, owner, reason" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search" />
          <Select label="Organization" value={org} onChange={setOrg} options={[["", "All"], ...orgs.map((o) => [o, o] as [string, string])]} />
          <Select label="Failed in" value={loc} onChange={setLoc} options={[["", "Any location"], ...meta.jurisdictions.map((j) => [j.id, j.id] as [string, string])]} />
          <Select label="Found by" value={src} onChange={setSrc} options={[["", "Anything"], ["scan", "Scan"], ["list", "Site list"], ["inventory", "Inventory check"]]} />
          <Select label="Status" value={hs} onChange={(v) => setHs(v as typeof hs)} options={[["", "Any"], ["dead", "Dead"], ["failing", "Failing"], ["active", "Active"]]} />
          {filtering && <button type="button" onClick={clear} className="text-xs text-sky-700">Clear filters</button>}
        </div>
        <div className="mb-3 flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-xs text-zinc-600">Tags</span>
          {usedTags.length === 0 && <span className="text-xs text-zinc-400">none</span>}
          {usedTags.map((t) => <TagChip key={t} tag={t} info={T[t]} on={tags.includes(t)} count={tagCount(t)} onClick={() => toggle(t)} />)}
          {tags.length > 1 && (
            <span role="group" aria-label="Tag match" className="ml-2 inline-flex overflow-hidden rounded border border-zinc-300 text-xs">
              {(["any", "all"] as const).map((m) => <button key={m} type="button" onClick={() => setMatch(m)} aria-pressed={match === m}
                className={`px-2 py-0.5 ${match === m ? "bg-zinc-900 text-white" : "bg-white text-zinc-600"}`}>{m === "any" ? "Any tag" : "All tags"}</button>)}
            </span>
          )}
        </div>
        {F!.all === 0 ? (
          <p className="text-sm text-zinc-500">Nothing unreachable{res.data.notScanned ? " among the scanned sites" : ""}.</p>
        ) : (
          <div id={pg.anchor} className={`overflow-x-auto ${pg.stale ? "opacity-60" : ""}`}>
            {pg.pager}
            <table className="w-full text-sm">
              <thead className="border-b border-zinc-200 bg-zinc-50">
                <tr>
                  <Th label="Site" k="site" sort={sort} setSort={setSort} />
                  <Th label="Organization" k="org" sort={sort} setSort={setSort} />
                  <Th label="Status" k="health" sort={sort} setSort={setSort} />
                  <Th label="Failed scans" k="failures" sort={sort} setSort={setSort} />
                  <Th label="Tags" k="group" sort={sort} setSort={setSort} />
                  <th className="px-3 py-2 text-left text-xs font-semibold text-zinc-600">By location</th>
                  <th className="px-3 py-2 text-left text-xs font-semibold text-zinc-600">Details</th>
                  <Th label="Last checked" k="last" sort={sort} setSort={setSort} />
                </tr>
              </thead>
              <tbody>
                {pg.rows.map((r) => {
                  // Each distinct redirect chain once, labelled with the locations that saw it.
                  const chains = new Map<string, { hops: Hop[]; where: string[] }>();
                  for (const l of r.locations) if (!l.reachable && l.redirects?.length) {
                    const k = JSON.stringify(l.redirects.map((h) => [h.url, h.status, h.error]));
                    const c = chains.get(k) ?? { hops: l.redirects, where: [] }; c.where.push(l.jurisdiction); chains.set(k, c);
                  }
                  const open = () => r.siteId && go(`site/${r.siteId}`);
                  const rowCls = r.siteId ? "cursor-pointer hover:bg-zinc-50" : "";
                  return (
                    <Fragment key={r.key}>
                      <tr className={`align-top ${chains.size ? "" : "border-b border-zinc-100"} ${rowCls}`} onClick={open}>
                        <td className="min-w-[16rem] px-3 py-2">
                          <div className="font-medium">{r.name}</div>
                          {r.url ? <div className="whitespace-nowrap font-mono text-xs text-zinc-500">{r.url}</div> : <div className="text-xs text-zinc-400">no URL</div>}
                          <div className="text-[11px] text-zinc-400">{SOURCE_LABEL[r.source]}{r.row ? ` · row ${r.row}` : ""}</div>
                        </td>
                        <td className="px-3 py-2 text-zinc-600">{r.organization || "—"}{r.owners.length > 0 && <div className="text-xs text-zinc-500">{r.owners.join(", ")}</div>}</td>
                        <td className="px-3 py-2 text-xs whitespace-nowrap" title={r.health?.deadReason}>{r.source !== "scan" ? <span className="text-zinc-400">—</span>
                          : r.health?.state && r.health.state !== "active" ? <><HealthBadge h={r.health} rules={meta.settings.dead} /><div className="mt-0.5 text-[11px] text-zinc-500">{r.health.state === "dead" ? `since ${fmtDate(r.health.deadSince)}` : `since ${fmtDate(r.health.firstFailureAt)}`}</div></>
                          : r.health?.restoredAt && r.health.restoredAt > (r.lastChecked ?? "") ? <span className="text-[#006c10]" title="A recheck or someone brought it back after this scan. The next pass scans it again.">Back {fmtDate(r.health.restoredAt)}<div className="text-[11px] text-zinc-500">not rescanned yet</div></span>
                          : <span className="text-zinc-600">{healthText(r.health, meta.settings.dead)}</span>}</td>
                        <td className="px-3 py-2 text-xs whitespace-nowrap">{r.source !== "scan" ? <span className="text-zinc-400">—</span> : <FailedScans h={r.health} rules={meta.settings.dead} />}</td>
                        <td className="px-3 py-2"><div className="flex max-w-xs flex-wrap gap-1">{r.tags.map((t) => <TagChip key={t} tag={t} info={T[t]} on={tags.includes(t)} onClick={() => toggle(t)} />)}</div></td>
                        <td className="px-3 py-2 text-xs">
                          {r.locations.length === 0 ? <span className="text-zinc-400">not scanned</span> : r.locations.map((l) => (
                            <div key={l.jurisdiction} className="flex max-w-xs gap-2" title={l.reason}>
                              <span className="w-12 shrink-0 font-medium">{l.jurisdiction}</span>
                              {l.reachable ? <span className="text-[#006c10]">reachable</span> : <span className="text-[#a12324]">{l.tags.map((t) => T[t]?.label ?? t).join(", ")}</span>}
                            </div>
                          ))}
                        </td>
                        <td className="max-w-sm break-words px-3 py-2 text-xs text-zinc-600">{r.reason}</td>
                        <td className="px-3 py-2 text-xs text-zinc-500 whitespace-nowrap">{r.source === "scan" ? fmtDate(r.lastChecked) : <>imported<br />{fmtDate(r.lastChecked)}</>}</td>
                      </tr>
                      {chains.size > 0 && (
                        <tr className={`border-b border-zinc-100 ${rowCls}`} onClick={open}>
                          <td colSpan={8} className="px-3 pb-2.5 pt-0">
                            {[...chains.values()].map((c, i) => (
                              <div key={i} className="rounded bg-zinc-50 px-2 py-1.5 text-xs text-zinc-700">
                                <div className="mb-0.5 text-[11px] text-zinc-500">Redirect chain{r.locations.length > 1 ? ` (${c.where.join(", ")})` : ""}</div>
                                <RedirectChain hops={c.hops} />
                              </div>
                            ))}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
                {res.data.total === 0 && <tr><td colSpan={8} className="px-3 py-4 text-sm text-zinc-500">Nothing matches these filters.</td></tr>}
              </tbody>
            </table>
            {pg.bottomPager}
          </div>
        )}
        <p className="mt-3 text-xs text-zinc-500">
          Built from each site's latest scan in every location, and from rows of the last imports that had no usable URL.
          {res.data.notScanned > 0 && <> {res.data.notScanned} of {res.data.listSize} site(s) in the list haven't been scanned yet, so they can't show here.</>}
          {" "}A site is listed when any location couldn't reach it; <i>Some locations only</i> marks one that worked elsewhere.
        </p>
      </Card>
    </div>
  );
}

function ImportView({ meta }: { meta: Meta }) {
  const [listQ, setListQ] = useState("");
  const [listOnline, setListOnline] = useState("online");
  const sites = useServerList<PageOf<Site & { health?: Health }> & { all: number; facets: { all: number; offline: number } }>("sitelist", "/api/sites", { q: useDebounced(listQ), online: listOnline });
  const [csv, setCsv] = useState("");
  const [fileName, setFileName] = useState("");
  const [mode, setMode] = useState<"merge" | "replace">("merge");
  const [preview, setPreview] = useState<any>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const send = async (dryRun: boolean) => {
    setMsg(null); setBusy(true);
    try {
      const r = await api<any>(`/api/import?mode=${mode}${dryRun ? "&dryRun=1" : ""}`, { method: "POST", headers: { "content-type": "text/csv" }, body: csv });
      setPreview(r);
      if (!dryRun) { setMsg(`Saved. The list now has ${r.plan.sites.length} site(s).`); sites.reload(); }
    } catch (e: any) { setMsg(e.message); setPreview(null); }
    finally { setBusy(false); }
  };
  const pick = async (f?: File) => { if (!f) return; setFileName(f.name); setCsv(await f.text()); setPreview(null); setMsg(null); };
  // Preview again when the mode changes, so the numbers match what Save will do.
  useEffect(() => { if (csv && preview && !preview.saved) send(true); }, [mode]);
  const r = preview?.report;
  const p = preview?.plan;
  const List = ({ label, items }: { label: string; items: string[] }) => items.length === 0 ? null : (
    <details className="text-sm"><summary className="cursor-pointer">{label} ({items.length})</summary>
      <ul className="ml-4 mt-1 max-h-48 overflow-auto text-xs text-zinc-600">{items.map((x) => <li key={x}>{x}</li>)}</ul></details>
  );
  return (
    <div className="space-y-4">
      <Card title="Import sites from a CSV" right={<span className="flex gap-3 text-xs"><a href="/api/import/template.csv" className="inline-flex items-center gap-1 text-sky-700"><Download size={12} /> Template</a><a href="/api/sites.csv" className="inline-flex items-center gap-1 text-sky-700"><Download size={12} /> Current list (CSV)</a></span>}>
        <p className="mb-3 text-sm text-zinc-700">A CSV with a header row. Only <code>url</code> (or <code>Domain</code>) is required. Optional columns: <code>organization</code>, <code>owners</code>, <code>environment</code>, <code>trimble_owned</code>, <code>seed_paths</code>, <code>max_pages</code>, <code>reject_selector</code>, <code>accept_selector</code>, and <code>include</code> (rows marked <code>no</code> are skipped). Domain-inventory exports (registrar or DNS tab) are recognised and converted. Scan results are always kept.</p>
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => { e.preventDefault(); pick(e.dataTransfer.files?.[0]); }}
          className="mb-3 flex flex-wrap items-center gap-3 rounded border border-dashed border-zinc-300 bg-zinc-50 p-3">
          <label className="inline-flex cursor-pointer items-center gap-1 rounded border border-zinc-300 bg-white px-3 py-1.5 text-sm"><Upload size={14} /> Choose CSV file
            <input type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
          </label>
          <span className="text-sm text-zinc-600">{fileName ? `${fileName} · ${csv.split(/\r?\n/).filter(Boolean).length - 1} row(s)` : "or drop a file here, or paste below"}</span>
        </div>
        <fieldset className="mb-3 flex flex-wrap gap-x-6 gap-y-1 text-sm">
          <legend className="sr-only">Import mode</legend>
          <label className="flex items-center gap-1.5"><input type="radio" name="mode" checked={mode === "merge"} onChange={() => setMode("merge")} /> Add to the list and update listed sites <span className="text-xs text-zinc-500">(blank cells keep current values)</span></label>
          <label className="flex items-center gap-1.5"><input type="radio" name="mode" checked={mode === "replace"} onChange={() => setMode("replace")} /> Replace the whole list <span className="text-xs text-zinc-500">(sites not in the file are removed)</span></label>
        </fieldset>
        <div className="mb-2 flex items-center gap-2">
          <button onClick={() => send(true)} disabled={!csv || busy} className="rounded border border-zinc-300 bg-white px-3 py-1.5 text-sm disabled:opacity-40">Preview changes</button>
          <button onClick={() => send(false)} disabled={!csv || busy || !preview || preview.saved} title={!preview ? "Preview first" : undefined}
            className="rounded bg-zinc-900 px-3 py-1.5 text-sm text-white disabled:opacity-40">{mode === "replace" ? "Replace list" : "Add and update"}</button>
          {msg && <span className="text-sm text-zinc-700">{msg}</span>}
        </div>
        <textarea className="h-32 w-full rounded border border-zinc-300 p-2 font-mono text-xs" placeholder={"url,organization,owners\nhttps://www.example.com/,Marketing,Jane Doe"} value={csv}
          onChange={(e) => { setCsv(e.target.value); setPreview(null); }} />
      </Card>
      {r && p && (
        <Card title={preview.saved ? "Imported" : "Preview: nothing saved yet"}>
          {preview.converted && <p className="mb-2 rounded bg-sky-50 p-2 text-sm text-sky-900">Converted a domain-inventory {preview.converted.kind === "dns" ? "DNS" : "registrar"} export: {preview.converted.included} of {preview.converted.candidates} host(s) kept; {preview.converted.skippedRecords} record(s) that aren't websites skipped. Hosts weren't checked for being live: for that, run <code>npm run inventory -- &lt;file&gt; --probe</code>.</p>}
          <div className="mb-2 flex flex-wrap gap-4 text-sm">
            <span><b className="tabular-nums">{p.added.length}</b> new</span>
            <span><b className="tabular-nums">{p.updated.length}</b> updated</span>
            <span><b className="tabular-nums">{p.unchanged}</b> unchanged</span>
            {p.mode === "replace" && <span className={p.removed.length ? "text-[#a12324]" : ""}><b className="tabular-nums">{p.removed.length}</b> removed</span>}
            <span className="text-zinc-500">→ {p.sites.length} site(s) in the list</span>
            {preview.saved && p.added.length > 0 && meta.cloud && <span className="ml-auto"><CloudScanButton label={`Scan the new site${p.added.length === 1 ? "" : "s"}`} user={meta.user} /></span>}
            {preview.saved && p.added.length > 0 && meta.localMode && (
              <span className="ml-auto"><ScanNowButton initialScope="new" label={`Scan the ${p.added.length} new site${p.added.length === 1 ? "" : "s"}`} totalSites={p.sites.length}
                defaultMaxPages={meta.settings.maxPages} defaultReachabilityCheck={meta.settings.reachabilityCheck ?? true} /></span>
            )}
          </div>
          <div className="space-y-1">
            <List label="New" items={p.added} />
            <List label="Updated" items={p.updated.map((u: any) => `${u.url}: ${u.fields.join(", ")}`)} />
            <List label="Removed from the list" items={p.removed} />
          </div>
          <ul className="mt-3 space-y-1 border-t border-zinc-100 pt-2 text-xs text-zinc-600">
            <li>{r.totalRows} row(s) read{r.excluded ? ` · ${r.excluded} marked include = no` : ""}{r.skippedEmpty ? ` · ${r.skippedEmpty} empty` : ""}{r.duplicates.length ? ` · ${r.duplicates.length} duplicate(s) merged` : ""}</li>
            <li>Columns: {Object.entries(r.mapping).map(([k, v]) => `${k} → ${v}`).join(", ")}</li>
            {r.removed.length > 0 && <li>On the removed list (skipped): {r.removed.map((d: any) => d.url).join(", ")}</li>}
            {r.held.length > 0 && <li>Held, not scanned (not Trimble-owned): {r.held.map((d: any) => d.url).join(", ")}</li>}
            {r.wwwPairs.filter((x: any) => x.conflict).map((x: any) => <li key={x.www} className="text-[#7a5200]">⚠ {x.apex} ↔ {x.www}: {x.conflict}</li>)}
            {r.invalid.length > 0 && <li className="text-[#a12324]">Invalid: {r.invalid.map((x: any) => `row ${x.row} “${x.value}”`).join(", ")}</li>}
          </ul>
        </Card>
      )}
      <Card title={`Current list (${sites.data && sites.data.total !== sites.data.all ? `${sites.data.total} of ` : ""}${sites.data?.all ?? 0})`}
        right={<span className="flex items-center gap-3">
          <OnlineSelect value={listOnline} onChange={setListOnline} all={sites.data?.facets.all} offline={sites.data?.facets.offline} />
          <input value={listQ} onChange={(e) => setListQ(e.target.value)} placeholder="Search URL, organization, owner…" aria-label="Search the list"
            className="w-64 rounded border border-zinc-300 px-2 py-1 text-xs" /></span>}>
        <div id={sites.anchor} className={sites.stale ? "opacity-60" : ""}>{sites.pager}
        <table className="w-full text-sm">
          <thead className="bg-zinc-50 text-left text-xs text-zinc-600"><tr><th className="px-2 py-1.5">URL</th><th className="px-2">Organization</th><th className="px-2">Owners</th><th className="px-2">Env</th><th className="px-2">Notes</th></tr></thead>
          <tbody>
            {sites.rows.map((s) => (
              <tr key={s.id} className="border-b border-zinc-100">
                <td className="px-2 py-1"><span className="flex flex-wrap items-center gap-1.5"><a href={`#/site/${s.id}`} className="text-sky-700">{s.url}</a> <HealthBadge h={s.health} rules={meta.settings.dead} /></span></td><td className="px-2">{s.businessUnit}</td>
                <td className="px-2 text-xs">{s.ownerNames.join(", ")}</td><td className="px-2 text-xs">{s.environment}</td>
                <td className="px-2 text-xs text-zinc-500">{[s.pairedWith && `paired with ${s.pairedWith}`, s.excludePaths.length && `excludes ${s.excludePaths.join(", ")}`, s.archivedOrg && "archived org", !s.trimbleOwned && "not Trimble-owned (held)"].filter(Boolean).join(" · ")}</td>
              </tr>
            ))}
            {sites.data && sites.data.total === 0 && <tr><td colSpan={5} className="px-2 py-3 text-zinc-500">{listQ || (listOnline !== "all" && sites.data.all) ? "No sites match." : "The list is empty."}</td></tr>}
          </tbody>
        </table>
        {sites.bottomPager}</div>
      </Card>
    </div>
  );
}

/** A run's log: newest at the bottom, warnings and errors highlighted, with a filter and the diagnostics download. */
function RunLog({ run }: { run: Run }) {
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
