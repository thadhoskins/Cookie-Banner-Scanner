import { type Status, type Site, type Summary, type Meta, type FlatFinding } from "../shared/types";
import { useLoad } from "../shared/api";
import { COUNT_MODE, shown, STATUS, STATUS_ORDER, SEV_ORDER, SevBadge, Card } from "../shared/ui";
import { ShowMore } from "../shared/list";
// ------------------------------------------------------------------ overview

export function SegBar({ counts, total }: { counts: Partial<Record<Status, number>>; total: number }) {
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

export function Overview({ meta, go }: { meta: Meta; go: (to: string) => void }) {
  const res = useLoad<{ sites: { site: Site; results: Record<string, Summary> }[] }>("/api/results");
  const fnd = useLoad<FlatFinding[]>("/api/findings");
  const att = useLoad<Attention>("/api/attention");
  if (!res.data || !fnd.data) return <p className="text-sm text-zinc-500">{res.error ?? fnd.error ?? "Loading…"}</p>;
  const sites = res.data.sites;
  if (!sites.length) {
    return <Card title="Get started"><p className="text-sm text-zinc-700">No sites yet. Load the site list on the <a className="text-sky-700 underline" href="#/inventory">Site inventory</a> page, or run <code className="rounded bg-zinc-100 px-1">npm run import -- data/sites/trial.csv</code>. Then start a scan with <b>Start</b> at the top of the page.</p></Card>;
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
      {att.data && <NeedsAttention a={att.data} />}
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


interface Attention { notInOneTrust: number; needsPublish: number; unknownCookies: number; onboarding: number; onboardingFailed: number; scriptMismatch: number; newChecking: number; newReady: number; live: number; all: number }

/** What needs someone's attention across both modules, each a link to the list behind it. */
function NeedsAttention({ a }: { a: Attention }) {
  const items: [number, string, string][] = [
    [a.notInOneTrust, "live sites not in OneTrust", "#/onetrust/coverage"],
    [a.unknownCookies, "sites with unknown cookies", "#/sites?ot=unknown-cookies&online=all"],
    [a.needsPublish, "sites whose OneTrust script needs publishing", "#/onetrust/scripts"],
    [a.onboardingFailed, "onboardings that stopped as failed", "#/onetrust/coverage"],
    [a.onboarding, "sites being onboarded", "#/sites?ot=onboarding&online=all"],
    [a.scriptMismatch, "sites loading another website's OneTrust script", "#/onetrust/coverage"],
    [a.newChecking, "new sites not found online yet", "#/sites?ot=new-checking&online=all"],
    [a.newReady, "new sites online, waiting for their first scan", "#/sites?ot=new-ready&online=all"],
  ];
  const shown = items.filter(([n]) => n > 0);
  return (
    <Card title="Needs attention" right={<span className="text-xs text-zinc-500">{a.live} of {a.all} sites live</span>}>
      {shown.length ? <ul className="grid gap-1 text-sm sm:grid-cols-2" data-testid="needs-attention">
        {shown.map(([n, label, href]) => <li key={label}><a className="text-sky-700" href={href}><b className="tabular-nums">{n}</b> {label}</a></li>)}
      </ul> : <p className="text-sm text-zinc-600" data-testid="needs-attention">Nothing needs attention.</p>}
    </Card>
  );
}
