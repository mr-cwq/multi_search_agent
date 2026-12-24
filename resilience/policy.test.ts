import { describe, expect, it } from "vitest";

import { DEFAULT_RETRY, delayFor, retriesFor, retryClassOf } from "@msa/core";

/**
 * The resilience step of `gate:s4`, on its first day.
 *
 * What is already true is the retry policy's shape: transport failures get two
 * more attempts on a 500 ms / 1000 ms ladder, semantic ones get one immediate
 * repair, and everything else gets nothing. S4-07 grows this file with the three
 * things the policy does not yet know: a broken source (circuit), the server's own
 * `Retry-After`, and a fetch budget shared by one round.
 */
describe("the retry ladder as it stands", () => {
  it("gives a transport failure two more attempts, never a third wait", () => {
    expect(DEFAULT_RETRY.transport.retries).toBe(2);
    expect(retriesFor(DEFAULT_RETRY, "transport")).toBe(2);

    // The ladder has two rungs; a third retry would repeat the last one, which is
    // why `retries` and `backoffMs.length` must agree.
    expect(DEFAULT_RETRY.transport.backoffMs).toEqual([500, 1000]);
    expect(delayFor(DEFAULT_RETRY, "transport", 0)).toBe(500);
    expect(delayFor(DEFAULT_RETRY, "transport", 1)).toBe(1000);
    expect(delayFor(DEFAULT_RETRY, "transport", 9)).toBe(1000);
  });

  it("repairs a semantic failure once, immediately, and does not retry a decision", () => {
    expect(retriesFor(DEFAULT_RETRY, "semantic")).toBe(1);
    expect(delayFor(DEFAULT_RETRY, "semantic", 0)).toBe(0);

    // A cancellation is a decision; retrying it would outlive the request.
    expect(retryClassOf("E_CANCELLED")).toBeNull();
    expect(retryClassOf("E_SEARCH_QUOTA")).toBe("transport");
    expect(retryClassOf("E_LLM_SCHEMA")).toBe("semantic");
  });
});
