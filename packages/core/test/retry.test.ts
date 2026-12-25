import { describe, expect, it } from "vitest";

import {
  DEFAULT_RETRY,
  RETRY_AFTER_CEILING_MS,
  cancelledWhileWaiting,
  delayFor,
  retriesFor,
  retryClassOf,
  waitForRetry,
} from "../src/application/retry.js";
import { APP_ERROR_CODES } from "../src/domain/errors.js";
import type { AppErrorCode } from "../src/domain/errors.js";

/**
 * AC-3's table, asserted as a table: which failures are attempted again, how many
 * times, and how long the run waits first. Everything not named here is a
 * decision rather than an accident and is not retried at all.
 */

describe("retry classes", () => {
  it("retries transport failures twice, with exponential backoff", () => {
    expect(retryClassOf("E_SEARCH_TIMEOUT")).toBe("transport");
    expect(retryClassOf("E_LLM_RATE_LIMIT")).toBe("transport");
    expect(retryClassOf("E_FETCH_FAILED")).toBe("transport");
    expect(retriesFor(DEFAULT_RETRY, "transport")).toBe(2);
    expect([0, 1, 2].map((index) => delayFor(DEFAULT_RETRY, "transport", index))).toEqual([500, 1000, 1000]);
  });

  it("repairs a semantic failure once, without waiting", () => {
    expect(retryClassOf("E_LLM_SCHEMA")).toBe("semantic");
    expect(retriesFor(DEFAULT_RETRY, "semantic")).toBe(1);
    expect(delayFor(DEFAULT_RETRY, "semantic", 0)).toBe(0);
  });

  it("never retries policy, budget, cancellation, input or conflict", () => {
    for (const code of ["E_FETCH_BLOCKED", "E_BUDGET_EXCEEDED", "E_CANCELLED", "E_INPUT_INVALID", "E_STORE_CONFLICT"] as const) {
      expect(retryClassOf(code)).toBeNull();
    }
  });

  it("classifies every code it can be handed, without inventing a class", () => {
    for (const code of APP_ERROR_CODES as readonly AppErrorCode[]) {
      const cls = retryClassOf(code);
      expect(cls === null || cls === "transport" || cls === "semantic").toBe(true);
    }
  });

  it("reports a cancellation during backoff as E_CANCELLED", () => {
    const error = cancelledWhileWaiting();

    expect(error.code).toBe("E_CANCELLED");
    expect(error.details).toMatchObject({ reason: "cancelled_before_retry" });
  });
});

describe("waiting when the provider named a wait", () => {
  it("takes whichever is longer, the backoff or the header", () => {
    // The backoff before the first retry is 500ms; a provider asking for 3s is
    // asking for more than the run's own schedule would have given it.
    expect(waitForRetry(DEFAULT_RETRY, "transport", 0, 3_000)).toBe(3_000);
    // And a provider asking for less than the backoff does not shorten it.
    expect(waitForRetry(DEFAULT_RETRY, "transport", 1, 100)).toBe(1_000);
  });

  it("declines a wait past the ceiling, which is how a retry is given up", () => {
    expect(waitForRetry(DEFAULT_RETRY, "transport", 0, RETRY_AFTER_CEILING_MS)).toBe(5_000);
    expect(waitForRetry(DEFAULT_RETRY, "transport", 0, RETRY_AFTER_CEILING_MS + 1)).toBeNull();
    // A capped minute from a provider is already past the ceiling: no attempt.
    expect(waitForRetry(DEFAULT_RETRY, "transport", 0, 60_000)).toBeNull();
  });

  it("keeps the plain backoff when no header was read", () => {
    expect(waitForRetry(DEFAULT_RETRY, "transport", 0, null)).toBe(500);
    expect(waitForRetry(DEFAULT_RETRY, "semantic", 0, 250)).toBe(250);
    expect(waitForRetry(DEFAULT_RETRY, "semantic", 0, null)).toBe(0);
  });
});
