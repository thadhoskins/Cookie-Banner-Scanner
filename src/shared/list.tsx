import { useEffect, useState, type ReactNode } from "react";
import { type PageOf, type ListParams } from "./types";
import { useLoad } from "./api";
// ------------------------------------------------------------------ paging

export const PAGE_SIZES = [25, 50, 100, 250, 0]; // 0 = all

/**
 * Paging for a list. The page size is remembered per list (localStorage "pageSize:<key>").
 * The page goes back to 1 when `resetKey` changes (filters, search, sort).
 */
export function usePaged<T>(items: T[], key: string, resetKey = "", defaultSize = 50) {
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

export function Pager({ total, page, pages, size, setPage, setSize }: { total: number; page: number; pages: number; size: number; setPage: (n: number) => void; setSize: (n: number) => void }) {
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


/**
 * A list the server pages: only the rows on the current page are loaded. Filters and sort go
 * to the server in `params`; changing them goes back to page 1. `focus` asks once for the page
 * holding one row (a link to one cookie). The page size is remembered per list, like usePaged.
 */
export function useServerList<R extends PageOf<any>>(key: string, base: string, params: ListParams, opts: { defaultSize?: number; focus?: string; keyOf?: (row: R["rows"][number]) => string } = {}) {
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
export function Paged<T>({ items, k, reset = "", size = 25, children }: { items: T[]; k: string; reset?: string; size?: number; children: (page: T[]) => ReactNode }) {
  const pg = usePaged(items, k, reset, size);
  return <div id={pg.anchor}>{pg.pager}{children(pg.pageItems)}{pg.pageItems.length >= 20 && pg.pager}</div>;
}

/** A long inline list of links: the first `limit`, then "and N more". */
export function ShowMore<T>({ items, limit = 20, render }: { items: T[]; limit?: number; render: (x: T, i: number) => ReactNode }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, limit);
  return <>{shown.map(render)}{items.length > limit && (
    <button type="button" className="text-sky-700 underline-offset-2 hover:underline" onClick={(e) => { e.stopPropagation(); setAll(!all); }}>
      {all ? "show fewer" : `and ${items.length - limit} more`}
    </button>
  )}</>;
}

