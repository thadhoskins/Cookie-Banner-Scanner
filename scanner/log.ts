// Structured logs, for troubleshooting.
//
// Every log call is one event: a level, a stable event name ("location.check", "site.failed",
// …), a readable message, and the ids that let you find related events (run, location, site,
// scanner, task). Where events go:
// - local mode: one JSON line per event in DATA_DIR/logs/<YYYY-MM-DD>.jsonl, kept for
//   LOG_RETENTION_DAYS (`npm run logs`, and each run's "Download diagnostics");
// - in AWS (Lambda, ECS): one JSON line per event on stdout, so CloudWatch Logs Insights can
//   query the fields (docs/DEPLOYMENT.md §12.1);
// - plus any text sink a caller adds, such as a run's own log in the dashboard.
// LOG_LEVEL (debug | info | warn | error, default info) sets what is written. LOG_SINK
// (file | stdout | both | none) overrides where.
//
// Never logged: secrets (keys that look like tokens, passwords, cookies or sessions are
// replaced), cookie values (the scanner never has them in logs), and full public IP addresses
// (masked to the first parts).
import fs from "node:fs";
import path from "node:path";

export type Level = "debug" | "info" | "warn" | "error";
const RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface ErrorInfo { name?: string; message: string; code?: string; stack?: string[]; cause?: string }

export interface LogEvent {
  t: string;
  level: Level;
  event: string;
  msg: string;
  runId?: string;
  passId?: string;
  siteId?: string;
  host?: string;
  scanner?: string;
  task?: string;
  worker?: number;
  /** How long the thing the event reports took. */
  ms?: number;
  data?: Record<string, unknown>;
  err?: ErrorInfo;
}

export type Fields = Partial<Omit<LogEvent, "t" | "level" | "event" | "msg">>;
export type Sink = (e: LogEvent) => void;

export interface Logger {
  debug(event: string, msg: string, f?: Fields): void;
  info(event: string, msg: string, f?: Fields): void;
  warn(event: string, msg: string, f?: Fields): void;
  error(event: string, msg: string, f?: Fields): void;
  /** A logger that adds these fields to every event. */
  child(f: Fields, extraSinks?: Sink[]): Logger;
  enabled(level: Level): boolean;
}

const env = () => process.env;
export const logLevel = (): Level => (["debug", "info", "warn", "error"].includes(env().LOG_LEVEL ?? "") ? env().LOG_LEVEL as Level : "info");
const inAws = () => !!(env().AWS_LAMBDA_FUNCTION_NAME || env().ECS_CONTAINER_METADATA_URI_V4 || env().ECS_CONTAINER_METADATA_URI);
function defaultSinks(): Sink[] {
  const mode = env().LOG_SINK || (inAws() || env().SCANNER_MODE === "cloud" ? "stdout" : "file");
  const s: Sink[] = [];
  if (mode === "file" || mode === "both") s.push(fileSink);
  if (mode === "stdout" || mode === "both") s.push(stdoutSink);
  return s;
}

// ---------------------------------------------------------------- redaction

const SECRET_KEY = /(token|secret|password|passwd|authorization|^cookie$|set-cookie|session|api[-_]?key|client[-_]?secret|id_token|access_token)/i;
const IP_KEY = /^(ip|echoIp|query|clientIp|sourceIp)$/i;

/** 203.0.113.7 → 203.0.113.x; 2001:db8:1:2::5 → 2001:db8:1:x. Enough to tell addresses apart, not to identify one. */
export function maskIp(ip: string): string {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip.replace(/\.\d+$/, ".x");
  if (ip.includes(":")) return `${ip.split(":").slice(0, 3).join(":")}:x`;
  return "x";
}

export function redact(v: unknown, depth = 0): unknown {
  if (v == null || typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v === "string") return v.length > 2000 ? `${v.slice(0, 2000)}… (${v.length} chars)` : v;
  if (depth > 6) return "…";
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => redact(x, depth + 1));
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (SECRET_KEY.test(k)) out[k] = x == null ? x : "[redacted]";
      else if (IP_KEY.test(k) && typeof x === "string") out[k] = maskIp(x);
      else out[k] = redact(x, depth + 1);
    }
    return out;
  }
  return String(v);
}

/** The parts of an error worth keeping: name, message, code, the top of the stack, and the cause. */
export function errorInfo(e: unknown): ErrorInfo {
  if (!(e instanceof Error)) return { message: String(e) };
  const x = e as Error & { code?: unknown; cause?: unknown };
  const stack = (x.stack ?? "").split("\n").slice(1).map((l) => l.trim()).filter((l) => l.startsWith("at ")).slice(0, 8);
  return {
    name: x.name,
    message: x.message.length > 1000 ? `${x.message.slice(0, 1000)}…` : x.message,
    code: x.code != null ? String(x.code) : undefined,
    stack: stack.length ? stack : undefined,
    cause: x.cause ? String((x.cause as any)?.message ?? x.cause) : undefined,
  };
}

/**
 * A short, stable label for an error, so failures can be counted by cause:
 * "net::ERR_NAME_NOT_RESOLVED", "Timeout", "HTTP 429", or the message without its URLs and numbers.
 */
export function errorCause(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  const net = /net::ERR_[A-Z_]+/.exec(m);
  if (net) return net[0];
  if ((e as any)?.name === "TimeoutError" || /Timeout \d+ms exceeded|timed out/i.test(m)) return "Timeout";
  const http = /HTTP (\d{3})/.exec(m);
  if (http) return `HTTP ${http[1]}`;
  if (/Target (page, context or browser )?(has been )?closed|Browser has been closed|browser has disconnected/i.test(m)) return "Browser closed";
  return m.split("\n")[0].replace(/https?:\/\/\S+/g, "<url>").replace(/\b\d+(\.\d+)?\b/g, "N").slice(0, 80) || "Unknown error";
}

// ---------------------------------------------------------------- sinks

export const stdoutSink: Sink = (e) => {
  const line = JSON.stringify(e);
  if (e.level === "error" || e.level === "warn") console.error(line); else console.log(line);
};

const logsDir = () => path.join(path.resolve(env().DATA_DIR || "./data"), "logs");
let pruned = "";
export const fileSink: Sink = (e) => {
  try {
    const dir = logsDir();
    const day = e.t.slice(0, 10);
    if (pruned !== `${dir}|${day}`) { fs.mkdirSync(dir, { recursive: true }); pruneLogs(); pruned = `${dir}|${day}`; }
    fs.appendFileSync(path.join(dir, `${day}.jsonl`), `${JSON.stringify(e)}\n`);
  } catch { /* logging must never break a scan */ }
};

/** A text sink: one readable line per event, as in a run's log in the dashboard. */
export function textSink(write: (line: string) => void, opts: { stamp?: boolean; minLevel?: Level } = {}): Sink {
  return (e) => {
    if (RANK[e.level] < RANK[opts.minLevel ?? "info"]) return;
    const tag = e.level === "warn" ? "WARN " : e.level === "error" ? "ERROR " : "";
    write(`${opts.stamp ? `${e.t.slice(11, 19)} ` : ""}${tag}${e.msg}`);
  };
}

/** Delete log files older than LOG_RETENTION_DAYS (default 30). */
export function pruneLogs(days = Number(env().LOG_RETENTION_DAYS || 30)) {
  const dir = logsDir();
  if (!fs.existsSync(dir)) return;
  const cutoff = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  for (const f of fs.readdirSync(dir)) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) < cutoff) fs.rmSync(path.join(dir, f), { force: true });
}

// ---------------------------------------------------------------- the logger

export function createLogger(base: Fields = {}, sinks: Sink[] = defaultSinks()): Logger {
  const write = (level: Level, event: string, msg: string, f: Fields = {}) => {
    const e: LogEvent = { t: new Date().toISOString(), level, event, msg, ...base, ...f };
    if (e.data) e.data = redact(e.data) as Record<string, unknown>;
    // Every sink sees every event; files and stdout honour LOG_LEVEL, text sinks pick their own.
    for (const s of sinks) {
      if ((s === fileSink || s === stdoutSink) && RANK[level] < RANK[logLevel()]) continue;
      try { s(e); } catch { /* a broken sink must not break the caller */ }
    }
  };
  const logger: Logger = {
    debug: (ev, m, f) => write("debug", ev, m, f),
    info: (ev, m, f) => write("info", ev, m, f),
    warn: (ev, m, f) => write("warn", ev, m, f),
    error: (ev, m, f) => write("error", ev, m, f),
    child: (f, extra = []) => createLogger({ ...base, ...f }, [...sinks, ...extra]),
    enabled: (level) => RANK[level] >= RANK[logLevel()],
  };
  return logger;
}

/** The process-wide logger, for code with no run or scanner of its own. */
export const logger = createLogger();

// ---------------------------------------------------------------- reading the files

export interface LogQuery { since?: Date; until?: Date; runId?: string; siteId?: string; passId?: string; level?: Level; event?: string; text?: string; limit?: number }

/** Events from DATA_DIR/logs, oldest first, filtered. `limit` keeps the newest. */
export function readLogs(q: LogQuery = {}): LogEvent[] {
  const dir = logsDir();
  if (!fs.existsSync(dir)) return [];
  const from = q.since?.toISOString().slice(0, 10) ?? "0000";
  const to = q.until?.toISOString().slice(0, 10) ?? "9999";
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) >= from && f.slice(0, 10) <= to).sort();
  const out: LogEvent[] = [];
  const min = RANK[q.level ?? "debug"];
  const text = q.text?.toLowerCase();
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) {
      if (!line) continue;
      let e: LogEvent;
      try { e = JSON.parse(line); } catch { continue; }
      if (q.since && e.t < q.since.toISOString()) continue;
      if (q.until && e.t > q.until.toISOString()) continue;
      if (q.runId && e.runId !== q.runId) continue;
      if (q.siteId && e.siteId !== q.siteId) continue;
      if (q.passId && e.passId !== q.passId) continue;
      if (RANK[e.level] < min) continue;
      if (q.event && !(e.event === q.event || e.event.startsWith(`${q.event}.`))) continue;
      if (text && !`${e.msg} ${e.host ?? ""} ${e.err?.message ?? ""}`.toLowerCase().includes(text)) continue;
      out.push(e);
    }
  }
  return q.limit && out.length > q.limit ? out.slice(-q.limit) : out;
}

/** One event as a line for a terminal. */
export function formatEvent(e: LogEvent): string {
  const ids = [e.passId, e.siteId ?? e.host].filter(Boolean).join(" ");
  const err = e.err ? `\n    ${e.err.name ?? "Error"}: ${e.err.message}${e.err.stack ? `\n    ${e.err.stack.slice(0, 3).join("\n    ")}` : ""}` : "";
  return `${e.t.replace("T", " ").slice(0, 19)} ${e.level.toUpperCase().padEnd(5)} ${e.event.padEnd(18)} ${ids ? `[${ids}] ` : ""}${e.msg}${e.ms != null ? ` (${e.ms} ms)` : ""}${err}`;
}
