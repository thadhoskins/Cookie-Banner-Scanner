import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { needsScriptPublish, parsePublishStatus, publishNeedsReason } from "./scripts";

describe("script publish helpers", () => {
  it("parses known publish statuses", () => {
    assert.equal(parsePublishStatus("published"), "PUBLISHED");
    assert.equal(parsePublishStatus("DRAFT"), "DRAFT");
    assert.equal(parsePublishStatus("nope"), null);
  });

  it("flags drafts and scans newer than the last publish", () => {
    assert.equal(
      needsScriptPublish({
        publishStatus: "DRAFT",
        publishDate: null,
        lastScannedDate: null,
      }),
      true,
    );
    assert.equal(
      needsScriptPublish({
        publishStatus: "PUBLISHED",
        publishDate: "2026-12-01T09:00:00",
        lastScannedDate: "2026-12-10T09:00:00",
      }),
      true,
    );
    assert.equal(
      needsScriptPublish({
        publishStatus: "PUBLISHED",
        publishDate: "2026-12-15T09:00:00",
        lastScannedDate: "2026-12-10T09:00:00",
      }),
      false,
    );
    assert.match(
      publishNeedsReason({
        publishStatus: "PUBLISHED",
        publishDate: "2026-12-01T09:00:00",
        lastScannedDate: "2026-12-10T09:00:00",
      }),
      /newer than the last publish/,
    );
  });
});
