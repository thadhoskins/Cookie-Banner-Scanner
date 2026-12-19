// Talking to the server: fetch with the app's error handling, and a hook that loads a URL.
import { useCallback, useEffect, useState } from "react";

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  const body = await r.json().catch(() => ({}));
  // Cloud mode: the session ended; sign in again and come back here.
  if (r.status === 401 && body.login) { window.location.href = `${body.login}?next=${encodeURIComponent(location.pathname + location.hash)}`; throw new Error("Sign in to continue"); }
  // The page is reloaded from disk after a git pull, but the server keeps running the old code until restarted.
  if (r.status === 404 && body.error === "Unknown API route") throw new Error("The server is running older code than this page. Restart it: press Ctrl+C in the server window, then run npm run dev again (or npm run build, then npm start).");
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body as T;
}

/** POST a JSON body. */
export const post = <T,>(url: string, body: unknown = {}) =>
  api<T>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export function useLoad<T>(url: string | null, deps: unknown[] = []) {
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
export function useDebounced<T>(value: T, ms = 250) {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}

/** Calls `fn` every `ms` while `on` is true (and once at the start). */
export function usePoll(fn: () => void, ms: number, on = true) {
  useEffect(() => {
    if (!on) return;
    fn();
    const t = setInterval(fn, ms);
    return () => clearInterval(t);
  }, [on, ms]);
}

export const fmtDate = (s?: string) => (s ? new Date(s).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—");
