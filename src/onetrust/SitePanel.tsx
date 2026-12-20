// A site's OneTrust side, on its page (docs/MERGE-PLAN.md §3.5): which OneTrust website it is
// matched to and how, its script and scan schedule, unknown cookies, onboarding and the script
// tag. A OneTrust admin can correct the match: another website, "no OneTrust website", or back
// to the automatic match.
import { useState } from "react";
import type { Website } from "../../onetrust/client";
import type { Onboarding } from "../../onetrust/onboarding";
import { post, useLoad } from "../shared/api";
import type { SiteOneTrustT } from "../shared/types";
import { Card } from "../shared/ui";
import { btn, cannotChange, otDate, type OtStatus } from "./common";

export function OneTrustPanel({ siteId, host, ot, onChange }: { siteId: string; host: string; ot?: SiteOneTrustT; onChange: () => void }) {
  const status = useLoad<OtStatus>("/api/onetrust/status");
  const ob = useLoad<{ onboarding: Onboarding[] }>("/api/onetrust/onboarding");
  const [editing, setEditing] = useState(false);
  const sites = useLoad<{ websites: Website[] }>(editing ? "/api/onetrust/websites" : null);
  const [pick, setPick] = useState("");
  const [error, setError] = useState<string | null>(null);
  if (!status.data?.configured && !ot?.link) return null;
  const why = cannotChange(status.data);
  const o = ob.data?.onboarding.find((x) => x.siteId === siteId);
  const own = ot?.link && ot.link.by !== "domain";
  const save = async (body: object) => {
    setError(null);
    try { await post("/api/onetrust/links", { siteId, ...body }); setEditing(false); onChange(); }
    catch (e: any) { setError(String(e.message)); }
  };
  return (
    <Card title="OneTrust">
      <dl className="grid grid-cols-[11rem_1fr] gap-x-3 gap-y-1 text-sm" data-testid="site-onetrust">
        <dt className="text-zinc-500">Website</dt>
        <dd>{ot?.link ? <>{ot.link.domainName} <span className="text-xs text-zinc-500">({ot.link.byLabel}{own ? "" : ": not this host's own"})</span></> : "None"}
          {ot?.removedFromOneTrust && <div className="text-xs text-[#a12324]">The matched website is no longer in OneTrust.</div>}
          {ot?.sharedWith?.length ? <div className="text-xs text-zinc-500">Shared with {ot.sharedWith.map((id, i) => <span key={id}>{i ? ", " : ""}<a className="text-sky-700" href={`#/site/${id}`}>{id}</a></span>)}</div> : null}
          {ot?.scriptMismatch && <div className="text-xs text-[#a12324]">The page loads OneTrust script {ot.scriptMismatch.scriptId}{ot.scriptMismatch.scriptWebsite ? ` (${ot.scriptMismatch.scriptWebsite}'s)` : ""}.</div>}
        </dd>
        {ot?.script && <><dt className="text-zinc-500">Script</dt><dd>{ot.script.label}{ot.script.needsPublish && <span className="ml-2 text-xs text-[#7a5200]">{ot.script.reason}</span>}</dd></>}
        {ot?.schedule && <><dt className="text-zinc-500">OneTrust scans</dt><dd>{ot.schedule.monthly ? "Monthly" : "Not monthly"} · next {otDate(ot.schedule.next)} · last {otDate(ot.schedule.lastScanned)}</dd></>}
        {ot?.link && <><dt className="text-zinc-500">Unknown cookies</dt><dd>{ot.unknownCookies ?? 0}{!!ot.unknownCookies && <> · <a className="text-sky-700" href={`#/onetrust/cookies?website=${encodeURIComponent(ot.link.domainName)}`}>categorize</a></>}</dd></>}
        {ot?.newState && <><dt className="text-zinc-500">Added from OneTrust</dt><dd>{ot.newState === "checking" ? "Checked every other day until it is found online (dead after 3 failures)" : "Found online; scanned with the next pass"}</dd></>}
        {o && <><dt className="text-zinc-500">Onboarding</dt><dd>{o.state}{o.error && <span className="ml-2 text-xs text-[#a12324]">{o.error}</span>}
          {o.scriptTag && <pre className="mt-1 max-w-full overflow-x-auto rounded bg-zinc-100 p-2 text-[11px]" data-testid="script-tag">{o.scriptTag}</pre>}</dd></>}
        {!own && !o && <><dt className="text-zinc-500">Onboard</dt><dd><a className="text-sky-700" href={`#/onetrust/coverage?q=${encodeURIComponent(host)}`}>Onboard from Coverage and onboarding</a></dd></>}
      </dl>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
        {!editing ? <button type="button" className={btn} disabled={!!why} title={why || undefined} onClick={() => setEditing(true)}>Correct the match</button> : <>
          <select aria-label="OneTrust website" className="rounded border border-zinc-300 bg-white px-1 py-0.5 text-sm" value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">Choose a website…</option>
            {(sites.data?.websites ?? []).slice().sort((x, y) => x.domainName.localeCompare(y.domainName)).map((w) => <option key={w.domainId} value={w.domainId}>{w.domainName}</option>)}
          </select>
          <button type="button" className={btn} disabled={!pick} onClick={() => save({ domainId: pick })}>Match</button>
          <button type="button" className={btn} onClick={() => save({ domainId: null })}>No OneTrust website</button>
          <button type="button" className={btn} onClick={() => save({ clear: true })}>Back to the automatic match</button>
          <button type="button" className={btn} onClick={() => setEditing(false)}>Cancel</button>
        </>}
        {error && <span className="text-[#a12324]">{error}</span>}
      </div>
    </Card>
  );
}
