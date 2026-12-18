import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseOneTrustHost } from "./hosts";
import { clearTokenCache, listWebsites, scheduleWebsites, type OneTrustConfig } from "./onetrust";
import { buildSchedulePayload, parseScheduleBody, staggeredScanDate } from "./schedule";

const NOW = new Date("2026-12-18T16:00:00.000Z");
const DOMAIN = "f2229953-b4b5-4042-8cb9-b78038cc4c46";

describe("schedule payload", () => {
  it("sets one scan per month and spreads the first run across 28 days", () => {
    const payload = buildSchedulePayload(
      [
        { domainId: DOMAIN, domainName: "example.com" },
        { domainId: "11111111-1111-4111-8111-111111111111", domainName: "shop.example.com" },
      ],
      { geoLocation: "eastus", stagger: true, emailRecipient: "", now: NOW },
    );
    assert.equal(payload[0]?.intervalType, "MONTH");
    assert.equal(payload[0]?.timeInterval, 1);
    assert.equal(payload[0]?.geoLocation, "eastus");
    assert.equal(payload[0]?.nextScanDate, "2026-12-19T09:00:00");
    assert.equal(payload[1]?.nextScanDate, "2026-12-20T09:00:00");
    assert.equal("nextScanDate" in (payload[0] ?? {}), true);
    const dates = new Set(Array.from({ length: 40 }, (_, index) => staggeredScanDate(index, NOW)));
    assert.equal(dates.size, 28);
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
});
