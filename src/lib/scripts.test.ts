import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hasCookieChanges, needsScriptPublish, parsePublishStatus, publishNeedsReason } from "./scripts";

const basePublished = {
  publishStatus: "PUBLISHED" as const,
  publishDate: "2026-12-01T09:00:00",
  lastScannedDate: "2026-12-10T09:00:00",
  addedCookieCount: 0,
  removedCookieCount: 0,
};

describe("script publish helpers", () => {
  it("parses known publish statuses", () => {
    assert.equal(parsePublishStatus("published"), "PUBLISHED");
    assert.equal(parsePublishStatus("DRAFT"), "DRAFT");
    assert.equal(parsePublishStatus("nope"), null);
  });

  it("flags unpublished scripts and cookie deltas after publish", () => {
    assert.equal(
      needsScriptPublish({
        publishStatus: "DRAFT",
        publishDate: null,
        lastScannedDate: null,
        addedCookieCount: null,
        removedCookieCount: null,
      }),
      true,
    );
    assert.equal(needsScriptPublish({ ...basePublished, addedCookieCount: 2, removedCookieCount: 0 }), true);
    assert.equal(needsScriptPublish({ ...basePublished, addedCookieCount: 0, removedCookieCount: 0 }), false);
    assert.equal(
      needsScriptPublish({
        publishStatus: "PUBLISHED",
        publishDate: "2026-12-15T09:00:00",
        lastScannedDate: "2026-12-10T09:00:00",
        addedCookieCount: 5,
        removedCookieCount: 1,
      }),
      false,
    );
    assert.equal(hasCookieChanges({ addedCookieCount: 1, removedCookieCount: 0 }), true);
    assert.match(publishNeedsReason({ ...basePublished, addedCookieCount: 2, removedCookieCount: 1 }), /Scans after last publish.*2 added/);
  });

  it("flags when a newer scan exists but delta could not be loaded", () => {
    assert.equal(
      needsScriptPublish({
        ...basePublished,
        addedCookieCount: null,
        removedCookieCount: null,
        deltaError: "Could not load scan delta.",
      }),
      true,
    );
  });
});
