// Parts every list page shares: the filter bar above a table, the frame that pages it, and the
// bar that appears when rows are selected.
import { useState, type ReactNode } from "react";
import { X } from "lucide-react";

/** Search box, filters and "Clear filters", in one row above a table. */
export function FilterBar({ q, setQ, placeholder, filtering, onClear, children, searchWidth = "w-64" }: {
  q?: string; setQ?: (v: string) => void; placeholder?: string; filtering?: boolean; onClear?: () => void; children?: ReactNode; searchWidth?: string;
}) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-3" role="search">
      {setQ && <input type="search" className={`${searchWidth} rounded border border-zinc-300 px-2 py-1 text-sm`} placeholder={placeholder ?? "Search"} aria-label={placeholder ?? "Search"}
        value={q ?? ""} onChange={(e) => setQ(e.target.value)} />}
      {children}
      {filtering && onClear && <button type="button" onClick={onClear} className="text-xs text-sky-700">Clear filters</button>}
    </div>
  );
}

/** A server-paged table: pager above and below, dimmed while the next page loads. */
export function TableFrame({ list, children, className = "" }: { list: { anchor: string; stale?: boolean; pager: ReactNode; bottomPager: ReactNode }; children: ReactNode; className?: string }) {
  return (
    <div id={list.anchor} className={`overflow-x-auto ${list.stale ? "opacity-60" : ""} ${className}`}>
      {list.pager}
      {children}
      {list.bottomPager}
    </div>
  );
}

/** Rows picked with checkboxes. Selection survives paging and filtering until cleared. */
export function useSelection() {
  const [ids, setIds] = useState<string[]>([]);
  const has = (id: string) => ids.includes(id);
  const toggle = (id: string) => setIds((x) => (x.includes(id) ? x.filter((y) => y !== id) : [...x, id]));
  /** Adds (on) or removes (off) several rows, such as the rows of one page. */
  const setMany = (more: string[], on: boolean) => setIds((x) => (on ? [...new Set([...x, ...more])] : x.filter((y) => !more.includes(y))));
  return { ids, has, toggle, setMany, set: setIds, clear: () => setIds([]), count: ids.length };
}
export type Selection = ReturnType<typeof useSelection>;

/** The checkbox in a table's header: selects or clears the rows on this page. */
export function PageCheckbox({ sel, rowIds }: { sel: Selection; rowIds: string[] }) {
  const on = rowIds.length > 0 && rowIds.every(sel.has);
  const some = !on && rowIds.some(sel.has);
  return (
    <th className="w-8 px-2 py-2" onClick={(e) => e.stopPropagation()}>
      <input type="checkbox" aria-label="Select the rows on this page" checked={on} ref={(el) => { if (el) el.indeterminate = some; }}
        onChange={(e) => sel.setMany(rowIds, e.target.checked)} />
    </th>
  );
}

/** The checkbox at the start of a row. Clicking it doesn't open the row. */
export function RowCheckbox({ sel, id, label }: { sel: Selection; id: string; label: string }) {
  return (
    <td className="w-8 px-2 py-2" onClick={(e) => e.stopPropagation()}>
      <input type="checkbox" aria-label={`Select ${label}`} checked={sel.has(id)} onChange={() => sel.toggle(id)} />
    </td>
  );
}

/** Shown while rows are selected: how many, what to do with them, and Clear. */
export function SelectionBar({ sel, children, extra }: { sel: Selection; children: ReactNode; extra?: ReactNode }) {
  if (!sel.count) return extra ? <div className="mb-2 flex flex-wrap items-center gap-3 text-xs text-zinc-600">{extra}</div> : null;
  return (
    <div role="region" aria-label="Selected rows" className="mb-2 flex flex-wrap items-center gap-3 rounded border border-sky-200 bg-sky-50 px-3 py-1.5 text-sm">
      <span className="font-medium">{sel.count} selected</span>
      {children}
      {extra}
      <button type="button" onClick={sel.clear} className="ml-auto inline-flex items-center gap-1 text-xs text-sky-700"><X size={12} /> Clear selection</button>
    </div>
  );
}
