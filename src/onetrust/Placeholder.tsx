// The OneTrust pages, until their screens arrive (docs/MERGE-PLAN.md step 3). Each shows the
// module's connection and what the last refresh loaded, so the server side can be checked.
import { fmtDate, useLoad } from "../shared/api";
import { Card } from "../shared/ui";

interface Part { at: string | null; count: number; error?: string; errorAt?: string }
interface Status { configured: boolean; host?: string; missing: string[]; error?: string; writes: boolean; canWrite: boolean; canRefresh: boolean; snapshot: Record<"websites" | "scripts" | "cookies", Part | null> }

const PAGES = {
  schedules: { title: "Scan schedules", part: "websites", what: "OneTrust websites with their scan schedule: pick websites, review the new schedule, then apply it.", noun: "website(s)" },
  scripts: { title: "Script publishing", part: "scripts", what: "Each website's banner scripts, test and production: review and publish, test first.", noun: "website script row(s)" },
  cookies: { title: "Unknown cookies", part: "cookies", what: "Cookies OneTrust found but hasn't categorized, by website, to categorize before a new site is published.", noun: "cookie(s)" },
} as const;

export function OneTrustPlaceholder({ page }: { page: keyof typeof PAGES }) {
  const p = PAGES[page];
  const st = useLoad<Status>("/api/onetrust/status");
  const s = st.data;
  const part = s?.snapshot[p.part];
  return (
    <Card title={p.title}>
      <p className="text-sm text-zinc-700">{p.what}</p>
      <p className="mt-1 text-sm text-zinc-500">This screen comes in the next release. The OneTrust module's server side is in place; its API is listed in the README.</p>
      {!s ? <p className="mt-3 text-sm text-zinc-500">{st.error ?? "Loading…"}</p> : (
        <dl className="mt-3 grid grid-cols-[12rem_1fr] gap-x-3 gap-y-1 text-sm" data-testid="onetrust-status">
          <dt className="text-zinc-500">Connected</dt><dd>{s.configured ? `Yes (${s.host})` : `No${s.missing.length ? `: missing ${s.missing.join(", ")}` : ""}`}</dd>
          <dt className="text-zinc-500">Last refresh</dt><dd>{part?.at ? `${fmtDate(part.at)}: ${part.count} ${p.noun}` : "Not refreshed yet"}</dd>
          {part?.error && <><dt className="text-zinc-500">Last error</dt><dd className="text-[#a12324]">{part.error} ({fmtDate(part.errorAt)})</dd></>}
          <dt className="text-zinc-500">Changes to OneTrust</dt><dd>{s.writes ? "On" : "Off"}{s.canWrite ? "" : " · you can't make changes (OneTrust admin group only)"}</dd>
        </dl>
      )}
    </Card>
  );
}
