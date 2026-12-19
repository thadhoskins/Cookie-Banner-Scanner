import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isUnknownClassification,
  pickBestSuggestion,
  resolveCategoryLabel,
  suggestFromKnownCatalog,
  suggestFromNamePattern,
  suggestFromSimilarCategory,
} from "../../onetrust/categories";
import { classifyUnknownCookie, isUnknownCookie, parseInventoryCookie, toUnknownCookieRow } from "../../onetrust/cookies";

describe("cookie category helpers", () => {
  it("detects unknown labels and resolves default categories", () => {
    assert.equal(isUnknownClassification("Unknown"), true);
    assert.equal(isUnknownClassification("Functionality"), false);
    assert.deepEqual(resolveCategoryLabel("Functionality"), { id: "C0003", name: "Functional" });
    assert.deepEqual(resolveCategoryLabel("C0002"), { id: "C0002", name: "Performance" });
    assert.equal(resolveCategoryLabel("Unknown"), null);
  });

  it("suggests from the known catalog and similar OneTrust cookies", () => {
    const ga = suggestFromKnownCatalog("_ga");
    assert.equal(ga?.categoryId, "C0002");
    assert.equal(ga?.source, "known-catalog");

    const similar = suggestFromSimilarCategory("Targeting", "ads.example.com");
    assert.equal(similar?.categoryId, "C0004");
    assert.match(similar?.reason ?? "", /already categorized/);

    const best = pickBestSuggestion([suggestFromNamePattern("ads_pixel_x"), similar, ga]);
    assert.equal(best?.source, "onetrust-similar");
  });

  it("classifies unknown inventory rows for the dashboard", () => {
    assert.equal(
      isUnknownCookie({ categoryName: "Unknown", cookiepediaCategory: "Unknown", status: "NEW" }),
      true,
    );
    assert.equal(
      isUnknownCookie({ categoryName: "Performance", cookiepediaCategory: "Unknown", categoryId: "C0002" }),
      false,
    );

    const parsed = parseInventoryCookie({
      cookieId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      cookieName: "weird_tracker",
      host: "cdn.example.com",
      displayGroupName: "Unknown",
      status: "NEW",
      description: "Used for advertising remarketing",
      domains: ["example.com"],
    });
    assert.ok(parsed);
    const suggestion = classifyUnknownCookie(parsed!, []);
    assert.equal(suggestion?.categoryId, "C0004");
    assert.equal(suggestion?.source, "description");

    const row = toUnknownCookieRow(parsed!, suggestion, {
      domainId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      domainName: "example.com",
      discoveredAt: "2026-12-18T15:00:00Z",
    });
    assert.equal(row.suggestedCategoryName, "Targeting");
    assert.equal(row.discoveredAt, "2026-12-18T15:00:00Z");
    assert.match(row.suggestionReason, /advertising/i);
  });
});
