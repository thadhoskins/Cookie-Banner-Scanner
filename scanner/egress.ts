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

/** Look up this machine's public location with each configured service. */
export async function checkEgress(): Promise<EgressInfo> {
  const sources: EgressInfo["sources"] = [];
  let ip: string | undefined; let city: string | undefined;
  for (const svc of SETTINGS.egressServices) {
    try {
      const res = await fetch(svc.url, { signal: AbortSignal.timeout(10_000), headers: { accept: "application/json, */*" } });
      const body = parseJsonish(await res.text());
      const country = String(body.country || body.countryCode || body.country_code || "").toUpperCase() || undefined;
      const region = body.state || body.region || body.regionName || body.region_code || undefined;
      ip = ip || body.ip || body.query;
      city = city || body.city;
      sources.push({ name: svc.name, ok: !!country, country, region: regionCode(country, region) ?? region, raw: body });
    } catch (e: any) {
      sources.push({ name: svc.name, ok: false, error: String(e?.message || e) });
    }
  }
  const ok = sources.filter((s) => s.ok);
  const first = ok[0];
  return {
    ip, city,
    country: first?.country,
    region: first?.region,
    regionCode: first?.region,
    sources,
    checkedAt: new Date().toISOString(),
  };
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
