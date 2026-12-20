// OneTrust › Unknown cookies (docs/COOKIE-CATEGORIZER.md): the cookies OneTrust has as Unknown,
// grouped across websites (one row per cookie and vendor), each with a suggested category, how
// sure the categorizer is and the evidence. A OneTrust admin confirms a category once for every
// website (with a website-by-website override where a cookie truly differs): reviewed, then
// written to OneTrust. "Save without OneTrust" keeps the decision in the app only (for the export);
// "Ask the owner" parks a cookie only the site's owner can explain.
import { Fragment, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Download, Sparkles } from "lucide-react";
import { COOKIE_CATEGORIES } from "../../onetrust/categories";
import type { CookieGroup } from "../../onetrust/decisions";
import { post } from "../shared/api";
import { usePaged } from "../shared/list";
import { FilterBar, PageCheckbox, RowCheckbox, SelectionBar, useSelection } from "../shared/table";
import { Select, Th } from "../shared/ui";
import { clearQuery, useUrlSort, useUrlState } from "../shared/url";
import { useActivity } from "../shell/activity";
import { btn, btnPrimary, cannotChange, OneTrustFrame, otDate, otTime, OutcomePanel, ReviewPanel, sortRows, useOneTrust, useReview } from "./common";

const CONF = {
  high: { label: "High", cls: "bg-[#0aac23]/10 text-[#006c10] ring-[#0aac23]/30" },
  medium: { label: "Medium", cls: "bg-sky-50 text-sky-800 ring-sky-200" },
  low: { label: "Low", cls: "bg-zinc-100 text-zinc-600 ring-zinc-300" },
} as const;
const RANK = { high: 0, medium: 1, low: 2 } as const;
const SOURCE: Record<string, string> = {
  decision: "the OneTrust admin group's decision", onetrust: "the same cookie on other OneTrust websites", override: "the Privacy team's reviewed list",
  catalog: "the known-cookie list", ocd: "the Open Cookie Database", tracker: "the tracker list", setter: "who set it", behaviour: "how it behaves on our sites",
  description: "OneTrust's description", name: "the cookie's name", model: "a model suggestion (needs review)",
};
const STATUS: Record<CookieGroup["status"], { label: string; cls: string }> = {
  open: { label: "To decide", cls: "bg-[#fff4d6] text-[#7a5200] ring-[#e8c46b]" },
  decided: { label: "Decided, not in OneTrust yet", cls: "bg-sky-50 text-sky-800 ring-sky-200" },
  written: { label: "Set in OneTrust", cls: "bg-[#0aac23]/10 text-[#006c10] ring-[#0aac23]/30" },
  "ask-owner": { label: "Asked the owner", cls: "bg-violet-50 text-violet-800 ring-violet-200" },
};
const CAT_NAME: Record<string, string> = Object.fromEntries(COOKIE_CATEGORIES.map((c) => [c.id, c.name]));
const CAT_OPTIONS: [string, string][] = COOKIE_CATEGORIES.map((c) => [c.id, `${c.name} (${c.id})`]);

type Data = { groups: CookieGroup[]; perWebsite: Record<string, { domainName: string; unknown: number; decided: number }>; model?: { enabled: boolean; model: string; asked: number; toAsk: number } };
type Updates = { updates: { cookieName: string; cookieId: string; categoryId: string; websites: { domainId: string; domainName: string }[] }[]; unwritable: { key: string; domainName: string; cookieName: string }[] };

export default function UnknownCookies() {
  const ot = useOneTrust<"groups", CookieGroup>("/api/onetrust/unknown-cookies", "groups");
  const data = ot.data as unknown as Data | null;
  const a = useActivity();
  const [q, setQ] = useUrlState("q");
  const [status, setStatus] = useUrlState("status", "open");
  const [conf, setConf] = useUrlState<"" | "high" | "medium" | "low" | "none">("conf");
  const [flag, setFlag] = useUrlState<"" | "conflict" | "necessary" | "model">("flag");
  const [site, setSite] = useUrlState("website");
  const [vendor, setVendor] = useUrlState("vendor");
  const [sort, setSort] = useUrlSort(["conflict", 1]);
  const [open, setOpen] = useState<string | null>(null);
  /** The category chosen on a row, when it differs from the suggestion. */
  const [choice, setChoice] = useState<Record<string, string>>({});
  /** Website-by-website categories: key → domainId → category. */
  const [overrides, setOverrides] = useState<Record<string, Record<string, string>>>({});
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const sel = useSelection();

  const all = ot.rows ?? [];
  const vendorOf = (g: CookieGroup) => g.vendor ?? (g.domain === "first" ? "First party" : g.domain);
  const websites = useMemo(() => [...new Set(all.flatMap((g) => g.websites.map((w) => w.domainName)))].sort((x, y) => x.localeCompare(y)), [all]);
  const vendors = useMemo(() => [...new Set(all.map(vendorOf))].sort((x, y) => x.localeCompare(y)), [all]);
  const perSite = useMemo(() => new Map(Object.values(data?.perWebsite ?? {}).map((p) => [p.domainName, p.unknown])), [data]);
  const ql = q.trim().toLowerCase();
  const shown = sortRows(all.filter((g) => {
    const c = g.categorization;
    if (ql && ![g.name, ...g.hosts, vendorOf(g), ...g.websites.map((w) => w.domainName), c.categoryName ?? ""].some((x) => x.toLowerCase().includes(ql))) return false;
    if (status && g.status !== status) return false;
    if (conf && (conf === "none" ? !!c.categoryId : c.confidence !== conf)) return false;
    if (flag === "conflict" && !c.conflict) return false;
    if (flag === "necessary" && !c.mayBeNecessary) return false;
    if (flag === "model" && !c.votes.some((v) => v.source === "model")) return false;
    if (site && !g.websites.some((w) => w.domainName === site)) return false;
    if (vendor && vendorOf(g) !== vendor) return false;
    return true;
  }), sort, (g, k) =>
    k === "name" ? g.name : k === "vendor" ? vendorOf(g) : k === "websites" ? -g.websites.length : k === "found" ? otTime(g.discoveredAt) || null
      : k === "suggested" ? g.categorization.categoryName ?? null : k === "conf" ? (g.categorization.confidence ? RANK[g.categorization.confidence] : null)
      : k === "conflict" ? (g.categorization.conflict ? 0 : 10) + (g.categorization.confidence ? RANK[g.categorization.confidence] : 3) : null);
  const pg = usePaged(shown, "ot-cookie-groups", `${q}|${status}|${conf}|${flag}|${site}|${vendor}|${sort.join()}`);
  const byKey = useMemo(() => new Map(all.map((g) => [g.key, g])), [all]);
  const picked = sel.ids.map((k) => byKey.get(k)).filter((g): g is CookieGroup => !!g);
  const categoryOf = (g: CookieGroup) => choice[g.key] ?? g.decision?.categoryId ?? g.categorization.categoryId ?? "";
  const noCategory = picked.filter((g) => !categoryOf(g));
  const items = picked.map((g) => ({ key: g.key, categoryId: categoryOf(g), ...(overrides[g.key] && Object.keys(overrides[g.key]).length ? { overrides: overrides[g.key] } : {}) }));

  const rv = useReview<Updates>("/api/onetrust/cookies/categorize", "categorize", { items });
  // Once the change is done its rows leave this view: let go of them, so the next action is only on what you pick.
  const doneJob = rv.job?.state === "done" ? rv.job.id : null;
  useEffect(() => { if (doneJob) sel.clear(); }, [doneJob]);
  const why = cannotChange(ot.status);
  const counts = (s: CookieGroup["status"]) => all.filter((g) => g.status === s).length;
  const filtering = !!(q || conf || flag || site || vendor || status !== "open");
  const updates = rv.review?.requests as unknown as Updates | undefined;

  const record = async (path: string, body: object, done: string) => {
    setMsg(null);
    try { await post(path, body); setMsg({ ok: true, text: done }); sel.clear(); ot.reload(); }
    catch (e: any) { setMsg({ ok: false, text: String(e.message) }); }
  };
  const suggest = async () => {
    setMsg(null);
    try { await post("/api/onetrust/cookies/suggest", {}); a.refresh(); setMsg({ ok: true, text: "Asking the model. Its suggestions appear here when the job finishes." }); }
    catch (e: any) { setMsg({ ok: false, text: String(e.message) }); }
  };

  return (
    <OneTrustFrame title="Unknown cookies" noun="cookies" part="cookies" ot={ot}
      lede="Cookies OneTrust has as Unknown, one row per cookie and vendor across every website, with a suggested category, how sure it is, and the evidence. Confirm a category once and it is set on every website in OneTrust (change it for one website where the cookie truly differs). A new website's banner is published only once its cookies are categorized.">
      {data && <>
        <p className="mb-3 text-sm text-zinc-600" data-testid="cookies-summary">
          {all.length} unknown cookies on {websites.length} websites · {counts("open")} to decide · {counts("decided")} decided, not in OneTrust yet · {counts("written")} set in OneTrust · {counts("ask-owner")} asked the owner
        </p>
        <div className="mb-3 flex flex-wrap items-center gap-3 text-xs">
          <a className={`${btn} inline-flex items-center gap-1`} href="/api/onetrust/cookies/export.csv"><Download size={12} aria-hidden /> Export decisions (CSV)</a>
          {data.model?.enabled
            ? <button type="button" className={`${btn} inline-flex items-center gap-1`} onClick={suggest} disabled={ot.busy || !data.model.toAsk || !ot.status?.canRefresh}
              title={!data.model.toAsk ? "No open cookie is left at low or no confidence that the model hasn't been asked about." : `Asks ${data.model.model} about ${data.model.toAsk} cookie(s). Its answer is one more weak vote, always marked "needs review".`}>
              <Sparkles size={12} aria-hidden /> Ask the model ({data.model.toAsk})</button>
            : <span className="text-zinc-500" title="Set COOKIE_MODEL=bedrock (and give the app Bedrock access) to switch them on.">Model suggestions are off.</span>}
          {msg && <span className={msg.ok ? "text-[#006c10]" : "text-[#a12324]"} role="status" data-testid="cookies-message">{msg.text}</span>}
        </div>
        <FilterBar q={q} setQ={setQ} placeholder="Search cookie, host, vendor, website, category" filtering={filtering} onClear={clearQuery}>
          <Select label="Status" value={status} onChange={setStatus} options={[["open", "To decide"], ["decided", "Decided, not in OneTrust yet"], ["written", "Set in OneTrust"], ["ask-owner", "Asked the owner"], ["", "Any"]]} />
          <Select label="Confidence" value={conf} onChange={(v) => setConf(v as typeof conf)} options={[["", "Any"], ["high", "High"], ["medium", "Medium"], ["low", "Low"], ["none", "No suggestion"]]} />
          <Select label="Show" value={flag} onChange={(v) => setFlag(v as typeof flag)} options={[["", "All"], ["conflict", "Sources disagree"], ["necessary", "May be Strictly Necessary"], ["model", "Model suggested"]]} />
          <Select label="Website" value={site} onChange={setSite} options={[["", "All"], ...websites.map((s) => [s, `${s} (${perSite.get(s) ?? 0})`] as [string, string])]} />
          <Select label="Vendor" value={vendor} onChange={setVendor} options={[["", "All"], ...vendors.map((v) => [v, v] as [string, string])]} />
        </FilterBar>
        <SelectionBar sel={sel}>
          <button type="button" className={btnPrimary} disabled={!!why || !!noCategory.length || rv.sending} title={why || (noCategory.length ? `Choose a category for ${noCategory.map((g) => g.name).join(", ")}` : undefined)} onClick={rv.start}>Review categories</button>
          <button type="button" className={btn} disabled={!!why || !!noCategory.length} title={why || "Keeps the decision in the app only; nothing is sent to OneTrust"} onClick={() => record("/api/onetrust/cookies/decisions", { items }, `Saved ${items.length} decision(s) in the app. Nothing was sent to OneTrust.`)}>Save without OneTrust</button>
          <button type="button" className={btn} disabled={!!why} title={why || "Only the site's owner can say what it is for"} onClick={() => record("/api/onetrust/cookies/decisions", { items: picked.map((g) => ({ key: g.key, status: "ask-owner" })) }, `Marked ${picked.length} cookie(s): ask the owner.`)}>Ask the owner</button>
          {picked.some((g) => g.decision) && <button type="button" className={btn} disabled={!!why} title={why || undefined} onClick={() => record("/api/onetrust/cookies/reopen", { keys: picked.filter((g) => g.decision).map((g) => g.key) }, "Reopened.")}>Reopen</button>}
        </SelectionBar>
        {rv.error && <p className="mb-2 text-sm text-[#a12324]">{rv.error}</p>}
        <div id={pg.anchor} className="overflow-x-auto">
          {pg.pager}
          <table className="w-full text-sm">
            <thead className="border-b border-zinc-200 bg-zinc-50"><tr>
              <PageCheckbox sel={sel} rowIds={pg.pageItems.map((g) => g.key)} />
              <th className="w-6" />
              <Th label="Cookie" k="name" sort={sort} setSort={setSort} />
              <Th label="Vendor" k="vendor" sort={sort} setSort={setSort} />
              <Th label="Websites" k="websites" sort={sort} setSort={setSort} />
              <Th label="Suggested category" k="suggested" sort={sort} setSort={setSort} />
              <Th label="Confidence" k="conf" sort={sort} setSort={setSort} />
              <th className="px-3 py-2 text-left text-xs font-semibold text-zinc-600">Status</th>
              <th className="px-3 py-2 text-left text-xs font-semibold text-zinc-600">Why</th>
            </tr></thead>
            <tbody>
              {pg.pageItems.map((g) => {
                const c = g.categorization;
                const isOpen = open === g.key;
                return (
                  <Fragment key={g.key}>
                    <tr className={`border-b border-zinc-100 align-top ${sel.has(g.key) ? "bg-sky-50/50" : ""}`} data-testid="cookie-row">
                      <RowCheckbox sel={sel} id={g.key} label={`${g.name} (${vendorOf(g)})`} />
                      <td className="py-2"><button type="button" aria-label={`${isOpen ? "Hide" : "Show"} evidence for ${g.name}`} aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : g.key)} className="text-zinc-500">{isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button></td>
                      <td className="px-3 py-2"><div className="font-mono text-xs font-medium">{g.name}</div><div className="text-[11px] text-zinc-500">{g.hosts.slice(0, 2).join(", ")}{g.hosts.length > 2 ? ` +${g.hosts.length - 2}` : ""}</div></td>
                      <td className="px-3 py-2 text-xs">{vendorOf(g)}</td>
                      <td className="px-3 py-2 text-xs" title={g.websites.map((w) => w.domainName).join(", ")}>{g.websites.length === 1 ? g.websites[0].domainName : `${g.websites.length} websites`}</td>
                      <td className="px-3 py-2 text-xs">
                        <select aria-label={`Category for ${g.name}`} className="rounded border border-zinc-300 bg-white px-1 py-0.5 text-xs" value={categoryOf(g)} onChange={(e) => setChoice((x) => ({ ...x, [g.key]: e.target.value }))}>
                          <option value="">Choose…</option>
                          {CAT_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                        </select>
                        {c.categoryId && categoryOf(g) !== c.categoryId && <div className="mt-0.5 text-[11px] text-zinc-500">Suggested: {CAT_NAME[c.categoryId]}</div>}
                        {c.mayBeNecessary && <div className="mt-0.5 text-[11px] text-[#7a5200]">May be Strictly Necessary: check</div>}
                      </td>
                      <td className="px-3 py-2">{c.confidence ? <span className={`rounded-full px-2 py-0.5 text-[11px] ring-1 ${CONF[c.confidence].cls}`}>{CONF[c.confidence].label}</span> : <span className="text-[11px] text-[#7a5200]">Needs a manual review</span>}{c.needsReview && <div className="mt-0.5 text-[11px] text-zinc-500">model only</div>}</td>
                      <td className="px-3 py-2"><span className={`rounded-full px-2 py-0.5 text-[11px] ring-1 whitespace-nowrap ${STATUS[g.status].cls}`}>{STATUS[g.status].label}</span>{g.decision && <div className="mt-0.5 text-[11px] text-zinc-500">{g.decision.by}, {otDate(g.decision.at)}</div>}</td>
                      <td className="max-w-sm px-3 py-2 text-[11px] text-zinc-600">
                        {c.conflict && <div className="font-medium text-[#a12324]">Sources disagree: {c.conflict}</div>}
                        {c.reason}
                        {c.source && <div className="text-zinc-500">From {SOURCE[c.source] ?? c.source}</div>}
                      </td>
                    </tr>
                    {isOpen && <tr className="border-b border-zinc-100 bg-zinc-50/60" data-testid="cookie-evidence">
                      <td colSpan={9} className="px-6 py-3 text-xs">
                        {g.description && <p className="mb-2"><span className="text-zinc-500">OneTrust's description:</span> {g.description}</p>}
                        <h4 className="font-semibold">Evidence</h4>
                        <ul className="mt-1 space-y-0.5">
                          {c.votes.length ? c.votes.map((v, i) => <li key={i}><span className="text-zinc-500">{SOURCE[v.source] ?? v.source}</span> · {v.against ? "against" : "for"} {CAT_NAME[v.categoryId] ?? v.categoryId} · {v.strength} · {v.reason}</li>) : <li className="text-zinc-500">No source knows this cookie.</li>}
                        </ul>
                        <h4 className="mt-3 font-semibold">Websites</h4>
                        <table className="mt-1 text-xs"><tbody>
                          {g.websites.map((w) => <tr key={`${w.domainId}|${w.host}`}>
                            <td className="pr-4">{w.domainName}</td>
                            <td className="pr-4 text-zinc-500">{w.host}</td>
                            <td className="pr-4">
                              {w.domainId && <select aria-label={`Category for ${g.name} on ${w.domainName}`} className="rounded border border-zinc-300 bg-white px-1 py-0.5 text-xs"
                                value={overrides[g.key]?.[w.domainId] ?? w.override ?? ""}
                                onChange={(e) => setOverrides((x) => { const o = { ...(x[g.key] ?? {}) }; if (e.target.value) o[w.domainId!] = e.target.value; else delete o[w.domainId!]; return { ...x, [g.key]: o }; })}>
                                <option value="">Same as the others</option>
                                {CAT_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                              </select>}
                            </td>
                            <td className="text-zinc-500">{w.written ? (w.written.ok ? `Set in OneTrust ${otDate(w.written.at)}` : `Not set: ${w.written.message}`) : ""}</td>
                          </tr>)}
                        </tbody></table>
                      </td>
                    </tr>}
                  </Fragment>
                );
              })}
              {!pg.pageItems.length && <tr><td colSpan={9} className="px-3 py-6 text-center text-sm text-zinc-500">{all.length ? "No cookies match." : "No unknown cookies loaded."}</td></tr>}
            </tbody>
          </table>
          {pg.pager}
        </div>
        <ReviewPanel title="Cookie categories" rv={rv} status={ot.status} applyLabel={`Set ${items.length} cookie categor${items.length === 1 ? "y" : "ies"} in OneTrust`}
          facts={[["Cookies", items.length], ["Changes in OneTrust", updates?.updates.length ?? 0], ["Cannot be written", updates?.unwritable.length ?? 0]]}
          note="Each decision is saved in the app first, then each cookie's category is set in OneTrust on every website it was found on. Cookies OneTrust gave no id for stay decided in the app and are listed in the export. Publish the websites' scripts afterwards (Script publishing shows which).">
          <table className="w-full text-xs">
            <thead className="bg-zinc-50"><tr><th className="px-2 py-1 text-left">Cookie</th><th className="px-2 py-1 text-left">Category</th><th className="px-2 py-1 text-left">Websites</th></tr></thead>
            <tbody>
              {updates?.updates.map((u, i) => <tr key={i} className="border-t border-zinc-100" data-testid="review-row"><td className="px-2 py-1 font-mono">{u.cookieName}</td><td className="px-2 py-1">{CAT_NAME[u.categoryId] ?? u.categoryId}</td><td className="px-2 py-1">{u.websites.map((w) => w.domainName).join(", ")}</td></tr>)}
              {updates?.unwritable.map((u, i) => <tr key={`u${i}`} className="border-t border-zinc-100 text-[#7a5200]"><td className="px-2 py-1 font-mono">{u.cookieName}</td><td className="px-2 py-1" colSpan={2}>{u.domainName}: no OneTrust cookie id, decided in the app only</td></tr>)}
            </tbody>
          </table>
        </ReviewPanel>
        <OutcomePanel rv={rv as never} title="Cookie categories set" done={(ok, total) => `${ok} of ${total} set in OneTrust.`} />
      </>}
    </OneTrustFrame>
  );
}
