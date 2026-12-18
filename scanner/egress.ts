import { SETTINGS } from "./config";
import type { EgressInfo, Jurisdiction } from "./types";

const US_STATES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT",
  delaware: "DE", "district of columbia": "DC", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID", illinois: "IL",
  indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
  massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT",
  nebraska: "NE", nevada: "NV", "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY",
  "north carolina": "NC", "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA",
  "rhode island": "RI", "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT",
  vermont: "VT", virginia: "VA", washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY",
};

function regionCode(country?: string, region?: string): string | undefined {
  if (!region) return undefined;
  const r = region.trim();
  if (country === "US") {
    if (/^[A-Z]{2}$/.test(r)) return r;
    return US_STATES[r.toLowerCase()];
  }
  return r;
}

/** Parse a JSON or JSONP (`jsonFeed({...})`) body. */
export function parseJsonish(text: string): any {
  const t = text.trim();
  try { return JSON.parse(t); } catch { /* fall through */ }
  const m = t.match(/^[\w$.]+\(\s*([\s\S]*)\)\s*;?\s*$/);
  if (m) return JSON.parse(m[1]);
  throw new Error("Not JSON or JSONP");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * This machine's public IP, from a plain-text echo service: no geolocation and no rate limit,
 * so it is cheap to ask often. Used to tell whether a verified location can still be trusted.
 */
export async function publicIp(): Promise<string | undefined> {
  if (!SETTINGS.ipEchoUrl) return undefined;
  try {
    const res = await fetch(SETTINGS.ipEchoUrl, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return undefined;
    const t = (await res.text()).trim();
    return /^[0-9a-f.:]{3,45}$/i.test(t) ? t : undefined;
  } catch { return undefined; }
}

/** One geolocation service, with retries for timeouts, rate limits and server errors. */
async function lookup(svc: { name: string; url: string }) {
  let last = "", status: number | undefined, attempt = 0;
  const t0 = Date.now();
  const done = () => ({ attempts: attempt, ms: Date.now() - t0, status });
  for (attempt = 1; attempt <= SETTINGS.egressAttempts; attempt++) {
    if (attempt > 1) await sleep(SETTINGS.egressRetryMs * (attempt - 1));
    try {
      const res = await fetch(svc.url, { signal: AbortSignal.timeout(10_000), headers: { accept: "application/json, */*" } });
      status = res.status;
      const text = await res.text();
      if (!res.ok) {
        let title = "";
        try { const b = parseJsonish(text); title = b?.error?.title || b?.error?.message || b?.message || (typeof b?.error === "string" ? b.error : ""); } catch { /* not JSON */ }
        last = `HTTP ${res.status}${res.status === 429 ? " (rate limited)" : ""}${title ? `: ${String(title).slice(0, 80)}` : ""}`;
        if (res.status === 429 || res.status >= 500) continue;
        break;
      }
      const body = parseJsonish(text);
      const country = String(body.country || body.countryCode || body.country_code || "").toUpperCase() || undefined;
      const region = body.state || body.region || body.regionName || body.region_code || undefined;
      if (!country) { last = "no country in the answer"; break; }
      return { name: svc.name, ok: true, country, region: regionCode(country, region) ?? region, raw: body, ip: body.ip || body.query, city: body.city, ...done() };
    } catch (e: any) {
      status = undefined;
      last = e?.name === "TimeoutError" ? "timed out after 10 s" : `${String(e?.message || e)}${e?.cause?.code ? ` (${e.cause.code})` : ""}`;
    }
  }
  attempt = Math.min(attempt, SETTINGS.egressAttempts);
  return { name: svc.name, ok: false, error: last + (attempt > 1 ? ` (${attempt} tries)` : ""), ...done() };
}

/** Look up this machine's public location with each configured service. */
export async function checkEgress(): Promise<EgressInfo> {
  const [echoIp, ...found] = await Promise.all([publicIp(), ...SETTINGS.egressServices.map(lookup)]);
  const sources: EgressInfo["sources"] = found.map(({ ip: _ip, city: _city, ...s }: any) => s);
  const first = found.find((s) => s.ok) as { country?: string; region?: string } | undefined;
  return {
    ip: found.map((s: any) => s.ip).find(Boolean),
    echoIp,
    city: found.map((s: any) => s.city).find(Boolean),
    country: first?.country,
    region: first?.region,
    regionCode: first?.region,
    sources,
    checkedAt: new Date().toISOString(),
  };
}

export interface LocationCheck { egress: EgressInfo; verdict: EgressVerdict; reused: boolean }

/**
 * The location check that scans run before they start and every SETTINGS.egressRecheckEvery
 * sites. `previous` is the last check that passed for this jurisdiction, if any.
 * - While the public IP is unchanged and the last full lookup is recent, the verified location
 *   is reused: the same address is in the same place, and the geolocation services, which rate
 *   limit, are not asked again.
 * - If the services can't be reached but the IP is unchanged, the verified location is kept.
 * - A changed IP, or a service that says another place, is checked in full and can fail.
 */
export async function locationCheck(j: Jurisdiction, previous?: EgressInfo, deps: { lookup?: () => Promise<EgressInfo>; ip?: () => Promise<string | undefined> } = {}): Promise<LocationCheck> {
  const ipNow = previous?.echoIp ? await (deps.ip ?? publicIp)() : undefined;
  const sameIp = !!ipNow && ipNow === previous?.echoIp;
  const fullAt = previous && Date.parse(previous.reusedFrom ?? previous.checkedAt);
  const reuse = (why: string): LocationCheck => {
    const v = verifyEgress(previous!, j);
    return { egress: { ...previous!, checkedAt: new Date().toISOString(), reusedFrom: previous!.reusedFrom ?? previous!.checkedAt }, verdict: { ok: v.ok, reason: `${v.reason} (${why})` }, reused: true };
  };
  if (sameIp && fullAt && Date.now() - fullAt < SETTINGS.egressReuseMinutes * 60_000) {
    return reuse(`public IP unchanged since the lookup at ${new Date(fullAt).toISOString().slice(11, 16)} UTC`);
  }
  const egress = await (deps.lookup ?? checkEgress)();
  const verdict = verifyEgress(egress, j);
  if (!verdict.ok && sameIp && !egress.sources.some((s) => s.ok)) {
    return reuse(`the location services can't be reached, but the public IP is unchanged: ${verdict.reason}`);
  }
  return { egress, verdict, reused: false };
}

export interface EgressVerdict { ok: boolean; reason: string }

/** Does the egress match what the pass expects? All reachable services must agree. */
export function verifyEgress(e: EgressInfo, j: Jurisdiction): EgressVerdict {
  const ok = e.sources.filter((s) => s.ok);
  if (ok.length === 0) {
    return { ok: false, reason: `Could not determine location (${e.sources.map((s) => `${s.name}: ${s.error || "no country"}`).join("; ")})` };
  }
  const want = (j.geo.countries?.length ? `one of ${j.geo.countries.join("/")}` : j.geo.country + (j.geo.state ? `-${j.geo.state}` : ""))
    + (j.geo.notStates?.length ? ` (not ${j.geo.notStates.join("/")})` : "");
  for (const s of ok) {
    const countryOk = j.geo.countries?.length ? j.geo.countries.includes(s.country!) : s.country === j.geo.country;
    const region = (regionCode(s.country, s.region) ?? s.region ?? "").toUpperCase();
    const stateOk = (!j.geo.state || region === j.geo.state) && !(j.geo.notStates ?? []).includes(region);
    if (!countryOk || !stateOk) {
      return { ok: false, reason: `${s.name} says ${s.country}${s.region ? "-" + s.region : ""}; this pass needs ${want}` };
    }
  }
  return { ok: true, reason: `Location ${ok.map((s) => `${s.name}=${s.country}${s.region ? "-" + s.region : ""}`).join(", ")} matches ${j.id}` };
}
