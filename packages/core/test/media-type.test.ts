import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { FETCHABLE_MEDIA_TYPES, isFetchable, parseMediaType } from "../src/domain/media-type.js";

describe("parseMediaType", () => {
  it("lowers the essence and keeps the declared charset", () => {
    assert.deepEqual(parseMediaType("Text/HTML; Charset=UTF-8"), {
      essence: "text/html",
      charset: "utf-8",
    });
  });

  it("accepts a parameter list without spaces and a quoted charset", () => {
    assert.deepEqual(parseMediaType('text/html;charset="gbk"'), {
      essence: "text/html",
      charset: "gbk",
    });
  });

  it("reports no charset when the parameter is absent or empty", () => {
    assert.deepEqual(parseMediaType("text/html; boundary=x"), { essence: "text/html", charset: null });
    assert.deepEqual(parseMediaType("text/html; charset="), { essence: "text/html", charset: null });
  });

  it("returns null for a value that is not a media type", () => {
    assert.equal(parseMediaType(null), null);
    assert.equal(parseMediaType(undefined), null);
    assert.equal(parseMediaType(""), null);
    assert.equal(parseMediaType("garbage"), null);
    assert.equal(parseMediaType("text/"), null);
    assert.equal(parseMediaType("/plain"), null);
  });
});

describe("isFetchable", () => {
  it("accepts the shapes a research page can arrive as", () => {
    for (const type of ["text/html", "application/xhtml+xml", "text/plain"]) {
      assert.equal(isFetchable(type), true, type);
    }
  });

  it("refuses what the extractor cannot read", () => {
    for (const type of ["application/pdf", "image/png", "application/json", "text/csv"]) {
      assert.equal(isFetchable(type), false, type);
    }
  });

  it("publishes the whitelist it enforces", () => {
    assert.deepEqual(
      [...FETCHABLE_MEDIA_TYPES],
      ["text/html", "application/xhtml+xml", "text/plain"],
      "the whitelist is the decision, so listing it is part of the contract",
    );
  });
});
