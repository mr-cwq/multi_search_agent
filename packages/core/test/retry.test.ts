import { describe, expect, it } from "vitest";

import { DEFAULT_RETRY, cancelledWhileWaiting, delayFor, retriesFor, retryClassOf } from "../src/application/retry.js";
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
