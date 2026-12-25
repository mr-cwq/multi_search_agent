import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { RETRY_AFTER_MAX_SECONDS, parseRetryAfterMs } from "../src/domain/retry-after.js";

/**
 * `Retry-After`, read as narrowly as it is meant: a whole number of seconds.
 *
 * The header has two legal forms — delta-seconds and an HTTP date — and only the
 * first is worth reading here. A date would need this run's clock to be the
 * server's, and a provider that says "tomorrow" is telling us to stop asking, not
 * asking us to sleep until then. Fractional and negative values are not the
 * header's own grammar either, so they are refused rather than rounded.
 */

describe("Retry-After", () => {
  it("reads whole seconds as milliseconds", () => {
    assert.equal(parseRetryAfterMs("3"), 3_000);
    assert.equal(parseRetryAfterMs("0"), 0);
    assert.equal(parseRetryAfterMs(" 12 "), 12_000);
  });

  it("caps a wait nobody should honour at a minute", () => {
    assert.equal(parseRetryAfterMs("61"), RETRY_AFTER_MAX_SECONDS * 1_000);
    assert.equal(parseRetryAfterMs("3600"), RETRY_AFTER_MAX_SECONDS * 1_000);
    assert.equal(parseRetryAfterMs("60"), 60_000);
  });

  it("reads nothing out of a value that is not whole seconds", () => {
    assert.equal(parseRetryAfterMs(undefined), null);
    assert.equal(parseRetryAfterMs(""), null);
    assert.equal(parseRetryAfterMs("1.5"), null);
    assert.equal(parseRetryAfterMs("-3"), null);
    assert.equal(parseRetryAfterMs("0x10"), null);
    assert.equal(parseRetryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT"), null);
  });
});
