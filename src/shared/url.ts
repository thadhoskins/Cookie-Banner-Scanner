// Hash routes with their filters: "#/sites?q=geo&org=Survey". The part before "?" picks the
// page; the query holds the page's filters and sort, so a filtered view can be bookmarked,
// shared and survives a reload. Filters change the URL in place (no new history entry).
import { useCallback, useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((f) => f());
if (typeof window !== "undefined") window.addEventListener("hashchange", notify);
const subscribe = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
const snapshot = () => window.location.hash;

export function parseHash(hash = window.location.hash) {
  const h = hash.replace(/^#\/?/, "");
  const i = h.indexOf("?");
  const path = i < 0 ? h : h.slice(0, i);
  return { route: (path || "overview").split("/").map(decodeURIComponent), query: new URLSearchParams(i < 0 ? "" : h.slice(i + 1)) };
}

/** Builds "#/path?query" (empty values left out). */
export function toHash(path: string, query: Record<string, string | undefined | null> = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v) qs.set(k, v);
  const s = qs.toString();
  return `#/${path}${s ? `?${s}` : ""}`;
}

/** Opens another page; `to` may carry a query ("sites?q=x"). */
export const navigate = (to: string) => { window.location.hash = "/" + to.replace(/^#?\/?/, ""); };

/** Changes the current page's query in place. A null or empty value removes the parameter. */
export function setQuery(patch: Record<string, string | null | undefined>) {
  const h = window.location.hash.replace(/^#\/?/, "");
  const i = h.indexOf("?");
  const path = i < 0 ? h : h.slice(0, i);
  const qs = new URLSearchParams(i < 0 ? "" : h.slice(i + 1));
  for (const [k, v] of Object.entries(patch)) if (v === null || v === undefined || v === "") qs.delete(k); else qs.set(k, v);
  const s = qs.toString();
  history.replaceState(history.state, "", `${location.pathname}${location.search}#/${path}${s ? `?${s}` : ""}`);
  notify();
}

export function useHashRoute(): [string[], (to: string) => void] {
  const hash = useSyncExternalStore(subscribe, snapshot);
  return [parseHash(hash).route, navigate];
}

/** One filter kept in the URL. The default value is left out of the URL. */
export function useUrlState<T extends string = string>(name: string, def: NoInfer<T> = "" as T): [T, (v: T) => void] {
  const hash = useSyncExternalStore(subscribe, snapshot);
  // "~" stands for an empty choice ("All") when the default is not empty.
  const raw = parseHash(hash).query.get(name);
  const v = (raw === null ? def : raw === "~" ? "" : raw) as T;
  const set = useCallback((x: T) => setQuery({ [name]: x === def ? null : x === "" ? "~" : x }), [name, def]);
  return [v, set];
}

/** A list filter (tags): comma-separated in the URL. */
export function useUrlList(name: string): [string[], (v: string[] | ((old: string[]) => string[])) => void] {
  const [raw, setRaw] = useUrlState(name, "");
  const split = (x: string | null) => (x ? x.split(",").filter(Boolean) : []);
  return [split(raw), (v) => setRaw((typeof v === "function" ? v(split(parseHash().query.get(name))) : v).join(","))];
}

/** A column sort kept in the URL as "sort=key" (ascending) or "sort=-key" (descending). */
export function useUrlSort(def: [string, number]): [[string, number], (s: [string, number]) => void] {
  const enc = (s: [string, number]) => (s[1] < 0 ? "-" : "") + s[0];
  const [raw, setRaw] = useUrlState("sort", enc(def));
  const sort: [string, number] = raw.startsWith("-") ? [raw.slice(1), -1] : [raw, 1];
  return [sort, (s) => setRaw(enc(s))];
}

/** Clears all of the current page's filters. */
export const clearQuery = () => {
  const { query } = parseHash();
  setQuery(Object.fromEntries([...query.keys()].map((k) => [k, null])));
};
