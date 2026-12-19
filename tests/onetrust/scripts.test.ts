import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  combinedPublishStatus,
  hasCookieChanges,
  needsScriptPublish,
  parsePublishStatus,
  publishNeedsReason,
  type ScriptPublishRow,
} from "../../onetrust/scripts";

const bothPublished: ScriptPublishRow = {
  domainId: "f2229953-b4b5-4042-8cb9-b78038cc4c46",
  domainName: "example.com",
  orgName: "Org",
  lastScannedDate: "2026-12-10T09:00:00",
  test: {
    publishStatus: "PUBLISHED",
    publishDate: "2026-12-01T08:00:00",
    publishVersion: "202612.1.0",
    publishBy: "User",
  },
  production: {
    publishStatus: "PUBLISHED",
    publishDate: "2026-12-01T09:00:00",
    publishVersion: "202612.1.0",
    publishBy: "User",
  },
  latestScanId: null,
  addedCookieCount: 0,
  removedCookieCount: 0,
  deltaError: null,
  error: null,
};

describe("script publish helpers", () => {
  it("parses known publish statuses", () => {
    assert.equal(parsePublishStatus("published"), "PUBLISHED");
    assert.equal(parsePublishStatus("DRAFT"), "DRAFT");
    assert.equal(parsePublishStatus("nope"), null);
  });

  it("builds combined test/production status labels", () => {
    assert.deepEqual(combinedPublishStatus(bothPublished).label, "both published");
    assert.equal(combinedPublishStatus(bothPublished).statusAt, "2026-12-01T09:00:00");

    assert.equal(
      combinedPublishStatus({
        test: { ...bothPublished.test, publishStatus: "PUBLISHING" },
        production: { ...bothPublished.production, publishStatus: "DRAFT", publishDate: null },
      }).label,
      "test publishing",
    );

    assert.equal(
      combinedPublishStatus({
        test: bothPublished.test,
        production: { ...bothPublished.production, publishStatus: "PUBLISHING" },
      }).label,
      "test published, production publishing",
    );
  });

  it("flags unpublished scripts, in-progress publishes, and cookie deltas after production publish", () => {
    assert.equal(needsScriptPublish({ ...bothPublished, production: { ...bothPublished.production, publishStatus: "DRAFT" } }), true);
    assert.equal(
      needsScriptPublish({
        ...bothPublished,
        production: { ...bothPublished.production, publishStatus: "PUBLISHING" },
      }),
      true,
    );
    assert.equal(needsScriptPublish({ ...bothPublished, addedCookieCount: 2, removedCookieCount: 0 }), true);
    assert.equal(needsScriptPublish({ ...bothPublished, addedCookieCount: 0, removedCookieCount: 0 }), false);
    assert.equal(
      needsScriptPublish({
        ...bothPublished,
        production: { ...bothPublished.production, publishDate: "2026-12-15T09:00:00" },
        addedCookieCount: 5,
        removedCookieCount: 1,
      }),
      false,
    );
    assert.equal(hasCookieChanges({ addedCookieCount: 1, removedCookieCount: 0 }), true);
    assert.match(publishNeedsReason({ ...bothPublished, addedCookieCount: 2, removedCookieCount: 1 }), /production publish.*2 added/i);
  });

  it("flags when a newer scan exists but delta could not be loaded", () => {
    assert.equal(
      needsScriptPublish({
        ...bothPublished,
        addedCookieCount: null,
        removedCookieCount: null,
        deltaError: "Could not load scan delta.",
      }),
      true,
    );
  });
});
