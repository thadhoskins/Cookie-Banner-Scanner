// What the three OneTrust pages share: the module's status, the frame with "Refresh from
// OneTrust", OneTrust's dates, and review → apply for a change (docs/MERGE-PLAN.md §3.3).
//
// Pages read the snapshot the server keeps (GET /api/onetrust/websites|scripts|unknown-cookies).
// A change is reviewed first (dryRun: the server keeps the review for 60 minutes), then applied
// with that review's id; the server runs it as a job, which the Activity panel and the page follow.
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { CheckCircle2, Loader2, RefreshCw, XCircle } from "lucide-react";
import { parseInstant } from "../../onetrust/scripts";
import { post, useLoad } from "../shared/api";
import { Card } from "../shared/ui";
import { useActivity, type OneTrustJobT } from "../shell/activity";

export type Part = "websites" | "scripts" | "cookies";
interface PartStatus { at: string | null; count: number; error?: string; errorAt?: string }
export interface OtStatus {
  configured: boolean; host?: string; missing: string[]; error?: string;
  writes: boolean; canWrite: boolean; canRefresh: boolean;
  snapshot: Record<Part, PartStatus | null>;
  model?: { enabled: boolean; model: string };
  onboarding?: { active: number; ready: number; failed: number };
}
type PartData<K extends string, T> = { [k in K]: T[] } & { refreshedAt: string | null; error?: string; errorAt?: string };

/** OneTrust sends most times without a zone; they are UTC. */
export function otDate(s?: string | null): string {
  const t = parseInstant(s ?? null);
  return t == null ? "—" : new Date(t).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
export const otTime = (s?: string | null) => parseInstant(s ?? null) ?? 0;

/**
 * The module's status and one part of the snapshot. Both load again when a OneTrust job ends
 * (a refresh, or a change that updated the snapshot).
 */
export function useOneTrust<K extends string, T>(url: string, key: K) {
  const status = useLoad<OtStatus>("/api/onetrust/status");
  const data = useLoad<PartData<K, T>>(url);
  const a = useActivity();
  const job = a.oneTrust;
  const seen = useRef<string | null>(null);
  const jobKey = job ? `${job.id}:${job.state}` : "";
  useEffect(() => {
    const was = seen.current;
    seen.current = jobKey;
    if (was === null || was === jobKey || job?.state === "running") return;
    status.reload(); data.reload();
  }, [jobKey]);
  return { status: status.data, statusError: status.error, rows: (data.data?.[key] ?? null) as T[] | null, data: data.data, error: data.error, busy: job?.state === "running", job,
    reload: () => { status.reload(); data.reload(); } };
}

/** The page's card: what it shows, where the data came from, and Refresh. */
export function OneTrustFrame({ title, lede, part, noun, ot, children }: {
  title: string; lede: string; part: Part; noun: string;
  ot: { status: OtStatus | null; statusError: string | null; data: { refreshedAt: string | null; error?: string; errorAt?: string } | null; error: string | null; busy: boolean; job: OneTrustJobT | null };
  children: ReactNode;
}) {
  const s = ot.status;
  const p = s?.snapshot[part];
  const refreshing = ot.busy && ot.job?.kind === "refresh";
  return (
    <Card title={title} right={s && <RefreshButton part={part} status={s} busy={ot.busy} />}>
      <p className="text-sm text-zinc-700">{lede}</p>
      {!s ? <p className="mt-3 text-sm text-zinc-500">{ot.statusError ?? "Loading…"}</p> : (
        <div className="mt-2 space-y-2 text-xs" data-testid="onetrust-status">
          <p className="text-zinc-600">
            {s.configured ? <>Connected to {s.host}</> : <span className="text-[#a12324]">Not connected</span>}
            {" · "}
            {p?.at ? <>Data from {otDate(p.at)} ({p.count} {noun})</> : "Not loaded from OneTrust yet"}
            {refreshing && <span className="ml-2 inline-flex items-center gap-1 text-sky-700"><Loader2 size={12} className="animate-spin" aria-hidden /> Refreshing{ot.job?.progress ? `: ${ot.job.progress.step} ${ot.job.progress.done}/${ot.job.progress.total}` : "…"}</span>}
          </p>
          {!s.configured && (
            <p className="rounded border border-[#fbb315]/50 bg-[#fbb315]/10 px-3 py-2 text-[#7a5200]">
              OneTrust isn't set up{s.missing.length ? `: missing ${s.missing.join(", ")}` : ""}{s.error ? ` (${s.error})` : ""}. Locally, put them in <code>.env</code> in the app's folder and restart the server; in AWS, see docs/DEPLOYMENT.md.
            </p>
          )}
          {s.configured && !p?.at && !refreshing && (
            <p className="text-zinc-600">{s.canRefresh ? "Press Refresh from OneTrust to load the list." : "An admin needs to refresh the OneTrust data first."}</p>
          )}
          {p?.error && <p className="text-[#a12324]">The last refresh failed ({otDate(p.errorAt)}): {p.error}{p.at ? " The list below is from the refresh before." : ""}</p>}
          {ot.error && <p className="text-[#a12324]">{ot.error}</p>}
        </div>
      )}
      <div className="mt-4">{children}</div>
    </Card>
  );
}

/** Reloads this page's part from OneTrust (and the website list, which every part needs). */
function RefreshButton({ part, status, busy }: { part: Part; status: OtStatus; busy: boolean }) {
  const a = useActivity();
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const why = !status.configured ? "OneTrust isn't set up." : !status.canRefresh ? "Only admins can refresh OneTrust data." : busy ? "A OneTrust job is running." : "";
  const go = async () => {
    setSending(true); setError(null);
    try { await post("/api/onetrust/refresh", { parts: part === "websites" ? ["websites"] : ["websites", part] }); a.refresh(); }
    catch (e: any) { setError(String(e.message)); }
    finally { setSending(false); }
  };
  return (
    <span className="flex items-center gap-2">
      {error && <span className="text-xs text-[#a12324]">{error}</span>}
      <button type="button" onClick={go} disabled={!!why || sending} title={why || undefined}
        className="inline-flex items-center gap-1 rounded border border-zinc-300 bg-white px-2 py-1 text-xs hover:bg-zinc-50 disabled:opacity-50">
        <RefreshCw size={12} className={busy ? "animate-spin" : ""} aria-hidden /> Refresh from OneTrust
      </button>
    </span>
  );
}

export const btn = "rounded border border-zinc-300 bg-white px-2 py-1 text-xs hover:bg-zinc-50 disabled:opacity-50";
export const btnPrimary = "rounded bg-sky-700 px-3 py-1 text-sm font-medium text-white hover:bg-sky-800 disabled:opacity-50";

interface Review<R> { key: string; reviewId: string; expiresAt: string; requests: R[]; writes: boolean }

/**
 * Review → apply for one change. `input` is what the server is sent (without dryRun and
 * confirm); `key` changes whenever it does, so a review only applies to what was reviewed.
 */
export function useReview<R>(url: string, kind: "schedule" | "publish" | "categorize" | "onboard", input: object) {
  const a = useActivity();
  const key = JSON.stringify(input);
  const [review, setReview] = useState<Review<R> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [hidden, setHidden] = useState<string | null>(null);
  const [, tick] = useState(0);
  // Re-render when the review runs out, so Apply turns off.
  useEffect(() => {
    if (!review) return;
    const ms = Date.parse(review.expiresAt) - Date.now();
    const t = setTimeout(() => tick((x) => x + 1), Math.max(0, Math.min(ms + 50, 2 ** 31 - 1)));
    return () => clearTimeout(t);
  }, [review]);
  const fresh = !!review && review.key === key && Date.parse(review.expiresAt) > Date.now();
  const start = async () => {
    setSending(true); setError(null);
    try {
      const r = await post<{ reviewId: string; expiresAt: string; requests: R[]; writes: boolean }>(url, { ...input, dryRun: true, confirm: false });
      setReview({ key, reviewId: r.reviewId, expiresAt: r.expiresAt, requests: r.requests, writes: r.writes });
    } catch (e: any) { setError(String(e.message)); }
    finally { setSending(false); }
  };
  const apply = async () => {
    if (!review) return;
    setSending(true); setError(null);
    try {
      await post(url, { ...input, dryRun: false, confirm: true, reviewId: review.reviewId });
      setReview(null); setHidden(null); a.refresh();
    } catch (e: any) { setError(String(e.message)); }
    finally { setSending(false); }
  };
  // The last change of this kind, until it is closed.
  const job = a.oneTrust && a.oneTrust.kind === kind && a.oneTrust.id !== hidden ? a.oneTrust : null;
  return { review, fresh, stale: !!review && !fresh, start, apply, error, sending, cancel: () => setReview(null), job, hide: () => setHidden(a.oneTrust?.id ?? null), busy: a.oneTrust?.state === "running" };
}
export type ReviewState<R> = ReturnType<typeof useReview<R>>;

/** Why changing OneTrust isn't possible here, or "". */
export function cannotChange(s: OtStatus | null): string {
  if (!s) return "Loading…";
  if (!s.configured) return "OneTrust isn't set up.";
  if (!s.canWrite) return "Only OneTrust admins can change OneTrust. Ask the Privacy team to add you to the OneTrust admin group.";
  return "";
}

/** The review: what will be sent, the Apply button, and what is out of date. */
export function ReviewPanel<R>({ title, rv, status, facts, note, applyLabel, children }: {
  title: string; rv: ReviewState<R>; status: OtStatus | null; facts: [string, ReactNode][]; note: ReactNode; applyLabel: string; children: ReactNode;
}) {
  if (!rv.review) return null;
  const writesOff = !(status?.writes ?? true) || !rv.review.writes;
  const why = cannotChange(status) || (writesOff ? "Changes to OneTrust are switched off (ONETRUST_WRITES=false)." : "")
    || (rv.busy ? "A OneTrust job is running. Apply when it has finished." : "")
    || (rv.stale ? "The selection or options changed since this review, or it ran out. Review again." : "");
  return (
    <section className="mt-4 rounded border border-sky-200 bg-sky-50/50 p-3" aria-label={title}>
      <h3 className="text-sm font-semibold">{title}</h3>
      <dl className="mt-2 grid grid-cols-[10rem_1fr] gap-x-3 gap-y-1 text-sm">
        {facts.map(([k, v]) => <Fragment key={k}><dt className="text-zinc-500">{k}</dt><dd>{v}</dd></Fragment>)}
      </dl>
      <p className="mt-2 text-xs text-zinc-600">{note}</p>
      <div className="mt-2 max-h-72 overflow-auto rounded border border-zinc-200 bg-white">{children}</div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button type="button" className={btnPrimary} onClick={rv.apply} disabled={!!why || rv.sending}>{applyLabel}</button>
        <button type="button" className={btn} onClick={rv.cancel}>Cancel</button>
        <span className="text-xs text-zinc-500">Review good until {new Date(rv.review.expiresAt).toLocaleTimeString(undefined, { timeStyle: "short" })}</span>
        {why && <span className="text-xs text-[#a12324]" data-testid="apply-blocked">{why}</span>}
      </div>
    </section>
  );
}

/** What the last change did, website by website. */
export function OutcomePanel({ rv, title, done, columns }: {
  rv: ReviewState<unknown>; title: string; done: (ok: number, total: number) => string;
  columns?: { label: string; cell: (o: NonNullable<OneTrustJobT["outcomes"]>[number]) => ReactNode }[];
}) {
  const j = rv.job;
  if (!j) return null;
  const out = j.outcomes ?? [];
  return (
    <section className="mt-4 rounded border border-zinc-200 p-3" aria-label={title} data-testid="onetrust-outcome">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">{title}</h3>
        <span className="text-xs text-zinc-500">{otDate(j.finishedAt ?? j.startedAt)} · by {j.by?.name}</span>
        {j.state !== "running" && <button type="button" className={`${btn} ml-auto`} onClick={rv.hide}>Close</button>}
      </div>
      {j.state === "running" ? (
        <p className="mt-2 inline-flex items-center gap-1 text-sm text-sky-700"><Loader2 size={14} className="animate-spin" aria-hidden /> {j.label}{j.progress ? `: ${j.progress.done}/${j.progress.total}` : "…"}</p>
      ) : j.state === "failed" && !out.length ? (
        <p className="mt-2 text-sm text-[#a12324]">{j.error ?? "Failed."}</p>
      ) : (
        <>
          <p className={`mt-2 text-sm font-medium ${j.failed ? "text-[#a12324]" : "text-[#006c10]"}`} role="status">{done(j.ok ?? 0, out.length)}</p>
          {j.error && <p className="mt-1 text-sm text-[#a12324]">{j.error}</p>}
          {j.errors?.map((e) => <p key={e.part} className="mt-1 text-xs text-[#7a5200]">{e.error}</p>)}
          <div className="mt-2 max-h-72 overflow-auto">
            <table className="w-full text-sm">
              <thead className="bg-zinc-50"><tr><th className="px-3 py-1.5 text-left text-xs font-semibold text-zinc-600">Website</th><th className="px-3 py-1.5 text-left text-xs font-semibold text-zinc-600">Result</th>{columns?.map((c) => <th key={c.label} className="px-3 py-1.5 text-left text-xs font-semibold text-zinc-600">{c.label}</th>)}</tr></thead>
              <tbody>
                {out.map((o, i) => (
                  <tr key={`${o.domainId}|${o.domainName}|${i}`} className="border-t border-zinc-100" data-testid="outcome-row">
                    <td className="px-3 py-1.5">{o.domainName}</td>
                    <td className="px-3 py-1.5">{o.success ? <span className="inline-flex items-center gap-1 text-[#006c10]"><CheckCircle2 size={13} aria-hidden /> Done</span> : <span className="inline-flex items-center gap-1 text-[#a12324]"><XCircle size={13} aria-hidden /> Failed</span>}{o.message && <span className="ml-2 text-xs text-zinc-500">{o.message}</span>}</td>
                    {columns?.map((c) => <td key={c.label} className="px-3 py-1.5">{c.cell(o)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

/** Sorts rows by a column key; text ignores case, missing values go last. */
export function sortRows<T>(rows: T[], sort: [string, number], value: (r: T, k: string) => string | number | null) {
  return [...rows].sort((x, y) => {
    const a = value(x, sort[0]), b = value(y, sort[0]);
    if (a === b) return 0;
    if (a === null || a === "") return 1;
    if (b === null || b === "") return -1;
    return (typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b), undefined, { sensitivity: "base", numeric: true })) * sort[1];
  });
}
