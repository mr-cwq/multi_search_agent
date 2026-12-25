import assert from "node:assert/strict";

import { describe, it } from "vitest";

import {
  CIRCUIT_FAILURE_THRESHOLD,
  createCircuitBreaker,
} from "../src/application/circuit-breaker.js";

/**
 * The circuit a run keeps per source, and the only three questions it answers.
 *
 * Consecutive matters more than cumulative: a source that fails, answers, fails,
 * answers is a source with a flaky tail, and stopping the search because of it
 * would trade evidence for tidiness. Only a run of failures with nothing in
 * between is a source that is down.
 */

describe("a source's circuit", () => {
  it("stays closed until failures come in a row", () => {
    const breaker = createCircuitBreaker();

    breaker.failed("brave|https://search.example/v1");
    breaker.failed("brave|https://search.example/v1");
    breaker.succeeded("brave|https://search.example/v1");
    breaker.failed("brave|https://search.example/v1");
    breaker.failed("brave|https://search.example/v1");

    assert.equal(breaker.allow("brave|https://search.example/v1"), true);
  });

  it("opens on the third consecutive failure and refuses from then on", () => {
    const breaker = createCircuitBreaker();

    for (let index = 0; index < CIRCUIT_FAILURE_THRESHOLD; index += 1) {
      assert.equal(breaker.allow("brave|https://search.example/v1"), true);
      breaker.failed("brave|https://search.example/v1");
    }

    assert.equal(breaker.allow("brave|https://search.example/v1"), false);
    // Still refused, however many attempts are made: the threshold is a floor,
    // not a countdown that restarts with every skip.
    assert.equal(breaker.allow("brave|https://search.example/v1"), false);
  });

  it("keeps one source's failures away from another endpoint's", () => {
    const breaker = createCircuitBreaker();
    const down = "brave|https://search.example/v1";
    const other = "brave|https://proxy.example/v1";

    for (let index = 0; index < CIRCUIT_FAILURE_THRESHOLD; index += 1) {
      breaker.failed(down);
    }

    assert.equal(breaker.allow(down), false);
    assert.equal(breaker.allow(other), true);
  });

  it("starts closed for a source it has never seen", () => {
    const breaker = createCircuitBreaker();

    assert.equal(breaker.allow("brave|https://never.example/v1"), true);
  });
});
