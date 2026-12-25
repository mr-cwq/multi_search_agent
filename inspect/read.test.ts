import { describe, expect, it } from "vitest";

import { appError, describeEvent, failuresOf, inspectRun } from "@msa/core";

import { createHarness, startedOk } from "../run/support/harness.js";
import { createOfflineWorld } from "../run/support/offline.js";
import { oneRoundScript } from "../run/support/scripts.js";

/**
 * The inspect step of `gate:s4`, on its first day.
 *
 * `msa inspect` is a thin printer over `inspectRun` + `describeEvent`; this file
 * tests the seam it prints from, so a run that finished is readable as a run, a
 * status, its steps and its events. S4-08 grows this file: the `failures` block
 * that names the step, the code and the first time it failed.
 */
async function finishedRun(host: string) {
  const harness = createHarness({
    world: createOfflineWorld({ host }),
    maxRounds: 1,
    script: oneRoundScript(),
  });

  const outcome = await startedOk(harness);

  return { harness, outcome, view: inspectRun(harness.runs, harness.runId) };
}

describe("reading a finished run back", () => {
  it("resolves a run by id, with its status, steps and events", async () => {
    const { harness, outcome, view } = await finishedRun("inspect.fixture.test");

    expect(view.ok).toBe(true);
    if (!view.ok) {
      return;
    }

    expect(view.value.run.id).toBe(harness.runId);
    expect(view.value.run.status).toBe(outcome.status);
    expect(view.value.steps.length).toBeGreaterThan(0);
    expect(view.value.events.length).toBeGreaterThan(0);
    expect(view.value.events[0]?.payload.type).toBe("run.created");
  });

  it("describes every event as one non-empty sentence", async () => {
    const { view } = await finishedRun("inspect.sentences.test");

    expect(view.ok).toBe(true);
    if (!view.ok) {
      return;
    }

    for (const event of view.value.events) {
      // A payload with no sentence would be a row an operator cannot read at all.
      expect(describeEvent(event).length).toBeGreaterThan(0);
    }
  });
});

/**
 * The failures block S4-08 adds: a failed run has to be readable from one command,
 * and the three things a reader needs are the step, the code and the first time it
 * failed. The read model answers that; the CLI only prints what it says.
 */
describe("the failures block", () => {
  it("names the step, its attempts, its code and the first time it failed", async () => {
    const harness = createHarness({
      world: createOfflineWorld({ host: "inspect.failures.test" }),
      maxRounds: 1,
      script: oneRoundScript(),
      // Every attempt fails, so the plan step cannot come back: three transport
      // attempts (DEFAULT_RETRY), each of which may quote its rejection back once,
      // and then the run is over.
      modelFaults: Array.from({ length: 8 }, () => appError("E_LLM_TIMEOUT", "the model did not answer")),
    });

    const ran = await harness.start();
    // The run failing is the premise of the case, not an accident. A verdict is a
    // status, not an `Err`: the plan step failed and the run says so.
    expect(ran.ok).toBe(true);
    if (!ran.ok) {
      return;
    }
    expect(ran.value.status).toBe("failed");

    const view = inspectRun(harness.runs, harness.runId);
    expect(view.ok).toBe(true);
    if (!view.ok) {
      return;
    }

    const failures = failuresOf(view.value.steps, view.value.events);
    expect(failures).toHaveLength(1);

    const failure = failures[0];
    if (failure === undefined) {
      return;
    }

    expect(failure.kind).toBe("plan");
    // Three attempts, and the log's own count of them.
    expect(failure.attempts).toBe(3);
    expect(failure.code).toBe("E_LLM_TIMEOUT");

    const firstEnd = view.value.events.find(
      (event) => event.payload.type === "step.ended" && event.payload.outcome === "failed",
    );
    expect(firstEnd).toBeDefined();
    if (firstEnd === undefined || firstEnd.payload.type !== "step.ended") {
      return;
    }

    expect(failure.stepId).toBe(firstEnd.payload.stepId);
    // The first failure's clock, not the last retry's.
    expect(failure.at).toBe(firstEnd.at);
  });

  it("says nothing at all for a run that never failed", async () => {
    const { view } = await finishedRun("inspect.no-failures.test");

    expect(view.ok).toBe(true);
    if (!view.ok) {
      return;
    }

    expect(failuresOf(view.value.steps, view.value.events)).toHaveLength(0);
  });
});
