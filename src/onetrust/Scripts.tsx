// OneTrust › Script publishing: each website's banner scripts, test and production. Websites whose
// status or cookies changed since the last production publish are flagged; pick websites, review,
// then publish (test first for production, as OneTrust asks).
import { useState } from "react";
import type { PublishRequestItem, PublishScriptType } from "../../onetrust/publish";
import { combinedPublishStatus, needsScriptPublish, publishNeedsReason, type ScriptChannelDetails, type ScriptPublishRow } from "../../onetrust/scripts";
import { usePaged } from "../shared/list";
import { FilterBar, PageCheckbox, RowCheckbox, SelectionBar, useSelection } from "../shared/table";
import { Select, Th } from "../shared/ui";
import { clearQuery, useUrlSort, useUrlState } from "../shared/url";
import { btn, OneTrustFrame, otDate, otTime, OutcomePanel, ReviewPanel, sortRows, useOneTrust, useReview } from "./common";

const STATUS_CLS: Record<string, string> = {
  PUBLISHED: "text-[#006c10]", PUBLISHING: "text-sky-700", FAILED: "text-[#a12324]", WAITING: "text-[#7a5200]", DRAFT: "text-zinc-600",
};

function Channel({ c }: { c: ScriptChannelDetails }) {
  if (!c.publishStatus && !c.publishDate) return <span className="text-zinc-400">Never published</span>;
  return (
    <div className="text-xs">
      <span className={`font-medium ${STATUS_CLS[c.publishStatus ?? ""] ?? ""}`}>{(c.publishStatus ?? "unknown").toLowerCase()}</span>
      {c.publishVersion && <span className="ml-1 text-zinc-500">v{c.publishVersion}</span>}
      <div className="whitespace-nowrap text-[11px] text-zinc-500">{otDate(c.publishDate)}</div>
    </div>
  );
}

const changes = (r: ScriptPublishRow) =>
  r.deltaError ? <span className="text-[#7a5200]" title={r.deltaError}>unknown</span>
    : r.addedCookieCount == null && r.removedCookieCount == null ? "—"
      : <span className="tabular-nums"><span className={r.addedCookieCount ? "text-[#a12324]" : ""}>+{r.addedCookieCount ?? 0}</span> / <span>−{r.removedCookieCount ?? 0}</span></span>;

export default function Scripts() {
  const ot = useOneTrust<"scripts", ScriptPublishRow>("/api/onetrust/scripts", "scripts");
  const [q, setQ] = useUrlState("q");
  const [show, setShow] = useUrlState<"" | "needs" | "current">("show");
  const [org, setOrg] = useUrlState("org");
  const [sort, setSort] = useUrlSort(["name", 1]);
  const [target, setTarget] = useState<PublishScriptType>("production");
  const [testFirst, setTestFirst] = useState(true);
  const sel = useSelection();

  const all = ot.rows ?? [];
  const orgs = [...new Set(all.map((r) => r.orgName).filter(Boolean))].sort((x, y) => x.localeCompare(y));
  const ql = q.trim().toLowerCase();
  const shown = sortRows(all.filter((r) =>
    (!ql || r.domainName.toLowerCase().includes(ql) || r.orgName.toLowerCase().includes(ql))
    && (!org || r.orgName === org)
    && (show !== "needs" || needsScriptPublish(r)) && (show !== "current" || !needsScriptPublish(r))), sort, (r, k) =>
    k === "name" ? r.domainName : k === "status" ? combinedPublishStatus(r).label : k === "at" ? otTime(combinedPublishStatus(r).statusAt) || null
      : k === "test" ? otTime(r.test.publishDate) || null : k === "prod" ? otTime(r.production.publishDate) || null
        : k === "changes" ? (r.addedCookieCount ?? 0) + (r.removedCookieCount ?? 0) : k === "last" ? otTime(r.lastScannedDate) || null : k === "org" ? r.orgName : null);
  const pg = usePaged(shown, "ot-scripts", `${q}|${show}|${org}|${sort.join()}`);

  const chosen = all.filter((r) => sel.has(r.domainId)).sort((x, y) => x.domainName.localeCompare(y.domainName));
  const firstTest = target === "production" && testFirst;
  const input = { domains: chosen.map((r) => ({ domainId: r.domainId, domainName: r.domainName })), scriptType: target, publishTestFirst: firstTest };
  const rv = useReview<PublishRequestItem>("/api/onetrust/scripts/publish", "publish", input);
  const needing = all.filter((r) => needsScriptPublish(r));
  const filtering = !!(q || show || org);

  return (
    <OneTrustFrame title="Script publishing" noun="websites" part="scripts" ot={ot}
      lede="Each website's cookie banner scripts in OneTrust, test and production. A website needs a publish when a script is unpublished, failed or still publishing, or when its last scan found cookie changes after the last production publish.">
      {ot.rows && <>
        <p className="mb-3 text-sm text-zinc-600" data-testid="publish-summary">
          {all.length} websites · {needing.length} may need a publish · {all.length - needing.length} look current
        </p>
        <FilterBar q={q} setQ={setQ} placeholder="Search website or organization" filtering={filtering} onClear={clearQuery}>
          <Select label="Show" value={show} onChange={(v) => setShow(v as typeof show)} options={[["", "All"], ["needs", "Needs a publish"], ["current", "No publish needed"]]} />
          <Select label="Organization" value={org} onChange={setOrg} options={[["", "All"], ...orgs.map((o) => [o, o] as [string, string])]} />
        </FilterBar>
        <SelectionBar sel={sel} extra={<>
          <button type="button" className={btn} disabled={!needing.length} onClick={() => sel.setMany(needing.map((r) => r.domainId), true)}>Select the {needing.length} that need a publish</button>
          <button type="button" className={btn} disabled={!shown.length} onClick={() => sel.setMany(shown.map((r) => r.domainId), true)}>Select all {shown.length} shown</button>
        </>}>
          <Select label="Publish" value={target} onChange={(v) => setTarget(v as PublishScriptType)} options={[["production", "Production"], ["test", "Test"]]} />
          {target === "production" && <label className="flex items-center gap-1 text-xs text-zinc-600" title="OneTrust asks for a test publish within 30 minutes before production.">
            <input type="checkbox" checked={testFirst} onChange={(e) => setTestFirst(e.target.checked)} /> Publish test first</label>}
          <button type="button" className={btn} onClick={rv.start} disabled={rv.sending}>Review publish</button>
        </SelectionBar>
        {rv.error && <p className="mb-2 text-sm text-[#a12324]" role="alert">{rv.error}</p>}
        <ReviewPanel title="Publish review" rv={rv} status={ot.status} applyLabel={`Publish ${rv.review?.requests.length ?? 0} websites`}
          facts={[["Script", target === "production" ? "Production" : "Test"], ["Websites", String(rv.review?.requests.length ?? 0)], ["Test first", target === "production" ? (testFirst ? "Yes" : "No") : "—"]]}
          note={'OneTrust reuses each website\'s last publish settings (languages, auto-blocking and so on). A publish can stay "publishing" until OneTrust\'s CDN has the new script.'}>
          <table className="w-full text-sm">
            <thead className="bg-zinc-50"><tr><th className="px-3 py-1.5 text-left text-xs font-semibold text-zinc-600">Website</th><th className="px-3 py-1.5 text-left text-xs font-semibold text-zinc-600">Publish</th></tr></thead>
            <tbody>{rv.review?.requests.map((r) => <tr key={r.domainId} className="border-t border-zinc-100" data-testid="review-row"><td className="px-3 py-1.5">{r.domainName}</td><td className="px-3 py-1.5">{r.scriptType === "production" ? (r.publishTestFirst ? "Test, then production" : "Production") : "Test"}</td></tr>)}</tbody>
          </table>
        </ReviewPanel>
        <OutcomePanel rv={rv} title="Last publish" done={(ok, n) => `Started publish for ${ok} of ${n} websites`}
          columns={[{ label: "Script", cell: (o) => o.scriptType ?? "—" }]} />

        <div id={pg.anchor} className="mt-3 overflow-x-auto">
          {pg.pager}
          <table className="w-full text-sm">
            <thead className="border-b border-zinc-200 bg-zinc-50"><tr>
              <PageCheckbox sel={sel} rowIds={pg.pageItems.map((r) => r.domainId)} />
              <Th label="Website" k="name" sort={sort} setSort={setSort} />
              <Th label="Status" k="status" sort={sort} setSort={setSort} />
              <Th label="Test" k="test" sort={sort} setSort={setSort} />
              <Th label="Production" k="prod" sort={sort} setSort={setSort} />
              <Th label="Cookies +/−" k="changes" sort={sort} setSort={setSort} />
              <Th label="Last scan" k="last" sort={sort} setSort={setSort} />
              <Th label="Organization" k="org" sort={sort} setSort={setSort} />
            </tr></thead>
            <tbody>
              {pg.pageItems.map((r) => {
                const c = combinedPublishStatus(r);
                const need = needsScriptPublish(r);
                return (
                  <tr key={r.domainId} className="border-b border-zinc-100 align-top" data-testid="script-row">
                    <RowCheckbox sel={sel} id={r.domainId} label={r.domainName} />
                    <td className="px-3 py-2 font-medium">{r.domainName}</td>
                    <td className="px-3 py-2 text-xs">
                      <span className={`rounded-full px-2 py-0.5 text-[11px] ring-1 whitespace-nowrap ${need ? "bg-[#fbb315]/15 text-[#7a5200] ring-[#fbb315]/50" : "bg-[#0aac23]/10 text-[#006c10] ring-[#0aac23]/30"}`}>{need ? "Needs publish" : "Current"}</span>
                      <div className="mt-0.5 text-zinc-600">{c.label}</div>
                      {need && <div className="mt-0.5 max-w-xs text-[11px] text-zinc-500">{publishNeedsReason(r)}</div>}
                    </td>
                    <td className="px-3 py-2"><Channel c={r.test} /></td>
                    <td className="px-3 py-2"><Channel c={r.production} /></td>
                    <td className="px-3 py-2 text-xs">{changes(r)}</td>
                    <td className="px-3 py-2 text-xs whitespace-nowrap">{otDate(r.lastScannedDate)}</td>
                    <td className="px-3 py-2 text-xs">{r.orgName || "—"}</td>
                  </tr>
                );
              })}
              {!pg.pageItems.length && <tr><td colSpan={8} className="px-3 py-6 text-center text-sm text-zinc-500">{all.length ? "No websites match." : "No script status loaded."}</td></tr>}
            </tbody>
          </table>
          {pg.pager}
        </div>
      </>}
    </OneTrustFrame>
  );
}
