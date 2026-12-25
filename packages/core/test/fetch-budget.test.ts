import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { STEP_FETCH_BUDGET_MS, createFetchBudget } from "../src/application/fetch-budget.js";

import { createFakeClock } from "./support/fake-clock.js";

/**
 * One round's fetching, priced in wall time.
 *
 * The budget counts the clock's time and never a page count: a round has twenty
 * seconds to read whatever it can, and a page that hangs is the reason the number
 * exists. Because it reads the injected clock, a suite can spend twenty seconds
 * without waiting for them.
 */

describe("a round's fetch budget", () => {
  it("is twenty seconds and starts full", () => {
    const clock = createFakeClock();
    const budget = createFetchBudget(clock);

    assert.equal(STEP_FETCH_BUDGET_MS, 20_000);
    assert.equal(budget.remainingMs(), 20_000);
    assert.equal(budget.spentMs(), 0);
  });

  it("counts down with the clock and never reports less than nothing left", () => {
    const clock = createFakeClock();
    const budget = createFetchBudget(clock);

    clock.advance(7_500);

    assert.equal(budget.spentMs(), 7_500);
    assert.equal(budget.remainingMs(), 12_500);

    clock.advance(15_000);

    assert.equal(budget.spentMs(), 22_500);
    assert.equal(budget.remainingMs(), 0);
  });
});
