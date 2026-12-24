import { describe, expect, it } from "vitest";

import { exitCodeOfStatus } from "../packages/core/src/domain/outcome.js";

import { citationFor, createHarness, planAnswer, reportAnswer, startedOk } from "./support/harness.js";
import type { Harness, ScriptTurn } from "./support/harness.js";
import { createOfflineWorld } from "./support/offline.js";

/**
 * The four statuses, one example each — the table `outcomeOf` implements, read
 * from the outside: what the run became, whether a report exists, and the exit code
 * an operator's script sees. Everything else in the suite assumes this table.
 */

const HOST = "outcome.fixture.test";

function turn(text: string, usage = { inputTokens: 120, outputTokens: 40 }): ScriptTurn {
  return { text, usage };
}

const NOT_A_PLAN = "Sure! Here is a plan: look around.";

function harnessFor(script: readonly ScriptTurn[], budgetUsd?: number): Harness {
  const world = createOfflineWorld({ host: HOST });

  return createHarness({
    world,
    maxRounds: 1,
    script,
    ...(budgetUsd === undefined ? {} : { budgetUsd }),
  });
}

describe("what a run can become", () => {
  it("succeeds when a plan, a round and a report all land", async () => {
    const harness = harnessFor([turn(planAnswer()), turn(reportAnswer(citationFor(HOST)))]);

    const outcome = await startedOk(harness);

    expect(outcome.status).toBe("succeeded");
    expect(outcome.hasReport).toBe(true);
    expect(exitCodeOfStatus(outcome.status)).toBe(0);
  });

  it("degrades when the model could not plan and the rewriter stood in", async () => {
    // A plan the contract refuses twice: the step's own repair, then the rewrite.
    const harness = harnessFor([
      turn(NOT_A_PLAN),
      turn(NOT_A_PLAN),
      turn(reportAnswer(citationFor(HOST))),
    ]);

    const outcome = await startedOk(harness);

    expect(outcome.status).toBe("degraded");
    expect(outcome.degraded).toContain("plan_degraded");
    expect(outcome.hasReport).toBe(true);
    expect(exitCodeOfStatus(outcome.status)).toBe(0);
  });

  it("fails when there is no report to show for the money", async () => {
    const world = createOfflineWorld({ host: HOST, hitsPerQuery: 0 });
    const harness = createHarness({
      world,
      maxRounds: 1,
      script: [turn(planAnswer()), turn(reportAnswer(citationFor(HOST)))],
    });

    const outcome = await startedOk(harness);

    expect(outcome.status).toBe("failed");
    expect(outcome.hasReport).toBe(false);
    expect(exitCodeOfStatus(outcome.status)).toBe(1);
  });

  it("cancels, and says so ahead of everything else, when asked before it begins", async () => {
    // The plan step still makes its model call before the round guard sees the
    // abort — the guard sits where a round would open, not in front of plan. So
    // this case proves "cancelled outranks a report", not "a cancelled run never
    // spent"; the cost of one call before the first guard is the same trade the
    // pipeline already makes for a round in flight.
    const world = createOfflineWorld({ host: HOST });
    const controller = new AbortController();
    controller.abort();
    const harness = createHarness({
      world,
      maxRounds: 1,
      signal: controller.signal,
      script: [turn(planAnswer()), turn(reportAnswer(citationFor(HOST)))],
    });

    const outcome = await startedOk(harness);

    expect(outcome.status).toBe("cancelled");
    // Cancelled outranks the report: a run called off is not a run that succeeded.
    expect(exitCodeOfStatus(outcome.status)).toBe(4);
  });
});
