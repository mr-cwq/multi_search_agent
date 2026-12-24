import { describe, expect, it } from "vitest";

import { appError } from "../packages/core/src/domain/errors.js";

import { citationFor, createHarness, planAnswer, reportAnswer, startedOk } from "./support/harness.js";
import type { ScriptTurn } from "./support/harness.js";
import { endedEvents, retriedEvents } from "./support/log.js";
import { createOfflineWorld } from "./support/offline.js";

/**
 * What the scheduler does with a failure, decided by what kind of failure it was
 * (ADR-0007): a world that hiccuped is tried twice with a widening wait, an answer
 * that made no sense is repaired once, and a decision is never re-asked.
 *
 * The suite writes each of the three into the run through the seams production
 * uses — a port that says "timed out", a script whose text is not a report — and
 * then asks the log, which is the only place the decision is visible.
 */

const HOST = "retry.fixture.test";

function turn(text: string): ScriptTurn {
  return { text, usage: { inputTokens: 120, outputTokens: 40 } };
}

/** A report the contract refuses: no JSON object anywhere in the answer. */
const NOT_A_REPORT = "I would rather not answer that.";

describe("retrying", () => {
  it("gives a transport failure two more attempts, waiting 500ms and then 1s", async () => {
    const world = createOfflineWorld({ host: HOST });
    const harness = createHarness({
      world,
      maxRounds: 1,
      // The first two calls never reach the model: the provider timed out.
      modelFaults: [
        appError("E_LLM_TIMEOUT", "the model did not answer in time"),
        appError("E_LLM_TIMEOUT", "the model did not answer in time"),
      ],
      script: [turn(planAnswer()), turn(reportAnswer(citationFor(HOST)))],
    });

    const outcome = await startedOk(harness);

    expect(outcome.status).toBe("succeeded");
    expect(retriedEvents(harness.events())).toEqual([
      { stepId: "plan", retryClass: "transport", delayMs: 500, cause: "E_LLM_TIMEOUT" },
      { stepId: "plan", retryClass: "transport", delayMs: 1_000, cause: "E_LLM_TIMEOUT" },
    ]);
    // The waits are the fake clock's, so the third attempt is milliseconds away in
    // wall time even though the run believes it waited a second and a half. The
    // last number is not the retry: it is the politeness gap before the page.
    expect(harness.clock.waits).toEqual([500, 1_000, 300]);
    // Each attempt closes the step, so the plan's log is two failures and then the
    // success — and the success is the third attempt, not a fresh step.
    const plan = endedEvents(harness.events()).filter((ended) => ended.stepId === "plan");
    expect(plan.map((ended) => ended.outcome)).toEqual(["failed", "failed", "succeeded"]);
    expect(plan.at(-1)).toEqual({ stepId: "plan", outcome: "succeeded", attempts: 3, code: null });
  });

  it("repairs a report the model got wrong once, and does not wait to do it", async () => {
    const world = createOfflineWorld({ host: HOST });
    const harness = createHarness({
      world,
      maxRounds: 1,
      // Two turns are one attempt: the answer, then the repair the step asks for
      // itself. The step ran out of repairs, so the scheduler asked once more.
      script: [
        turn(planAnswer()),
        turn(NOT_A_REPORT),
        turn(NOT_A_REPORT),
        turn(NOT_A_REPORT),
        turn(reportAnswer(citationFor(HOST))),
      ],
    });

    const outcome = await startedOk(harness);

    expect(outcome.status).toBe("succeeded");
    expect(retriedEvents(harness.events())).toEqual([
      { stepId: "synthesize", retryClass: "semantic", delayMs: 0, cause: "E_LLM_SCHEMA" },
    ]);
    // A repair is a fresh question, not a cooled-down socket: the scheduler records
    // `delayMs: 0` and asks the clock for nothing. The 300 below is the host gap.
    expect(harness.clock.waits).toEqual([300]);
    // Five turns: plan, four synthesis calls — two attempts of two calls each.
    expect(harness.scriptCursor()).toBe(5);
  });

  it("does not retry a run that has nothing to read", async () => {
    const world = createOfflineWorld({ host: HOST, hitsPerQuery: 0 });
    const harness = createHarness({
      world,
      maxRounds: 1,
      script: [turn(planAnswer()), turn(reportAnswer(citationFor(HOST)))],
    });

    const outcome = await startedOk(harness);

    expect(outcome.status).toBe("failed");
    // A run with no evidence is a policy answer, not an accident: asking again
    // spends money to be told the same thing.
    expect(endedEvents(harness.events()).at(-1)?.code).toBe("E_NO_EVIDENCE");
    expect(retriedEvents(harness.events())).toEqual([]);
    expect(harness.clock.waits).toEqual([]);
  });
});
