import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseOneTrustHost } from "../../onetrust/hosts";
import {
  clearTokenCache,
  listUnknownCookies,
  listWebsiteScripts,
  listWebsites,
  scheduleWebsites,
  type OneTrustConfig,
} from "../../onetrust/client";
import { buildSchedulePayload, needsMonthlySchedule, parseScheduleBody, staggeredScanDate, STAGGER_DAYS } from "../../onetrust/schedule";

const NOW = new Date("2026-12-18T16:00:00.000Z");
const DOMAIN = "f2229953-b4b5-4042-8cb9-b78038cc4c46";

describe("schedule payload", () => {
  it("sets one scan per month and spreads the first run evenly across 7 days", () => {
    const domains = [
      { domainId: DOMAIN, domainName: "example.com" },
      { domainId: "11111111-1111-4111-8111-111111111111", domainName: "shop.example.com" },
      { domainId: "22222222-2222-4222-8222-222222222222", domainName: "blog.example.com" },
      { domainId: "33333333-3333-4333-8333-333333333333", domainName: "help.example.com" },
      { domainId: "44444444-4444-4444-8444-444444444444", domainName: "docs.example.com" },
      { domainId: "55555555-5555-4555-8555-555555555555", domainName: "api.example.com" },
      { domainId: "66666666-6666-4666-8666-666666666666", domainName: "cdn.example.com" },
    ];
    const payload = buildSchedulePayload(domains, { geoLocation: "eastus", stagger: true, emailRecipient: "", now: NOW });
    assert.equal(payload[0]?.intervalType, "MONTH");
    assert.equal(payload[0]?.timeInterval, 1);
    assert.equal(payload[0]?.geoLocation, "eastus");
    assert.equal(payload[0]?.nextScanDate, "2026-12-19T09:00:00");
    assert.equal(payload[6]?.nextScanDate, "2026-12-25T09:00:00");
    const dates = new Set(payload.map((item) => item.nextScanDate));
    assert.equal(dates.size, STAGGER_DAYS);
    const many = Array.from({ length: 184 }, (_, index) => staggeredScanDate(index, 184, NOW));
    assert.equal(new Set(many).size, STAGGER_DAYS);
    const counts = new Map<string, number>();
    for (const date of many) counts.set(date, (counts.get(date) ?? 0) + 1);
    const sizes = [...counts.values()];
    assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1);
  });

  it("flags sites that still need a monthly schedule", () => {
    assert.equal(needsMonthlySchedule({ scheduledDateOfNextScan: null }), true);
    assert.equal(needsMonthlySchedule({ scheduledDateOfNextScan: "2026-12-20T09:00:00Z" }), false);
    assert.equal(
      needsMonthlySchedule({ scheduledDateOfNextScan: "2026-12-20T09:00:00Z", intervalType: "MONTH", timeInterval: 1 }),
      false,
    );
    assert.equal(
      needsMonthlySchedule({ scheduledDateOfNextScan: "2026-12-20T09:00:00Z", intervalType: "MONTH", timeInterval: 3 }),
      true,
    );
  });

  it("omits the first-run date when staggering is off", () => {
    const payload = buildSchedulePayload([{ domainId: DOMAIN, domainName: "example.com" }], {
      geoLocation: "northeurope",
      stagger: false,
      emailRecipient: "privacy@example.com",
      now: NOW,
    });
    assert.equal(payload[0]?.nextScanDate, undefined);
    assert.equal(payload[0]?.emailRecipient, "privacy@example.com");
  });

  it("rejects a schedule with no websites or a bad email", () => {
    assert.equal(parseScheduleBody({ domains: [], geoLocation: "eastus", stagger: true, dryRun: true, confirm: false }).ok, false);
    const badEmail = parseScheduleBody({
      domains: [{ domainId: DOMAIN, domainName: "example.com" }],
      geoLocation: "eastus",
      stagger: true,
      dryRun: true,
      confirm: false,
      emailRecipient: "not-an-email",
    });
    assert.equal(badEmail.ok, false);
  });
});

describe("host allowlist", () => {
  it("accepts OneTrust app hostnames and refuses anything else", () => {
    const previous = process.env.ALLOW_LOCAL_ONETRUST;
    delete process.env.ALLOW_LOCAL_ONETRUST;
    assert.equal(parseOneTrustHost("https://app-eu.onetrust.com/"), "app-eu.onetrust.com");
    assert.equal(parseOneTrustHost("evil.onetrust.com"), null);
    assert.equal(parseOneTrustHost("127.0.0.1:4010"), null);
    process.env.ALLOW_LOCAL_ONETRUST = "1";
    assert.equal(parseOneTrustHost("127.0.0.1:4010"), "127.0.0.1:4010");
    if (previous === undefined) delete process.env.ALLOW_LOCAL_ONETRUST;
    else process.env.ALLOW_LOCAL_ONETRUST = previous;
  });
});

describe("OneTrust client", () => {
  const config: OneTrustConfig = { host: "127.0.0.1:4010", clientId: "client", clientSecret: "secret" };

  it("lists every page and schedules only after confirmation", async () => {
    clearTokenCache();
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/oauth/token")) {
        return new Response(JSON.stringify({ access_token: "token-1", expires_in: 3600, "ot-scopes": "COOKIE,COOKIE_READ" }), { status: 200 });
      }
      if (url.includes("/api/cmp/v1/webscans?")) {
        const page = new URL(url).searchParams.get("page");
        if (page === "0") {
          return new Response(
            JSON.stringify({
              totalPages: 2,
              content: [{ domainId: DOMAIN, domainName: "example.com", status: "COMPLETED", scheduledDateOfNextScan: null }],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            totalPages: 2,
            content: [{ domainId: "11111111-1111-4111-8111-111111111111", domainName: "shop.example.com", status: "SCANNING" }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/script-details")) {
        return new Response(
          JSON.stringify({
            publishStatus: "PUBLISHED",
            publishDate: "2026-12-01T09:00:00",
            publishVersion: "202612.1.0",
            publishBy: "Test User",
          }),
          { status: 200 },
        );
      }
      const body = JSON.parse(String(init?.body));
      assert.equal(body[0].intervalType, "MONTH");
      assert.equal(body[0].timeInterval, 1);
      return new Response(JSON.stringify([{ entityId: body[0].domainId, success: true, message: "Scheduled", action: "SCHEDULE" }]), {
        status: 200,
      });
    };

    const websites = await listWebsites(config, fetchImpl);
    assert.deepEqual(
      websites.map((site) => site.domainName),
      ["example.com", "shop.example.com"],
    );

    const input = parseScheduleBody({
      domains: [{ domainId: DOMAIN, domainName: "example.com" }],
      geoLocation: "eastus",
      stagger: true,
      emailRecipient: "",
      dryRun: false,
      confirm: false,
    });
    assert.equal(input.ok, true);
    if (!input.ok) return;
    await assert.rejects(() => scheduleWebsites(config, input.value, fetchImpl, NOW), /Confirm the schedule/);

    const applied = await scheduleWebsites(config, { ...input.value, confirm: true }, fetchImpl, NOW);
    assert.equal(applied.outcomes[0]?.success, true);
    assert.equal(applied.outcomes[0]?.message, "Scheduled");
    assert.ok(calls.some((call) => call.startsWith("POST http://127.0.0.1:4010/api/cmp/v1/webscans/domains/schedule")));
  });

  it("refuses a credential without the COOKIE scope", async () => {
    clearTokenCache();
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ access_token: "token-2", "ot-scopes": "COOKIE_READ" }), { status: 200 });
    await assert.rejects(() => listWebsites(config, fetchImpl), /COOKIE scope/);
  });

  it("loads script publish details and cookie deltas for each website", async () => {
    clearTokenCache();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return new Response(JSON.stringify({ access_token: "token-3", expires_in: 3600, "ot-scopes": "COOKIE" }), { status: 200 });
      }
      if (url.includes("/api/cmp/v1/webscans?")) {
        return new Response(
          JSON.stringify({
            totalPages: 1,
            content: [
              {
                domainId: DOMAIN,
                domainName: "example.com",
                status: "COMPLETED",
                lastScannedDate: "2026-12-10T09:00:00Z",
                orgName: "Org",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/script-details")) {
        const scriptType = new URL(url).searchParams.get("scriptType");
        if (scriptType === "test") {
          return new Response(
            JSON.stringify({
              publishStatus: "PUBLISHED",
              publishDate: "2026-12-01T08:00:00",
              publishVersion: "202612.1.0",
              publishBy: "Test User",
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            publishStatus: "PUBLISHING",
            publishDate: "2026-12-01T09:00:00",
            publishVersion: "202612.1.0",
            publishBy: "Test User",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/scans/") && url.includes("/scandelta")) {
        return new Response(JSON.stringify({ addedCookies: [{ name: "a" }, { name: "b" }], removedCookies: [{ name: "c" }] }), {
          status: 200,
        });
      }
      if (url.includes(`/domains/${DOMAIN}/scans`)) {
        return new Response(
          JSON.stringify({
            totalPages: 1,
            content: [{ scanId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", crawlEndDt: "2026-12-10T09:00:00Z", status: "COMPLETED" }],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected ${init?.method ?? "GET"} ${url}`);
    };
    const scripts = await listWebsiteScripts(config, fetchImpl);
    assert.equal(scripts.length, 1);
    assert.equal(scripts[0]?.test.publishStatus, "PUBLISHED");
    assert.equal(scripts[0]?.production.publishStatus, "PUBLISHING");
    assert.equal(scripts[0]?.production.publishVersion, "202612.1.0");
    assert.equal(scripts[0]?.lastScannedDate, "2026-12-10T09:00:00Z");
    // Production is still publishing, so cookie delta is not loaded yet.
    assert.equal(scripts[0]?.addedCookieCount, null);
    assert.equal(scripts[0]?.removedCookieCount, null);
  });

  it("keeps a successful script channel when the sibling fetch fails", async () => {
    clearTokenCache();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return new Response(JSON.stringify({ access_token: "token-partial", expires_in: 3600, "ot-scopes": "COOKIE" }), {
          status: 200,
        });
      }
      if (url.includes("/api/cmp/v1/webscans?")) {
        return new Response(
          JSON.stringify({
            totalPages: 1,
            content: [
              {
                domainId: DOMAIN,
                domainName: "example.com",
                status: "COMPLETED",
                lastScannedDate: "2026-12-10T09:00:00Z",
                orgName: "Org",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/script-details")) {
        const scriptType = new URL(url).searchParams.get("scriptType");
        if (scriptType === "production") {
          return new Response(JSON.stringify({ message: "production unavailable" }), { status: 500 });
        }
        return new Response(
          JSON.stringify({
            publishStatus: "PUBLISHED",
            publishDate: "2026-12-01T08:00:00",
            publishVersion: "202612.1.0",
            publishBy: "Test User",
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected ${init?.method ?? "GET"} ${url}`);
    };
    const scripts = await listWebsiteScripts(config, fetchImpl);
    assert.equal(scripts[0]?.test.publishStatus, "PUBLISHED");
    assert.equal(scripts[0]?.test.publishVersion, "202612.1.0");
    assert.equal(scripts[0]?.production.publishStatus, null);
    assert.match(scripts[0]?.error ?? "", /Production:/);
    assert.equal(scripts[0]?.addedCookieCount, null);
  });

  it("aggregates cookie deltas across every completed scan after publish", async () => {
    clearTokenCache();
    const scanEarly = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const scanLate = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const deltaCalls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return new Response(JSON.stringify({ access_token: "token-4", expires_in: 3600, "ot-scopes": "COOKIE" }), { status: 200 });
      }
      if (url.includes("/api/cmp/v1/webscans?")) {
        return new Response(
          JSON.stringify({
            totalPages: 1,
            content: [
              {
                domainId: DOMAIN,
                domainName: "example.com",
                status: "COMPLETED",
                lastScannedDate: "2026-12-20T09:00:00Z",
                orgName: "Org",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/script-details")) {
        return new Response(
          JSON.stringify({
            publishStatus: "PUBLISHED",
            publishDate: "2026-12-01T09:00:00",
            publishVersion: "202612.1.0",
            publishBy: "Test User",
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/domains/${DOMAIN}/scans`) && !url.includes("/scandelta")) {
        const page = new URL(url).searchParams.get("page") ?? "0";
        if (page === "0") {
          return new Response(
            JSON.stringify({
              totalPages: 2,
              content: [
                { scanId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", crawlEndDt: "2026-11-15T09:00:00Z", status: "COMPLETED" },
                { scanId: scanEarly, crawlEndDt: "2026-12-10T09:00:00Z", status: "COMPLETED" },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            totalPages: 2,
            content: [{ scanId: scanLate, crawlEndDt: "2026-12-20T09:00:00Z", status: "COMPLETED" }],
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/scans/${scanEarly}/scandelta`)) {
        deltaCalls.push(scanEarly);
        return new Response(JSON.stringify({ addedCookies: [{ name: "a" }, { name: "b" }], removedCookies: [] }), { status: 200 });
      }
      if (url.includes(`/scans/${scanLate}/scandelta`)) {
        deltaCalls.push(scanLate);
        return new Response(JSON.stringify({ addedCookies: [], removedCookies: [] }), { status: 200 });
      }
      throw new Error(`Unexpected ${init?.method ?? "GET"} ${url}`);
    };
    const scripts = await listWebsiteScripts(config, fetchImpl);
    assert.equal(scripts[0]?.addedCookieCount, 2);
    assert.equal(scripts[0]?.removedCookieCount, 0);
    assert.equal(scripts[0]?.latestScanId, scanLate);
    assert.equal(scripts[0]?.deltaError, null);
    assert.deepEqual(deltaCalls, [scanEarly, scanLate]);
  });

  it("lists unknown cookies with suggested categories and discovery dates", async () => {
    clearTokenCache();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/oauth/token")) {
        return new Response(JSON.stringify({ access_token: "token-6", expires_in: 3600, "ot-scopes": "COOKIE" }), { status: 200 });
      }
      if (url.includes("/api/cmp/v1/webscans?") && method === "GET") {
        return new Response(
          JSON.stringify({
            totalPages: 1,
            content: [
              {
                domainId: DOMAIN,
                domainName: "example.com",
                status: "COMPLETED",
                lastScannedDate: "2026-12-18T12:00:00Z",
                orgName: "Org",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/cookies/filter") && method === "POST") {
        const cookieName = new URL(url).searchParams.get("cookieName");
        if (cookieName === "_ga") {
          return new Response(
            JSON.stringify({
              totalPages: 1,
              content: [
                {
                  cookieId: "11111111-1111-4111-8111-111111111111",
                  cookieName: "_ga",
                  host: "other.example.com",
                  displayGroupName: "Performance",
                  categoryId: "C0002",
                  status: "REVIEWED",
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            totalPages: 1,
            content: [
              {
                cookieId: "22222222-2222-4222-8222-222222222222",
                cookieName: "_ga",
                host: "example.com",
                displayGroupName: "Unknown",
                status: "NEW",
                domains: ["example.com"],
                domainCookieCategoryList: [{ domainId: DOMAIN }],
                createdDate: "2026-12-17T09:00:00Z",
              },
              {
                cookieId: "33333333-3333-4333-8333-333333333333",
                cookieName: "brand_new_widget",
                host: "widgets.example.com",
                displayGroupName: "Unknown",
                status: "NEW",
                description: "Stores language preference",
                domains: ["example.com"],
                domainCookieCategoryList: [{ domainId: DOMAIN }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/domains/${DOMAIN}/scans`) && !url.includes("/scandelta")) {
        return new Response(
          JSON.stringify({
            totalPages: 1,
            content: [{ scanId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", crawlEndDt: "2026-12-18T12:00:00Z", status: "COMPLETED" }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/scandelta")) {
        return new Response(JSON.stringify({ addedCookies: [], removedCookies: [] }), { status: 200 });
      }
      throw new Error(`Unexpected ${method} ${url}`);
    };

    const rows = await listUnknownCookies(config, fetchImpl);
    assert.ok(rows.length >= 2);
    const ga = rows.find((row) => row.cookieName === "_ga");
    assert.ok(ga);
    assert.equal(ga?.suggestedCategoryId, "C0002");
    assert.equal(ga?.suggestionSource, "onetrust-similar");
    assert.equal(ga?.discoveredAt, "2026-12-17T09:00:00Z");
    const widget = rows.find((row) => row.cookieName === "brand_new_widget");
    assert.ok(widget);
    assert.equal(widget?.suggestedCategoryId, "C0003");
    assert.match(widget?.suggestionReason ?? "", /preference|functional/i);
  });

  it("errors when a newer lastScannedDate has no dated completed scan after publish", async () => {
    clearTokenCache();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return new Response(JSON.stringify({ access_token: "token-5", expires_in: 3600, "ot-scopes": "COOKIE" }), { status: 200 });
      }
      if (url.includes("/api/cmp/v1/webscans?")) {
        return new Response(
          JSON.stringify({
            totalPages: 1,
            content: [
              {
                domainId: DOMAIN,
                domainName: "example.com",
                status: "COMPLETED",
                lastScannedDate: "2026-12-20T09:00:00Z",
                orgName: "Org",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/script-details")) {
        return new Response(
          JSON.stringify({
            publishStatus: "PUBLISHED",
            publishDate: "2026-12-01T09:00:00",
            publishVersion: "202612.1.0",
            publishBy: "Test User",
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/domains/${DOMAIN}/scans`)) {
        return new Response(
          JSON.stringify({
            totalPages: 1,
            content: [{ scanId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", crawlEndDt: "2026-11-01T09:00:00Z", status: "COMPLETED" }],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected ${init?.method ?? "GET"} ${url}`);
    };
    const scripts = await listWebsiteScripts(config, fetchImpl);
    assert.equal(scripts[0]?.addedCookieCount, null);
    assert.equal(scripts[0]?.removedCookieCount, null);
    assert.match(scripts[0]?.deltaError ?? "", /no dated completed scan after publish/i);
  });
});
