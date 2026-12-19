// A fake OneTrust over HTTP, for tests that run the real server as a separate process
// (ALLOW_LOCAL_ONETRUST=1 with ONETRUST_HOST=127.0.0.1:<port>). It answers the calls the
// OneTrust module makes, keeps what was scheduled and published, and records every call.
import http from "node:http";

export const ONE = "11111111-1111-4111-8111-111111111111";
export const TWO = "22222222-2222-4222-8222-222222222222";
export const THREE = "33333333-3333-4333-8333-333333333333";

export interface FakeOneTrust {
  port: number;
  host: string;
  calls: { method: string; path: string; query: string; body?: unknown }[];
  close: () => Promise<void>;
}

export async function startFakeOneTrust(): Promise<FakeOneTrust> {
  const calls: FakeOneTrust["calls"] = [];
  const schedules: Record<string, { next: string | null; type: string | null; n: number | null }> = {
    [ONE]: { next: null, type: null, n: null },
    [TWO]: { next: "2027-01-02T09:00:00", type: "MONTH", n: 1 },
    [THREE]: { next: "2026-12-26T09:00:00", type: "WEEK", n: 1 },
  };
  // Only two.example.com has published scripts; one and three were never published.
  const published: Record<string, string> = { [`${TWO}:test`]: "2026-12-10T08:00:00", [`${TWO}:production`]: "2026-12-10T08:05:00" };
  const site = (domainId: string, domainName: string, orgName: string, last: string) => ({
    domainId, domainName, status: "Completed", lastScannedDate: last, orgName, externalOrgId: orgName.toLowerCase(),
    scheduledDateOfNextScan: schedules[domainId].next, intervalType: schedules[domainId].type, timeInterval: schedules[domainId].n,
  });
  const websites = () => [
    site(ONE, "one.example.com", "Org A", "2026-12-01T10:00:00"),
    site(TWO, "two.example.com", "Org B", "2026-12-02T10:00:00"),
    site(THREE, "three.example.com", "Org A", "2026-12-03T10:00:00"),
  ];
  const added: Record<string, { cookieName: string; host: string; categoryName: string; status: string }[]> = {
    [ONE]: [{ cookieName: "mystery_id", host: "one.example.com", categoryName: "Unknown", status: "NEW" }, { cookieName: "_ga", host: ".one.example.com", categoryName: "Unknown", status: "NEW" }],
    [TWO]: [],
    [THREE]: [{ cookieName: "zz_unknown_pref", host: "three.example.com", categoryName: "Unknown", status: "NEW" }],
  };

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const u = new URL(req.url ?? "/", "http://fake");
      const method = req.method ?? "GET";
      const json = (o: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      if (u.pathname === "/api/access/v1/oauth/token") return json({ access_token: "tok", expires_in: 3600, "ot-scopes": "COOKIE" });
      if (req.headers.authorization !== "Bearer tok") return json({ message: "no token" }, 401);
      let body: unknown;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { body = raw; }
      calls.push({ method, path: u.pathname, query: u.search, body });
      if (u.pathname === "/api/cmp/v1/webscans") return json({ content: websites(), totalPages: 1 });
      const details = u.pathname.match(/^\/api\/cmp\/v1\/domains\/([\w-]+)\/script-details$/);
      if (details) {
        const at = published[`${details[1]}:${u.searchParams.get("scriptType")}`];
        return json({ publishStatus: at ? "PUBLISHED" : "NOT_PUBLISHED", publishDate: at ?? null, publishVersion: at ? "1" : "", publishBy: at ? "someone" : "" });
      }
      const scans = u.pathname.match(/\/webscans\/domains\/([\w-]+)\/scans$/);
      if (scans) return json({ content: [{ scanId: `scan-${scans[1].slice(0, 4)}`, crawlEndDt: websites().find((w) => w.domainId === scans[1])?.lastScannedDate }], totalPages: 1 });
      const delta = u.pathname.match(/\/webscans\/domains\/([\w-]+)\/scans\/[\w-]+\/scandelta$/);
      if (delta) return json({ addedCookies: added[delta[1]] ?? [], removedCookies: [] });
      if (u.pathname === "/api/cmp/v1/webscans/languages/en/cookies/filter") return json({ content: [], totalPages: 1 });
      if (u.pathname === "/api/cmp/v1/webscans/domains/schedule" && method === "POST") {
        const items = body as { domainId: string; nextScanDate?: string; intervalType: string; timeInterval: number }[];
        for (const x of items) schedules[x.domainId] = { next: x.nextScanDate ?? "2027-01-15T09:00:00", type: x.intervalType, n: x.timeInterval };
        return json(items.map((x) => ({ entityId: x.domainId, success: true, message: "Scheduled" })));
      }
      if (u.pathname === "/api/cmp/v1/domains/publish" && method === "PUT") {
        published[`${u.searchParams.get("website")}:${u.searchParams.get("scriptType")}`] = "2026-12-19T12:00:00";
        return json({});
      }
      json({ message: `fake OneTrust: no ${method} ${u.pathname}` }, 404);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { port, host: `127.0.0.1:${port}`, calls, close: () => new Promise((r) => server.close(() => r())) };
}
