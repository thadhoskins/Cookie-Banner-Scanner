// A fake OneTrust over HTTP, for tests that run the real server as a separate process
// (ALLOW_LOCAL_ONETRUST=1 with ONETRUST_HOST=127.0.0.1:<port>). It answers the calls the
// OneTrust module makes, keeps what was scheduled, published, categorized and created, and
// records every call. A website it creates has its scan finish as soon as one is scheduled, with
// no cookies (or `newSiteCookies`).
import http from "node:http";

export const ONE = "11111111-1111-4111-8111-111111111111";
export const TWO = "22222222-2222-4222-8222-222222222222";
export const THREE = "33333333-3333-4333-8333-333333333333";

export interface FakeOneTrust {
  port: number;
  host: string;
  calls: { method: string; path: string; query: string; body?: unknown }[];
  /** Unknown cookies the first scan of a created website finds. */
  newSiteCookies: { cookieId: string; cookieName: string; host: string }[];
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
  const created: { domainId: string; domainName: string; orgName: string; last: string | null }[] = [];
  const websites = () => [
    site(ONE, "one.example.com", "Org A", "2026-12-01T10:00:00"),
    site(TWO, "two.example.com", "Org B", "2026-12-02T10:00:00"),
    site(THREE, "three.example.com", "Org A", "2026-12-03T10:00:00"),
    ...created.map((c) => site(c.domainId, c.domainName, c.orgName, c.last as string)),
  ];
  type Added = { cookieId: string; cookieName: string; host: string; categoryName: string; categoryId?: string; status: string };
  const added: Record<string, Added[]> = {
    [ONE]: [{ cookieId: "ck-mystery-1", cookieName: "mystery_id", host: "one.example.com", categoryName: "Unknown", status: "NEW" }, { cookieId: "ck-ga-1", cookieName: "_ga", host: ".one.example.com", categoryName: "Unknown", status: "NEW" }],
    [TWO]: [],
    [THREE]: [{ cookieId: "ck-zz-3", cookieName: "zz_unknown_pref", host: "three.example.com", categoryName: "Unknown", status: "NEW" }],
  };
  // Categorized elsewhere in OneTrust: _ga on two.example.com.
  const reviewed = [{ cookieId: "ck-ga-2", cookieName: "_ga", host: ".two.example.com", categoryName: "Performance", categoryId: "C0002", status: "REVIEWED", domains: [{ domainId: TWO, domainName: "two.example.com" }] }];
  const fake = { newSiteCookies: [] as FakeOneTrust["newSiteCookies"] };
  const NAMES: Record<string, string> = { C0001: "Strictly Necessary", C0002: "Performance", C0003: "Functional", C0004: "Targeting", C0005: "Social Media" };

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
      if (u.pathname === "/api/cmp/v1/webscans/languages/en/cookies/filter") {
        const name = u.searchParams.get("cookieName");
        return json({ content: reviewed.filter((c) => !name || c.cookieName === name), totalPages: 1 });
      }
      const cookie = u.pathname.match(/^\/api\/cookiemanager\/v1\/cookies\/([\w-]+)$/);
      if (cookie && method === "PUT") {
        const b = body as { customCategoryName?: string; domainCookieCategoryList?: { domainId: string; categoryId: string }[] };
        let found = false;
        for (const [domainId, list] of Object.entries(added)) for (const c of list) {
          if (c.cookieId !== cookie[1]) continue;
          const cat = b.domainCookieCategoryList?.find((d) => d.domainId === domainId)?.categoryId ?? b.customCategoryName ?? "";
          c.categoryName = NAMES[cat] ?? cat; c.categoryId = cat; c.status = "REVIEWED"; found = true;
        }
        return found ? json({ cookieId: cookie[1] }) : json({ message: "no such cookie" }, 404);
      }
      if (u.pathname === "/api/cookiemanager/v2/websites" && method === "POST") {
        const out = (body as { url: string }[]).map((x) => {
          const domainName = new URL(x.url).host;
          const domainId = `44444444-4444-4444-8444-${String(created.length + 1).padStart(12, "0")}`;
          created.push({ domainId, domainName, orgName: u.searchParams.get("externalOrgId") === "org b" ? "Org B" : "Org A", last: null });
          schedules[domainId] = { next: null, type: null, n: null };
          added[domainId] = fake.newSiteCookies.map((c) => ({ ...c, categoryName: "Unknown", status: "NEW" }));
          return { domainId, domainName };
        });
        return json(out);
      }
      if (u.pathname === "/api/cmp/v1/domains/scripts" && method === "GET") {
        const w = websites().find((x) => x.domainName === u.searchParams.get("website"));
        return w ? json({ scripts: [{ scriptType: "production", script: `<script src="https://cdn.cookielaw.org/scripttemplates/otSDKStub.js" data-domain-script="${w.domainId}"></script>` }] }) : json({ message: "no such website" }, 404);
      }
      if (u.pathname === "/api/cmp/v1/webscans/domains/schedule" && method === "POST") {
        const items = body as { domainId: string; nextScanDate?: string; intervalType: string; timeInterval: number }[];
        for (const x of items) {
          schedules[x.domainId] = { next: x.nextScanDate ?? "2027-01-15T09:00:00", type: x.intervalType, n: x.timeInterval };
          // A website created here: its scan finishes at once.
          const c = created.find((w) => w.domainId === x.domainId);
          if (c) c.last = new Date().toISOString().slice(0, 19);
        }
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
  return {
    port, host: `127.0.0.1:${port}`, calls,
    get newSiteCookies() { return fake.newSiteCookies; }, set newSiteCookies(v) { fake.newSiteCookies = v; },
    close: () => new Promise((r) => server.close(() => r())),
  };
}
