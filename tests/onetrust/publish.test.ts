import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clearTokenCache, publishScripts, type OneTrustConfig } from "../../onetrust/client";
import { buildPublishRequests, parsePublishBody } from "../../onetrust/publish";

const DOMAIN = "f2229953-b4b5-4042-8cb9-b78038cc4c46";
const config: OneTrustConfig = {
  host: "127.0.0.1:4010",
  clientId: "client",
  clientSecret: "secret",
};

describe("publish helpers", () => {
  it("parses publish bodies and builds review requests", () => {
    assert.equal(parsePublishBody({ domains: [], scriptType: "test", publishTestFirst: true, dryRun: true, confirm: false }).ok, false);
    const parsed = parsePublishBody({
      domains: [{ domainId: DOMAIN, domainName: "example.com" }],
      scriptType: "production",
      publishTestFirst: true,
      dryRun: true,
      confirm: false,
    });
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    const requests = buildPublishRequests(parsed.value);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.scriptType, "production");
    assert.equal(requests[0]?.publishTestFirst, true);

    const testOnly = buildPublishRequests({
      ...parsed.value,
      scriptType: "test",
      publishTestFirst: true,
    });
    assert.equal(testOnly[0]?.publishTestFirst, false);
  });

  it("accepts the same non-RFC4122-version hex domain ids as schedule", () => {
    // Version nibble 0 and variant nibble c — rejected by strict RFC 4122 checks, accepted by schedule.
    const looseId = "aaaaaaaa-aaaa-0aaa-caaa-aaaaaaaaaaaa";
    const parsed = parsePublishBody({
      domains: [{ domainId: looseId, domainName: "loose.example.com" }],
      scriptType: "test",
      publishTestFirst: false,
      dryRun: true,
      confirm: false,
    });
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.value.domains[0]?.domainId, looseId.toLowerCase());
  });

  it("publishes only after confirmation and publishes test before production", async () => {
    clearTokenCache();
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);
      if (url.endsWith("/oauth/token")) {
        return new Response(JSON.stringify({ access_token: "token-publish", expires_in: 3600, "ot-scopes": "COOKIE" }), {
          status: 200,
        });
      }
      if (url.includes("/api/cmp/v1/domains/publish") && method === "PUT") {
        return new Response(JSON.stringify({ status: "PUBLISHING" }), { status: 200 });
      }
      throw new Error(`Unexpected ${method} ${url}`);
    };

    const input = parsePublishBody({
      domains: [{ domainId: DOMAIN, domainName: "example.com" }],
      scriptType: "production",
      publishTestFirst: true,
      dryRun: false,
      confirm: false,
    });
    assert.equal(input.ok, true);
    if (!input.ok) return;
    await assert.rejects(() => publishScripts(config, input.value, fetchImpl), /Confirm the publish/);

    const applied = await publishScripts(config, { ...input.value, confirm: true }, fetchImpl);
    assert.equal(applied.outcomes[0]?.success, true);
    assert.match(applied.outcomes[0]?.message ?? "", /test, then production/i);
    const publishCalls = calls.filter((call) => call.startsWith("PUT ") && call.includes("/domains/publish"));
    assert.equal(publishCalls.length, 2);
    assert.match(publishCalls[0] ?? "", /scriptType=test/);
    assert.match(publishCalls[1] ?? "", /scriptType=production/);
  });
});
