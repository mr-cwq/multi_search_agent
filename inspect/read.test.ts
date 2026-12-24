import { describe, expect, it } from "vitest";

import { describeEvent, inspectRun } from "@msa/core";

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
      expect(describeEvent(event).length, `${event.payload.type} has no sentence`).toBeGreaterThan(0);
    }
  });
});
