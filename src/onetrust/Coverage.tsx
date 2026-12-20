// OneTrust › Coverage and onboarding (docs/MERGE-PLAN.md §3.5, §3.6): the sites the Monitor
// finds online that have no OneTrust website of their own, and onboarding them. Onboarding is
// reviewed, then a job creates the website, starts a scan, waits for its cookies to be
// categorized, publishes the test then the production script, and gets the script tag. The
// daily OneTrust refresh moves it along; "Move along now" does it at once.
// Below: the other join checks (sites that only redirect, a page with another website's script,
// websites shared by several sites, matches by domain only, websites removed from OneTrust).
import { useEffect, useMemo, useState } from "react";
import { Copy, Download } from "lucide-react";
import type { Coverage as CoverageT, CoverageRow } from "../../onetrust/coverage";
import type { Website } from "../../onetrust/client";
import { SCAN_REGIONS } from "../../onetrust/schedule";
import { post, useLoad } from "../shared/api";
import { FilterBar, PageCheckbox, RowCheckbox, SelectionBar, useSelection } from "../shared/table";
import { Select, Th } from "../shared/ui";
import { clearQuery, useUrlSort, useUrlState } from "../shared/url";
import { useActivity } from "../shell/activity";
import { btn, btnPrimary, cannotChange, OneTrustFrame, otDate, OutcomePanel, ReviewPanel, sortRows, useOneTrust, useReview } from "./common";

type Step = { step: string; method: string; path: string; body: unknown };
type OnboardReview = { siteId: string; host: string; orgName: string; steps: Step[] };
const REGION_LABEL: Record<string, string> = { eastus: "US (eastus)", northeurope: "EU (northeurope)" };

export default function Coverage() {
  const ot = useOneTrust<"websites", Website>("/api/onetrust/websites", "websites");
  const cov = useLoad<CoverageT>("/api/onetrust/coverage");
  const a = useActivity();
  const jobKey = ot.job ? `${ot.job.id}:${ot.job.state}` : "";
  useEffect(() => { cov.reload(); }, [jobKey]);
  const c = cov.data;

  const [q, setQ] = useUrlState("q");
  const [org, setOrg] = useUrlState("org");
  const [sort, setSort] = useUrlSort(["name", 1]);
  const sel = useSelection();
  const orgs = useMemo(() => {
    const m = new Map<string, string>();
    for (const w of ot.rows ?? []) if (w.externalOrgId) m.set(w.externalOrgId, w.orgName || w.externalOrgId);
    return [...m].sort((x, y) => x[1].localeCompare(y[1]));
  }, [ot.rows]);
  const [externalOrgId, setOrgId] = useState("");
  const [geoLocation, setGeo] = useState<string>("eastus");
  const [templateId, setTemplate] = useState("");
  const [ruleGroup, setRuleGroup] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const rows = c?.notInOneTrust ?? [];
  const ql = q.trim().toLowerCase();
  const shown = sortRows(rows.filter((r) => (!ql || [r.name, r.url, r.organization, ...r.owners].some((x) => x.toLowerCase().includes(ql))) && (!org || r.organization === org)), sort,
    (r, k) => (k === "name" ? r.name : k === "org" ? r.organization : k === "online" ? r.lastOnline ?? null : k === "banner" ? r.banner : null));
  const orgsInList = [...new Set(rows.map((r) => r.organization).filter(Boolean))].sort();
  const canOnboard = (r: CoverageRow) => !r.onboarding || r.onboarding.state === "failed";
  const picked = sel.ids.filter((id) => rows.some((r) => r.siteId === id && canOnboard(r)));
  const orgName = orgs.find(([id]) => id === externalOrgId)?.[1] ?? "";
  const input = { sites: picked.map((siteId) => ({ siteId, externalOrgId, orgName, geoLocation, ...(templateId.trim() ? { templateId: templateId.trim() } : {}), ...(ruleGroup.trim() ? { geolocationRuleGroupId: ruleGroup.trim() } : {}) })) };
  const rv = useReview<OnboardReview>("/api/onetrust/onboard", "onboard", input);
  // Once the change is done its rows leave this view: let go of them, so the next action is only on what you pick.
  const doneJob = rv.job?.state === "done" ? rv.job.id : null;
  useEffect(() => { if (doneJob) sel.clear(); }, [doneJob]);
  const why = cannotChange(ot.status);
  const filtering = !!(q || org);

  const act = async (path: string, done: string) => {
    setMsg(null);
    try { await post(path, {}); setMsg({ ok: true, text: done }); a.refresh(); cov.reload(); }
    catch (e: any) { setMsg({ ok: false, text: String(e.message) }); }
  };

  return (
    <OneTrustFrame title="Coverage and onboarding" noun="websites" part="websites" ot={ot}
      lede="Sites the Monitor finds online that have no OneTrust website of their own, and onboarding them to OneTrust: the website is created, scanned now and monthly, its cookies are categorized, then the test and production scripts are published and the script tag is ready for the site's owner. A site is published only once its cookies are categorized.">
      {!c ? <p className="text-sm text-zinc-500">{cov.error ?? "Loading…"}</p> : <>
        <p className="mb-3 text-sm text-zinc-600" data-testid="coverage-summary">
          {c.notInOneTrust.length} online, not in OneTrust · {c.onboarding.filter((o) => o.state !== "script-ready" && o.state !== "failed").length} onboarding · {c.linked} of {c.sites} sites matched to {c.websites} OneTrust websites
          {c.websitesAt ? <> · website list from {otDate(c.websitesAt)}</> : " · website list not loaded yet"}
        </p>
        <div className="mb-3 flex flex-wrap items-center gap-3 text-xs">
          <a className={`${btn} inline-flex items-center gap-1`} href="/api/onetrust/coverage.csv"><Download size={12} aria-hidden /> Export (CSV)</a>
          {msg && <span className={msg.ok ? "text-[#006c10]" : "text-[#a12324]"} role="status">{msg.text}</span>}
        </div>

        <h3 className="mb-2 text-sm font-semibold">Online, not in OneTrust</h3>
        <FilterBar q={q} setQ={setQ} placeholder="Search site, organization, owner" filtering={filtering} onClear={clearQuery}>
          <Select label="Organization" value={org} onChange={setOrg} options={[["", "All"], ...orgsInList.map((o) => [o, o] as [string, string])]} />
        </FilterBar>
        <SelectionBar sel={sel}>
          <label className="flex items-center gap-1 text-xs">OneTrust organization
            <select aria-label="OneTrust organization" className="rounded border border-zinc-300 bg-white px-1 py-0.5 text-sm" value={externalOrgId} onChange={(e) => setOrgId(e.target.value)}>
              <option value="">Choose…</option>
              {orgs.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <Select label="Scanner region" value={geoLocation} onChange={setGeo} options={SCAN_REGIONS.map((r) => [r, REGION_LABEL[r] ?? r] as [string, string])} />
          <label className="flex items-center gap-1 text-xs">Template id <input className="w-28 rounded border border-zinc-300 px-1 py-0.5 text-sm" value={templateId} onChange={(e) => setTemplate(e.target.value)} placeholder="optional" /></label>
          <label className="flex items-center gap-1 text-xs">Geolocation rules id <input className="w-28 rounded border border-zinc-300 px-1 py-0.5 text-sm" value={ruleGroup} onChange={(e) => setRuleGroup(e.target.value)} placeholder="optional" /></label>
          <button type="button" className={btnPrimary} onClick={rv.start} disabled={!!why || !externalOrgId || !picked.length || rv.sending}
            title={why || (!externalOrgId ? "Choose the OneTrust organization the websites go in." : !picked.length ? "These sites are already being onboarded." : undefined)}>Review onboarding</button>
        </SelectionBar>
        {rv.error && <p className="mb-2 text-sm text-[#a12324]">{rv.error}</p>}
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-zinc-200 bg-zinc-50"><tr>
              <PageCheckbox sel={sel} rowIds={shown.filter(canOnboard).map((r) => r.siteId)} />
              <Th label="Site" k="name" sort={sort} setSort={setSort} />
              <Th label="Organization" k="org" sort={sort} setSort={setSort} />
              <Th label="Last found online" k="online" sort={sort} setSort={setSort} />
              <Th label="Banner found" k="banner" sort={sort} setSort={setSort} />
              <th className="px-3 py-2 text-left text-xs font-semibold text-zinc-600">Onboarding</th>
            </tr></thead>
            <tbody>
              {shown.map((r) => <tr key={r.siteId} className="border-b border-zinc-100" data-testid="coverage-row">
                {canOnboard(r) ? <RowCheckbox sel={sel} id={r.siteId} label={r.name} /> : <td className="w-8" />}
                <td className="px-3 py-2"><a className="font-medium text-sky-700" href={`#/site/${r.siteId}`}>{r.name}</a>{r.newState && <span className="ml-1.5 rounded-full bg-violet-50 px-1.5 text-[10px] text-violet-800 ring-1 ring-violet-200">new</span>}<div className="text-[11px] text-zinc-500">{r.owners.join(", ")}</div></td>
                <td className="px-3 py-2 text-xs">{r.organization || "—"}</td>
                <td className="px-3 py-2 text-xs whitespace-nowrap">{otDate(r.lastOnline)}</td>
                <td className="px-3 py-2 text-xs">{r.banner}</td>
                <td className="px-3 py-2 text-xs">{r.onboarding ? <span title={r.onboarding.error}>{r.onboarding.label}</span> : "—"}</td>
              </tr>)}
              {!shown.length && <tr><td colSpan={6} className="px-3 py-6 text-center text-sm text-zinc-500">{rows.length ? "No sites match." : c.websitesAt ? "Every live site has a OneTrust website." : "Refresh from OneTrust to load the website list first."}</td></tr>}
            </tbody>
          </table>
        </div>

        <ReviewPanel title="Onboard to OneTrust" rv={rv} status={ot.status} applyLabel={`Onboard ${picked.length} site${picked.length === 1 ? "" : "s"}`}
          facts={[["Sites", picked.length], ["Organization", orgName || "—"], ["Scanner region", REGION_LABEL[geoLocation] ?? geoLocation]]}
          note="The first two calls run now. The rest wait: for OneTrust's scan to finish, then for every cookie it finds to be categorized on Unknown cookies. The daily refresh moves each site along; it stops as failed after five tries of one step in a row.">
          <table className="w-full text-xs">
            <thead className="bg-zinc-50"><tr><th className="px-2 py-1 text-left">Site</th><th className="px-2 py-1 text-left">Steps</th></tr></thead>
            <tbody>{(rv.review?.requests ?? []).map((r) => <tr key={r.siteId} className="border-t border-zinc-100 align-top" data-testid="review-row">
              <td className="px-2 py-1">{r.host}</td>
              <td className="px-2 py-1"><ol className="list-decimal pl-4">{r.steps.map((s, i) => <li key={i}>{s.step}{s.method && <span className="ml-1 font-mono text-[10px] text-zinc-500">{s.method} {s.path}</span>}</li>)}</ol></td>
            </tr>)}</tbody>
          </table>
        </ReviewPanel>
        <OutcomePanel rv={rv as never} title="Onboarding started" done={(ok, total) => `${ok} of ${total} steps done.`} />

        <h3 className="mb-2 mt-6 text-sm font-semibold">Onboarding</h3>
        <div className="mb-2 flex items-center gap-3">
          <button type="button" className={btn} disabled={!!why || ot.busy || !c.onboarding.some((o) => o.state !== "script-ready" && o.state !== "failed")} title={why || undefined}
            onClick={() => act("/api/onetrust/onboarding/advance", "Moving onboarding sites along.")}>Move along now</button>
        </div>
        <table className="w-full text-sm">
          <thead className="border-b border-zinc-200 bg-zinc-50"><tr>
            {["Site", "State", "Updated", "Cookies left", "Script tag", ""].map((h) => <th key={h} className="px-3 py-2 text-left text-xs font-semibold text-zinc-600">{h}</th>)}
          </tr></thead>
          <tbody>
            {c.onboarding.map((o) => <tr key={o.siteId} className="border-b border-zinc-100 align-top" data-testid="onboarding-row">
              <td className="px-3 py-2"><a className="text-sky-700" href={`#/site/${o.siteId}`}>{o.name}</a><div className="text-[11px] text-zinc-500">{o.settings.orgName}</div></td>
              <td className="px-3 py-2 text-xs">{o.state === "failed" ? <span className="text-[#a12324]">Failed</span> : o.state}{o.error && <div className="text-[11px] text-[#a12324]">{o.error}</div>}</td>
              <td className="px-3 py-2 text-xs whitespace-nowrap">{otDate(o.updatedAt)}</td>
              <td className="px-3 py-2 text-xs">{o.unknownLeft ?? "—"}{!!o.unknownLeft && <> · <a className="text-sky-700" href={`#/onetrust/cookies?website=${encodeURIComponent(o.host)}`}>categorize</a></>}</td>
              <td className="px-3 py-2 text-xs">{o.scriptTag ? <ScriptTag tag={o.scriptTag} /> : "—"}</td>
              <td className="px-3 py-2 text-xs">{o.state === "failed" && <button type="button" className={btn} disabled={!!why} onClick={() => act(`/api/onetrust/onboarding/${encodeURIComponent(o.siteId)}/retry`, `Will retry ${o.host}.`)}>Retry</button>}</td>
            </tr>)}
            {!c.onboarding.length && <tr><td colSpan={6} className="px-3 py-4 text-center text-sm text-zinc-500">No site is being onboarded.</td></tr>}
          </tbody>
        </table>

        <h3 className="mb-2 mt-6 text-sm font-semibold">Other checks</h3>
        <ul className="space-y-3 text-sm" data-testid="coverage-checks">
          <Check title="Only redirect to another site" help="No pages of their own: nothing to put in OneTrust." items={c.redirected.map((r) => [r.siteId, r.name, r.redirectTo ? `→ ${r.redirectTo}` : ""])} />
          <Check title="The page loads another website's OneTrust script" help="Fix the tag on the site, or match the site to the right website on its page." items={c.scriptMismatch.map((m) => [m.siteId, m.name, `matched to ${m.domainName}, loads ${m.scriptWebsite ?? m.scriptId}`])} />
          <Check title="Matched only by domain" help="A OneTrust website for the domain, not this host. Onboard the host, or match it by hand on its page." items={c.domainOnly.map((d) => [d.siteId, d.name, d.domainName])} />
          <Check title="One OneTrust website, several sites" help="Fine when they share a banner on purpose." items={c.shared.flatMap((s) => s.sites.map((x) => [x.siteId, x.name, s.domainName] as [string, string, string]))} />
          <Check title="Website removed from OneTrust" help="The site was matched to a website that is no longer in OneTrust." items={c.removed.map((r) => [r.siteId, r.name, r.domainId])} />
        </ul>
      </>}
    </OneTrustFrame>
  );
}

function ScriptTag({ tag }: { tag: string }) {
  const [copied, setCopied] = useState(false);
  return <span className="inline-flex items-center gap-1">
    <code className="max-w-[16rem] truncate rounded bg-zinc-100 px-1 text-[10px]" title={tag}>{tag}</code>
    <button type="button" aria-label="Copy the script tag" className="text-sky-700" onClick={() => navigator.clipboard?.writeText(tag).then(() => setCopied(true)).catch(() => undefined)}><Copy size={12} /></button>
    {copied && <span className="text-[10px] text-[#006c10]">Copied</span>}
  </span>;
}

function Check({ title, help, items }: { title: string; help: string; items: [string, string, string][] }) {
  return <li>
    <div className="font-medium">{title} <span className="font-normal text-zinc-500">({items.length})</span></div>
    <div className="text-xs text-zinc-500">{help}</div>
    {!!items.length && <ul className="mt-1 text-xs">{items.slice(0, 50).map(([id, name, note], i) => <li key={`${id}|${i}`}><a className="text-sky-700" href={`#/site/${id}`}>{name}</a> <span className="text-zinc-500">{note}</span></li>)}</ul>}
  </li>;
}
