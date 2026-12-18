// The location check: retries, rate limits, and reusing a verified location while the public IP
// is unchanged (so the geolocation services, which rate limit, aren't asked every 50 sites).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

// A fake OneTrust geolocation service, a fake ipinfo and a fake IP echo, each switchable.
const state = { ip: "203.0.113.7", ot: "DE" as string | null, ipinfo: "DE" as string | null, otFails: 0, ipinfo429: false, calls: { ot: 0, ipinfo: 0, echo: 0 } };
const srv = http.createServer((req, res) => {
  if (req.url === "/echo") { state.calls.echo++; res.end(`${state.ip}\n`); return; }
  if (req.url === "/ot") {
    state.calls.ot++;
    if (state.otFails > 0) { state.otFails--; res.writeHead(503); res.end("busy"); return; }
    if (!state.ot) { req.socket.destroy(); return; }
    res.end(`jsonFeed({"country":"${state.ot}","state":"HE"})`); return;
  }
  if (req.url === "/ipinfo") {
    state.calls.ipinfo++;
    if (state.ipinfo429) { res.writeHead(429, { "content-type": "application/json" }); res.end(JSON.stringify({ status: 429, error: { title: "Rate limit exceeded" } })); return; }
    if (!state.ipinfo) { req.socket.destroy(); return; }
    res.end(JSON.stringify({ ip: state.ip, country: state.ipinfo, region: "Hesse", city: "Frankfurt" })); return;
  }
  res.writeHead(404); res.end();
});
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
process.env.EGRESS_SERVICES = `onetrust=${base}/ot,ipinfo=${base}/ipinfo`;
process.env.IP_ECHO_URL = `${base}/echo`;
process.env.EGRESS_RETRY_MS = "10";
const { checkEgress, locationCheck } = await import("../scanner/egress");
const { jurisdiction } = await import("../scanner/config");
after(() => srv.close());
const EU = jurisdiction("EU");
const reset = (over: Partial<typeof state> = {}) => Object.assign(state, { ip: "203.0.113.7", ot: "DE", ipinfo: "DE", otFails: 0, ipinfo429: false, calls: { ot: 0, ipinfo: 0, echo: 0 } }, over);

test("a service that is briefly busy is tried again; a rate limit is reported as one", async () => {
  reset({ otFails: 2, ipinfo429: true });
  const e = await checkEgress();
  assert.equal(state.calls.ot, 3, "two 503s, then an answer");
  assert.equal(e.sources[0].ok, true);
  assert.equal(e.sources[0].country, "DE");
  assert.equal(e.sources[1].ok, false);
  assert.match(e.sources[1].error!, /HTTP 429 \(rate limited\): Rate limit exceeded \(3 tries\)/);
  assert.equal(e.echoIp, "203.0.113.7");
});

test("while the public IP is unchanged, a verified location is reused without asking the services", async () => {
  reset();
  const first = await locationCheck(EU);
  assert.equal(first.verdict.ok, true);
  assert.equal(first.reused, false);
  state.calls = { ot: 0, ipinfo: 0, echo: 0 };
  const again = await locationCheck(EU, first.egress);
  assert.equal(again.verdict.ok, true);
  assert.equal(again.reused, true);
  assert.match(again.verdict.reason, /public IP unchanged/);
  assert.deepEqual(state.calls, { ot: 0, ipinfo: 0, echo: 1 });
  assert.equal(again.egress.reusedFrom, first.egress.checkedAt);
});

test("services down but the IP unchanged: the scan keeps its verified location", async () => {
  reset();
  const first = await locationCheck(EU);
  const old = { ...first.egress, checkedAt: new Date(Date.now() - 2 * 3600_000).toISOString() }; // past the reuse window
  reset({ ot: null, ipinfo: null });
  const r = await locationCheck(EU, old);
  assert.equal(r.verdict.ok, true);
  assert.match(r.verdict.reason, /can't be reached, but the public IP is unchanged/);
});

test("a new public IP is checked in full: another country fails; unreachable services fail", async () => {
  reset();
  const first = await locationCheck(EU);
  reset({ ip: "198.51.100.9", ot: "US", ipinfo: "US" }); // the VPN dropped
  const moved = await locationCheck(EU, first.egress);
  assert.equal(moved.verdict.ok, false);
  assert.match(moved.verdict.reason, /onetrust says US/);
  reset({ ip: "198.51.100.9", ot: null, ipinfo: null });
  const unknown = await locationCheck(EU, first.egress);
  assert.equal(unknown.verdict.ok, false);
  assert.match(unknown.verdict.reason, /Could not determine location/);
  reset({ ot: null, ipinfo: null });
  assert.equal((await locationCheck(EU)).verdict.ok, false, "with no verified location there is nothing to keep");
});

test("services that disagree still fail", async () => {
  reset({ ipinfo: "GB" });
  const r = await locationCheck(EU);
  assert.equal(r.verdict.ok, false);
  assert.match(r.verdict.reason, /ipinfo says GB/);
});
