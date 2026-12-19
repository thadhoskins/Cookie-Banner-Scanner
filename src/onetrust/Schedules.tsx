// OneTrust › Scan schedules: every OneTrust website with its scan schedule. Pick websites, choose
// the scanner and first runs, review the monthly schedule, then apply it.
import { useState } from "react";
import type { Website } from "../../onetrust/client";
import { needsMonthlySchedule, SCAN_REGIONS, STAGGER_DAYS, type ScanRegion, type SchedulePayloadItem } from "../../onetrust/schedule";
import { usePaged } from "../shared/list";
import { FilterBar, PageCheckbox, RowCheckbox, SelectionBar, useSelection } from "../shared/table";
import { Select, Th } from "../shared/ui";
import { clearQuery, useUrlSort, useUrlState } from "../shared/url";
import { useActivity } from "../shell/activity";
import { btn, OneTrustFrame, otDate, otTime, OutcomePanel, ReviewPanel, sortRows, useOneTrust, useReview } from "./common";

export const REGION_LABEL: Record<ScanRegion, string> = { eastus: "East US", northeurope: "North Europe" };

const interval = (w: Website) =>
  w.intervalType === "MONTH" && w.timeInterval === 1 ? "Monthly"
    : w.intervalType ? `Every ${w.timeInterval ?? 1} ${w.intervalType.toLowerCase()}` : "—";

const flagCls = { set: "bg-[#0aac23]/10 text-[#006c10] ring-[#0aac23]/30", needs: "bg-[#fbb315]/15 text-[#7a5200] ring-[#fbb315]/50", ok: "bg-zinc-100 text-zinc-600 ring-zinc-300" };
const Flag = ({ k, children }: { k: keyof typeof flagCls; children: string }) => <span className={`rounded-full px-2 py-0.5 text-[11px] ring-1 whitespace-nowrap ${flagCls[k]}`}>{children}</span>;

export default function Schedules() {
  const ot = useOneTrust<"websites", Website>("/api/onetrust/websites", "websites");
  const a = useActivity();
  const [q, setQ] = useUrlState("q");
  const [show, setShow] = useUrlState<"" | "needs" | "set">("show");
  const [org, setOrg] = useUrlState("org");
  const [sort, setSort] = useUrlSort(["name", 1]);
  const [region, setRegion] = useState<ScanRegion>("eastus");
  const [stagger, setStagger] = useState(true);
  const [email, setEmail] = useState("");
  const sel = useSelection();

  const all = ot.rows ?? [];
  // "Just set up": scheduled by the last schedule change.
  const last = a.oneTrust?.kind === "schedule" && a.oneTrust.state !== "running" ? a.oneTrust : null;
  const justSet = new Set((last?.outcomes ?? []).filter((o) => o.success).map((o) => o.domainId.toLowerCase()));
  const isSet = (w: Website) => justSet.has(w.domainId.toLowerCase());
  const needs = (w: Website) => !isSet(w) && needsMonthlySchedule(w);
  const orgs = [...new Set(all.map((w) => w.orgName).filter(Boolean))].sort((x, y) => x.localeCompare(y));
  const ql = q.trim().toLowerCase();
  const shown = sortRows(all.filter((w) =>
    (!ql || w.domainName.toLowerCase().includes(ql) || w.orgName.toLowerCase().includes(ql))
    && (!org || w.orgName === org)
    && (show !== "needs" || needs(w)) && (show !== "set" || isSet(w))), sort, (w, k) =>
    k === "name" ? w.domainName : k === "status" ? w.status : k === "last" ? otTime(w.lastScannedDate) || null
      : k === "next" ? otTime(w.scheduledDateOfNextScan) || null : k === "org" ? w.orgName : k === "flag" ? (isSet(w) ? 0 : needs(w) ? 1 : 2) : null);
  const pg = usePaged(shown, "ot-schedules", `${q}|${show}|${org}|${sort.join()}`);

  const chosen = all.filter((w) => sel.has(w.domainId)).sort((x, y) => x.domainName.localeCompare(y.domainName));
  const names = new Map(all.map((w) => [w.domainId.toLowerCase(), w.domainName]));
  const input = { domains: chosen.map((w) => ({ domainId: w.domainId, domainName: w.domainName })), geoLocation: region, stagger, emailRecipient: email.trim() };
  const rv = useReview<SchedulePayloadItem>("/api/onetrust/schedule", "schedule", input);
  const needCount = all.filter(needs).length;
  const filtering = !!(q || show || org);

  return (
    <OneTrustFrame title="Scan schedules" noun="websites" part="websites" ot={ot}
      lede="OneTrust's websites and when each is scanned next. Choose websites, review a monthly schedule, then apply it. Scheduling replaces a website's current schedule; its banner script stays as it is.">
      {ot.rows && <>
        <p className="mb-3 text-sm text-zinc-600" data-testid="schedule-summary">
          {all.length} websites · {all.filter((w) => w.scheduledDateOfNextScan).length} have a next scan · {needCount} need a monthly schedule{justSet.size ? ` · ${justSet.size} just set up` : ""}
        </p>
        <FilterBar q={q} setQ={setQ} placeholder="Search website or organization" filtering={filtering} onClear={clearQuery}>
          <Select label="Show" value={show} onChange={(v) => setShow(v as typeof show)} options={[["", "All"], ["needs", "Need a schedule (or not monthly)"], ["set", "Just set up"]]} />
          <Select label="Organization" value={org} onChange={setOrg} options={[["", "All"], ...orgs.map((o) => [o, o] as [string, string])]} />
        </FilterBar>
        <SelectionBar sel={sel} extra={<>
          <button type="button" className={btn} disabled={!needCount} onClick={() => sel.setMany(all.filter(needs).map((w) => w.domainId), true)}>Select the {needCount} that need a schedule</button>
          <button type="button" className={btn} disabled={!shown.length} onClick={() => sel.setMany(shown.map((w) => w.domainId), true)}>Select all {shown.length} shown</button>
        </>}>
          <Select label="Scanner" value={region} onChange={(v) => setRegion(v as ScanRegion)} options={SCAN_REGIONS.map((r) => [r, REGION_LABEL[r]] as [string, string])} />
          <label className="flex items-center gap-1 text-xs text-zinc-600"><input type="checkbox" checked={stagger} onChange={(e) => setStagger(e.target.checked)} /> Spread first scans over {STAGGER_DAYS} days</label>
          <label className="flex items-center gap-1 text-xs text-zinc-600">Email results to
            <input type="email" className="w-48 rounded border border-zinc-300 px-2 py-0.5 text-sm" placeholder="optional" value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <button type="button" className={btn} onClick={rv.start} disabled={rv.sending}>Review schedule</button>
        </SelectionBar>
        {rv.error && <p className="mb-2 text-sm text-[#a12324]" role="alert">{rv.error}</p>}
        <ReviewPanel title="Monthly schedule" rv={rv} status={ot.status} applyLabel={`Schedule ${rv.review?.requests.length ?? 0} websites`}
          facts={[["Interval", "1 scan a month"], ["Scanner", REGION_LABEL[region]], ["First runs", stagger ? `Spread over the next ${STAGGER_DAYS} days, 09:00 UTC` : "OneTrust chooses the next run"], ["Email", email.trim() || "None"]]}
          note="Scheduling replaces any scan schedule the selected websites have. The script tag on each website stays as it is.">
          <table className="w-full text-sm">
            <thead className="bg-zinc-50"><tr><th className="px-3 py-1.5 text-left text-xs font-semibold text-zinc-600">Website</th><th className="px-3 py-1.5 text-left text-xs font-semibold text-zinc-600">First scan</th></tr></thead>
            <tbody>{rv.review?.requests.map((r) => <tr key={r.domainId} className="border-t border-zinc-100" data-testid="review-row"><td className="px-3 py-1.5">{names.get(r.domainId.toLowerCase()) ?? r.domainId}</td><td className="px-3 py-1.5">{r.nextScanDate ? otDate(r.nextScanDate) : "OneTrust chooses"}</td></tr>)}</tbody>
          </table>
        </ReviewPanel>
        <OutcomePanel rv={rv} title="Last schedule change" done={(ok, n) => `Scheduled ${ok} of ${n} websites`}
          columns={[{ label: "Next scan", cell: (o) => otDate(o.nextScanDate) }]} />

        <div id={pg.anchor} className="mt-3 overflow-x-auto">
          {pg.pager}
          <table className="w-full text-sm">
            <thead className="border-b border-zinc-200 bg-zinc-50"><tr>
              <PageCheckbox sel={sel} rowIds={pg.pageItems.map((w) => w.domainId)} />
              <Th label="Website" k="name" sort={sort} setSort={setSort} />
              <Th label="Schedule" k="flag" sort={sort} setSort={setSort} />
              <Th label="Status" k="status" sort={sort} setSort={setSort} />
              <Th label="Last scan" k="last" sort={sort} setSort={setSort} />
              <Th label="Next scan" k="next" sort={sort} setSort={setSort} />
              <Th label="Organization" k="org" sort={sort} setSort={setSort} />
            </tr></thead>
            <tbody>
              {pg.pageItems.map((w) => (
                <tr key={w.domainId} className="border-b border-zinc-100" data-testid="website-row">
                  <RowCheckbox sel={sel} id={w.domainId} label={w.domainName} />
                  <td className="px-3 py-2 font-medium">{w.domainName}</td>
                  <td className="px-3 py-2">{isSet(w) ? <Flag k="set">Just set up</Flag> : needs(w) ? <Flag k="needs">Needs schedule</Flag> : <Flag k="ok">OK</Flag>}<div className="mt-0.5 text-[11px] text-zinc-500">{interval(w)}</div></td>
                  <td className="px-3 py-2 text-xs">{w.status || "—"}</td>
                  <td className="px-3 py-2 text-xs whitespace-nowrap">{otDate(w.lastScannedDate)}</td>
                  <td className="px-3 py-2 text-xs whitespace-nowrap">{w.scheduledDateOfNextScan ? otDate(w.scheduledDateOfNextScan) : <span className="text-[#7a5200]">Not scheduled</span>}</td>
                  <td className="px-3 py-2 text-xs">{w.orgName || "—"}</td>
                </tr>
              ))}
              {!pg.pageItems.length && <tr><td colSpan={7} className="px-3 py-6 text-center text-sm text-zinc-500">{all.length ? "No websites match." : "No websites loaded."}</td></tr>}
            </tbody>
          </table>
          {pg.pager}
        </div>
      </>}
    </OneTrustFrame>
  );
}
