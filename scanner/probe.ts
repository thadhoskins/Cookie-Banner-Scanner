// Plain HTTP liveness probe: one GET to a start page, following redirects by hand so each hop
// is seen. Used by the domain inventory (`npm run inventory -- --probe`) and by the quick
// reachability check that runs before a pass.
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { SETTINGS } from "./config";

export interface ProbeResult {
  state: "live" | "redirect" | "not-live" | "not-html" | "error";
  status?: number;
  finalUrl?: string;
  detail: string;
  /**
   * Why no HTTP answer came back at all, for the attempt that decided the result:
   * dns = the name doesn't resolve; refused = connection refused (over HTTPS and HTTP).
   * Unset when the server answered.
   */
  failure?: "dns" | "refused" | "reset" | "timeout" | "tls" | "other";
}

export type FetchLike = (url: string, init: { method: string; redirect: "manual"; headers: Record<string, string>; signal: AbortSignal }) =>
  Promise<{ status: number; headers: { get(n: string): string | null } }>;

const PROBE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

function failureOf(e: unknown): { text: string; kind: NonNullable<ProbeResult["failure"]> } {
  const err = e as { name?: string; message?: string; code?: string; cause?: { code?: string; message?: string } };
  if (err?.name === "AbortError" || err?.name === "TimeoutError") return { text: "timed out", kind: "timeout" };
  const code = err?.cause?.code ?? err?.code;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_NONAME") return { text: "name does not resolve", kind: "dns" };
  if (code === "ECONNREFUSED") return { text: "connection refused", kind: "refused" };
  if (code === "ECONNRESET") return { text: "connection reset", kind: "reset" };
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") return { text: "timed out", kind: "timeout" };
  if (code && /CERT|SSL|TLS/i.test(code)) return { text: `certificate problem (${code})`, kind: "tls" };
  return { text: code || err?.cause?.message || err?.message || String(e), kind: "other" };
}

// ---------------------------------------------------------------- host-resolver rules

/**
 * The browser's `--host-resolver-rules=MAP <pattern> <target>` (from CHROMIUM_EXTRA_ARGS),
 * applied to the plain HTTP probe too, so both see the same hosts. Tests use it to point
 * `*.test` at the fixture server. Without rules the probe uses the normal fetch.
 */
export function resolverRules(args: string[] = SETTINGS.extraArgs): { pattern: RegExp; target: string }[] {
  const arg = args.find((a) => a.startsWith("--host-resolver-rules="));
  if (!arg) return [];
  return arg.slice("--host-resolver-rules=".length).replace(/^"|"$/g, "").split(",").map((r) => r.trim().split(/\s+/))
    .filter((p) => p[0]?.toUpperCase() === "MAP" && p.length >= 3)
    .map(([, pat, target]) => ({ pattern: new RegExp(`^${pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i"), target: target.replace(/:\d+$/, "") }));
}

/** fetch() stand-in on node:http(s) that honours resolver rules. Redirects are never followed. */
export function ruleFetch(rules: ReturnType<typeof resolverRules>): FetchLike {
  const lookup: LookupFunction = (hostname, options, cb) => {
    const rule = rules.find((r) => r.pattern.test(hostname));
    if (!rule) {
      const e = Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
      return (cb as any)(e);
    }
    if ((options as { all?: boolean }).all) return (cb as any)(null, [{ address: rule.target, family: 4 }]);
    return (cb as any)(null, rule.target, 4);
  };
  return (url, init) => new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request(u, { method: init.method, headers: init.headers, signal: init.signal, lookup }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, headers: { get: (n) => { const v = res.headers[n.toLowerCase()]; return v === undefined ? null : Array.isArray(v) ? v.join(", ") : String(v); } } });
    });
    req.on("error", reject);
    req.end();
  });
}

let defaultFetch: FetchLike | null = null;
function fetchFor(opts: { fetch?: FetchLike }): FetchLike {
  if (opts.fetch) return opts.fetch;
  if (!defaultFetch) {
    const rules = resolverRules();
    defaultFetch = rules.length ? ruleFetch(rules) : (globalThis.fetch as unknown as FetchLike);
  }
  return defaultFetch;
}

// ---------------------------------------------------------------- probe

export interface ProbeOptions { fetch?: FetchLike; timeoutMs?: number; scheme?: string }

/**
 * Probe a start URL. If HTTPS gets no answer (other than "name does not resolve"), HTTP is
 * tried too. `failure` is set only when neither answered.
 */
export async function probeUrl(startUrl: string, opts: ProbeOptions = {}): Promise<ProbeResult> {
  const doFetch = fetchFor(opts);
  const timeoutMs = opts.timeoutMs ?? SETTINGS.quickCheckTimeoutMs;
  const headers: Record<string, string> = { "User-Agent": PROBE_UA, Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.9" };
  if (SETTINGS.markerHeader) headers[SETTINGS.markerHeaderName] = "1";
  const host = new URL(startUrl).host.toLowerCase();
  const attempt = async (start: string): Promise<ProbeResult> => {
    let url = start;
    const after = () => (url !== start ? ` after redirect to ${url}` : "");
    for (let hop = 0; hop <= 6; hop++) {
      const res = await doFetch(url, { method: "GET", redirect: "manual", headers, signal: AbortSignal.timeout(timeoutMs) });
      const loc = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && loc) { url = new URL(loc, url).toString(); continue; }
      const finalHost = new URL(url).host.toLowerCase();
      const type = res.headers.get("content-type") || "";
      if (finalHost !== host) {
        const broken = res.status === 404 || res.status === 410 || res.status >= 500;
        return { state: "redirect", status: res.status, finalUrl: url, detail: broken ? `redirects to ${url}, which returns ${res.status}` : `redirects to ${finalHost}` };
      }
      if (res.status >= 500) return { state: "error", status: res.status, finalUrl: url, detail: `server error ${res.status}${after()}` };
      if (res.status === 404 || res.status === 410) return { state: "not-live", status: res.status, finalUrl: url, detail: `home page returns ${res.status}${after()}` };
      if (type && !/html/i.test(type)) return { state: "not-html", status: res.status, finalUrl: url, detail: `not a web page (${type.split(";")[0]})` };
      return { state: "live", status: res.status, finalUrl: url, detail: res.status >= 400 ? `answers ${res.status} (may need sign-in)` : `answers ${res.status}` };
    }
    return { state: "error", finalUrl: url, detail: "too many redirects" };
  };
  const scheme = opts.scheme ?? new URL(startUrl).protocol.replace(":", "");
  const first = new URL(startUrl);
  first.protocol = `${scheme}:`;
  try {
    return await attempt(first.toString());
  } catch (e) {
    const f1 = failureOf(e);
    if (f1.kind === "dns" || scheme !== "https" || opts.scheme) return { state: "not-live", detail: f1.text, failure: f1.kind };
    const plain = new URL(first);
    plain.protocol = "http:";
    try {
      const r = await attempt(plain.toString());
      return { ...r, detail: `${r.detail}; HTTPS failed: ${f1.text}` };
    } catch (e2) {
      const f2 = failureOf(e2);
      // "refused" only when both refused; otherwise report the HTTPS problem.
      const kind = f1.kind === "refused" && f2.kind === "refused" ? "refused" : f1.kind === "refused" ? f2.kind : f1.kind;
      return { state: "not-live", detail: `HTTPS: ${f1.text}; HTTP: ${f2.text}`, failure: kind };
    }
  }
}

/** The inventory's probe: the home page of a host, HTTPS first. */
export function probeHost(host: string, opts: ProbeOptions = {}): Promise<ProbeResult> {
  return probeUrl(`${opts.scheme ?? "https"}://${host}/`, opts);
}
