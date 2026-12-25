import { describe, expect, it } from "vitest";

import { createHarness, planAnswer, reportAnswer, startedOk } from "./support/harness.js";
import type { ScriptTurn } from "./support/harness.js";
import { degradedReasons, endedSteps } from "./support/log.js";
import { createOfflineWorld } from "./support/offline.js";

/**
 * A round that spends its twenty seconds and then stops reading: not an error, a
 * round with fewer pages.
 *
 * The world's pages are made slow on the run's own clock, so "eleven seconds a
 * page" costs the suite nothing while still costing the round its budget. What the
 * case then reads is what an operator would: two pages read, the rest skipped with
 * `timeout`, and a report assembled from the one page that made it.
 */

const HOST = "budget.fixture.test";

function turn(text: string): ScriptTurn {
  return { text, usage: { inputTokens: 120, outputTokens: 40 } };
}

describe("a round that runs out of fetch budget", () => {
  it("skips the rest of its candidates instead of failing the run", async () => {
    const world = createOfflineWorld({
      host: HOST,
      hitsPerQuery: 3,
      // Eleven seconds a page: the first two spend the budget between them, and
      // every candidate behind them is skipped without being dialled.
      pageDelayMs: 11_000,
    });

    const harness = createHarness({
      world,
      maxRounds: 1,
      script: [turn(planAnswer()), turn(reportAnswer())],
    });

    const outcome = await startedOk(harness);

    // Two pages dialled, and never a third: the budget is what stopped the reading,
    // not a host that refused.
    expect(world.pages).toHaveLength(2);

    // The round still ended, and it ended as a round rather than as a failure: no
    // `round_failed`, and the report is built from the page that was read.
    expect(degradedReasons(harness.events())).not.toContain("round_failed");
    expect(endedSteps(harness.events())).toEqual([
      "plan:succeeded",
      "retrieve-r1:succeeded",
      "synthesize:succeeded",
      "support-gate:succeeded",
    ]);
    expect(outcome.status).toBe("succeeded");
    expect(harness.report()).not.toBeNull();
  });
});
