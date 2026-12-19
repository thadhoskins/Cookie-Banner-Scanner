// OneTrust › Unknown cookies: cookies OneTrust found but hasn't categorized, with a suggested
// category and why. Read-only: categorize them in OneTrust. A new website is published only once
// its cookies are categorized.
import type { UnknownCookieRow } from "../../onetrust/cookies";
import { usePaged } from "../shared/list";
import { FilterBar } from "../shared/table";
import { Select, Th } from "../shared/ui";
import { clearQuery, useUrlSort, useUrlState } from "../shared/url";
import { OneTrustFrame, otDate, otTime, sortRows, useOneTrust } from "./common";

const CONF = {
  high: { label: "High", cls: "bg-[#0aac23]/10 text-[#006c10] ring-[#0aac23]/30" },
  medium: { label: "Medium", cls: "bg-sky-50 text-sky-800 ring-sky-200" },
  low: { label: "Low", cls: "bg-zinc-100 text-zinc-600 ring-zinc-300" },
} as const;
const SOURCE: Record<string, string> = { "onetrust-similar": "a similar cookie in OneTrust", "known-catalog": "the known-cookie list", description: "OneTrust's description", "name-pattern": "the cookie's name" };
const RANK = { high: 0, medium: 1, low: 2 } as const;

export default function UnknownCookies() {
  const ot = useOneTrust<"cookies", UnknownCookieRow>("/api/onetrust/unknown-cookies", "cookies");
  const [q, setQ] = useUrlState("q");
  const [conf, setConf] = useUrlState<"" | "high" | "medium" | "low" | "none">("conf");
  const [site, setSite] = useUrlState("website");
  const [sort, setSort] = useUrlSort(["name", 1]);

  const all = ot.rows ?? [];
  const sites = [...new Set(all.map((c) => c.domainName).filter(Boolean))].sort((x, y) => x.localeCompare(y));
  const ql = q.trim().toLowerCase();
  const shown = sortRows(all.filter((c) =>
    (!ql || [c.cookieName, c.host, c.domainName, c.currentCategory, c.suggestedCategoryName ?? ""].some((x) => x.toLowerCase().includes(ql)))
    && (!site || c.domainName === site)
    && (!conf || (conf === "none" ? !c.suggestedCategoryId : c.suggestionConfidence === conf))), sort, (c, k) =>
    k === "name" ? c.cookieName : k === "site" ? c.domainName : k === "found" ? otTime(c.discoveredAt) || null
      : k === "current" ? c.currentCategory : k === "suggested" ? c.suggestedCategoryName ?? null : k === "conf" ? (c.suggestionConfidence ? RANK[c.suggestionConfidence] : null) : null);
  const pg = usePaged(shown, "ot-cookies", `${q}|${conf}|${site}|${sort.join()}`);
  const suggested = all.filter((c) => c.suggestedCategoryId).length;
  const filtering = !!(q || conf || site);

  return (
    <OneTrustFrame title="Unknown cookies" noun="cookies" part="cookies" ot={ot}
      lede="Cookies OneTrust found on a website but hasn't put in a category, with a suggested category and why. Categorize them in OneTrust; a new website's banner is published only once its cookies are categorized.">
      {ot.rows && <>
        <p className="mb-3 text-sm text-zinc-600" data-testid="cookies-summary">{all.length} unknown cookies · {suggested} with a suggested category · {all.length - suggested} need a manual review</p>
        <FilterBar q={q} setQ={setQ} placeholder="Search cookie, host, website, category" filtering={filtering} onClear={clearQuery}>
          <Select label="Suggestion" value={conf} onChange={(v) => setConf(v as typeof conf)} options={[["", "Any"], ["high", "High confidence"], ["medium", "Medium confidence"], ["low", "Low confidence"], ["none", "No suggestion"]]} />
          <Select label="Website" value={site} onChange={setSite} options={[["", "All"], ...sites.map((s) => [s, s] as [string, string])]} />
        </FilterBar>
        <div id={pg.anchor} className="overflow-x-auto">
          {pg.pager}
          <table className="w-full text-sm">
            <thead className="border-b border-zinc-200 bg-zinc-50"><tr>
              <Th label="Cookie" k="name" sort={sort} setSort={setSort} />
              <Th label="Website" k="site" sort={sort} setSort={setSort} />
              <Th label="Found" k="found" sort={sort} setSort={setSort} />
              <Th label="Now" k="current" sort={sort} setSort={setSort} />
              <Th label="Suggested category" k="suggested" sort={sort} setSort={setSort} />
              <Th label="Confidence" k="conf" sort={sort} setSort={setSort} />
              <th className="px-3 py-2 text-left text-xs font-semibold text-zinc-600">Why</th>
            </tr></thead>
            <tbody>
              {pg.pageItems.map((c, i) => (
                <tr key={`${c.cookieId ?? c.cookieName}|${c.host}|${c.domainName}|${i}`} className="border-b border-zinc-100 align-top" data-testid="cookie-row">
                  <td className="px-3 py-2"><div className="font-mono text-xs font-medium">{c.cookieName}</div><div className="text-[11px] text-zinc-500">{c.host}</div></td>
                  <td className="px-3 py-2 text-xs">{c.domainName}</td>
                  <td className="px-3 py-2 text-xs whitespace-nowrap">{otDate(c.discoveredAt)}</td>
                  <td className="px-3 py-2 text-xs">{c.currentCategory || "Unknown"}</td>
                  <td className="px-3 py-2 text-xs">{c.suggestedCategoryName ? <>{c.suggestedCategoryName} <span className="text-zinc-400">{c.suggestedCategoryId}</span></> : <span className="text-[#7a5200]">Needs a manual review</span>}</td>
                  <td className="px-3 py-2">{c.suggestionConfidence ? <span className={`rounded-full px-2 py-0.5 text-[11px] ring-1 ${CONF[c.suggestionConfidence].cls}`}>{CONF[c.suggestionConfidence].label}</span> : "—"}</td>
                  <td className="max-w-sm px-3 py-2 text-[11px] text-zinc-600">
                    {c.suggestionReason}
                    {c.suggestionSource && <div className="text-zinc-500">From {SOURCE[c.suggestionSource] ?? c.suggestionSource}</div>}
                    {c.description && <div className="text-zinc-500">OneTrust: {c.description}</div>}
                  </td>
                </tr>
              ))}
              {!pg.pageItems.length && <tr><td colSpan={7} className="px-3 py-6 text-center text-sm text-zinc-500">{all.length ? "No cookies match." : "No unknown cookies loaded."}</td></tr>}
            </tbody>
          </table>
          {pg.pager}
        </div>
      </>}
    </OneTrustFrame>
  );
}
