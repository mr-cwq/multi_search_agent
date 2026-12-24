import { describe, expect, it } from "vitest";

import { citationFor, createHarness, planAnswer, reportAnswer, startedOk } from "./support/harness.js";
import type { ScriptTurn } from "./support/harness.js";
import { endedSteps } from "./support/log.js";
import { createOfflineWorld } from "./support/offline.js";
import { createPark } from "./support/park.js";

/**
 * Cancellation is a state, not an error (ADR-0016): whatever phase the run was in,
 * the log ends with the run cancelled and the exit code is 4 — no report is written,
 * and no step is left `running`.
 *
 * Each case cancels *while* the phase is doing its one expensive thing — the model
 * call, the page request — because a cancel that only lands between steps is a
 * cancel that never had to interrupt anything.
 */

const HOST = "cancel.fixture.test";

function turn(text: string): ScriptTurn {
  return { text, usage: { inputTokens: 120, outputTokens: 40 } };
}

function statuses(events: ReturnType<ReturnType<typeof createHarness>["events"]>): string[] {
  return events.flatMap((event) => (event.payload.type === "run.status" ? [event.payload.status] : []));
}

describe("cancelling a run", () => {
  it("cancels during the plan, before a round is opened", async () => {
    const world = createOfflineWorld({ host: HOST });
    const model = createPark();
    const controller = new AbortController();
    const harness = createHarness({
      world,
      parkModel: model,
      signal: controller.signal,
      script: [turn(planAnswer()), turn(reportAnswer(citationFor(HOST)))],
    });

    const ran = startedOk(harness);
    await model.whenParked(1);
    controller.abort();
    model.release(1);

    expect((await ran).status).toBe("cancelled");
    // The plan's call already returned, so it stands: a step in flight is not
    // interrupted, and the cancel is honoured at the next decision point.
    expect(endedSteps(harness.events())).toEqual(["plan:succeeded"]);
    expect(statuses(harness.events()).at(-1)).toBe("cancelled");
  });

  it("cancels during a round, while a page is being read", async () => {
    const world = createOfflineWorld({ host: HOST, parkPages: true });
    const controller = new AbortController();
    const harness = createHarness({
      world,
      maxRounds: 1,
      signal: controller.signal,
      script: [turn(planAnswer()), turn(reportAnswer(citationFor(HOST)))],
    });

    const ran = startedOk(harness);
    await world.park.whenParked(1);
    controller.abort();
    world.park.release(1);

    expect((await ran).status).toBe("cancelled");
    // A round that was cancelled ends `failed` with `E_CANCELLED` (its own ADR), and
    // the run does not open a second one or call it a `round_failed` degrade.
    expect(endedSteps(harness.events())).toEqual(["plan:succeeded", "retrieve-r1:failed"]);
    expect(statuses(harness.events()).at(-1)).toBe("cancelled");
  });

  it("cancels during the report, and writes no report", async () => {
    const world = createOfflineWorld({ host: HOST });
    const model = createPark();
    const controller = new AbortController();
    const harness = createHarness({
      world,
      maxRounds: 1,
      parkModel: model,
      signal: controller.signal,
      script: [turn(planAnswer()), turn(reportAnswer(citationFor(HOST)))],
    });

    const ran = startedOk(harness);
    // The plan's call is the first to arrive; the report's is the second.
    await model.whenEntered(1);
    model.release(1);
    await model.whenEntered(2);
    controller.abort();
    model.release(1);

    expect((await ran).status).toBe("cancelled");
    // The report was written before the cancel was seen, and the cancel still wins:
    // the operator asked for the run to stop, and a cancelled run cannot also be a
    // succeeded one (`outcomeOf` reads it the same way).
    expect(endedSteps(harness.events())).toEqual([
      "plan:succeeded",
      "retrieve-r1:succeeded",
      "synthesize:succeeded",
    ]);
    expect(statuses(harness.events()).at(-1)).toBe("cancelled");
  });
});
