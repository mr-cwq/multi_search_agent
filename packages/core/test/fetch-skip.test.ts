import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { FETCH_REASONS, fetchSkipOf, isFetchSkipReason } from "../src/index.js";
import { appError } from "../src/domain/errors.js";

describe("the fetch reason vocabulary", () => {
  it("is the locked list, in the locked order", () => {
    // Append-only: removing a reason would silently change what old skips mean.
    assert.deepEqual([...FETCH_REASONS], [
      "bad_scheme",
      "bad_port",
      "credentials",
      "private_address",
      "metadata_address",
      "unresolvable",
      "rebinding",
      "redirect_limit",
      "unsupported_type",
      "too_large",
      "http_error",
      "timeout",
      "transport_error",
      "cancelled",
      "robots_disallowed",
      "robots_unavailable",
      "no_article",
      "over_budget",
      "near_duplicate",
      "cassette_miss",
    ]);
  });

  it("answers what is a reason and what is a typo", () => {
    assert.equal(isFetchSkipReason("private_address"), true);
    assert.equal(isFetchSkipReason("robots_disallowed"), true);
    assert.equal(isFetchSkipReason("over_budget"), true, "a budget skip is still this URL's record");
    assert.equal(isFetchSkipReason("cancelled"), false, "a cancel is not this URL's fault");
    assert.equal(isFetchSkipReason("denied"), false);
    assert.equal(isFetchSkipReason(""), false);
  });
});

describe("fetchSkipOf", () => {
  it("records the reason a block already carries", () => {
    const error = appError("E_FETCH_BLOCKED", "10.0.0.1 is private", {
      reason: "private_address",
      target: "http://example.com/a",
    });

    assert.deepEqual(fetchSkipOf(error), {
      reason: "private_address",
      url: "http://example.com/a",
      detail: "10.0.0.1 is private",
    });
  });

  it("falls back to the one reason a code can only mean", () => {
    assert.equal(fetchSkipOf(appError("E_FETCH_TOO_LARGE", "too big"))?.reason, "too_large");
    assert.equal(fetchSkipOf(appError("E_FETCH_TIMEOUT", "slow"))?.reason, "timeout");
    assert.equal(fetchSkipOf(appError("E_FETCH_FAILED", "reset"))?.reason, "transport_error");
  });

  it("keeps the reason the adapter named, even when the code has a default", () => {
    const error = appError("E_FETCH_FAILED", "503 from the origin", { reason: "http_error" });

    assert.equal(fetchSkipOf(error)?.reason, "http_error");
  });

  it("refuses to call a cancel a skip", () => {
    assert.equal(fetchSkipOf(appError("E_CANCELLED", "stopped", { reason: "cancelled" })), null);
    assert.equal(fetchSkipOf(appError("E_CANCELLED", "stopped")), null);
  });

  it("does not turn other failures into skips just because a reason is attached", () => {
    assert.equal(fetchSkipOf(appError("E_BUDGET_EXCEEDED", "broke", { reason: "too_large" })), null);
    assert.equal(fetchSkipOf(appError("E_INTERNAL", "bug", { reason: "transport_error" })), null);
  });

  it("returns null rather than a skip with no reason", () => {
    assert.equal(fetchSkipOf(appError("E_FETCH_BLOCKED", "refused")), null);
    assert.equal(fetchSkipOf(appError("E_FETCH_BLOCKED", "refused", { reason: "denied" })), null);
  });

  it("carries the url through when the error knows it", () => {
    const error = appError("E_FETCH_TOO_LARGE", "too big", { target: "https://example.com/x" });

    assert.equal(fetchSkipOf(error)?.url, "https://example.com/x");
  });
});
