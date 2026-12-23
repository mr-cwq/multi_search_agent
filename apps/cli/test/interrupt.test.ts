import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";

import { appError, createMemoryRunStore, createRun, createSystemClock, err } from "@msa/core";
import type { RunStore } from "@msa/core";

import { createInterrupt } from "../src/interrupt.js";

const QUESTION = "what happens when you press Ctrl-C?";

function harness() {
  const runs = createMemoryRunStore();
  const clock = createSystemClock();
  const created = createRun(
    { store: runs, now: () => clock.now(), newRunId: () => "run_interrupt1" },
    { question: QUESTION, budgetUsd: 0.2 },
  );
  assert.ok(created.ok);

  const runId = created.value.run.id;
  const controller = new AbortController();
  const warnings: string[] = [];
  const interrupt = createInterrupt({
    runs,
    clock,
    runId,
    controller,
    warn: (line) => {
      warnings.push(line);
    },
  });

  return { runs, runId, controller, warnings, interrupt };
}

function statusOf(runs: RunStore, runId: string): string {
  const snapshot = runs.getRun(runId);
  assert.ok(snapshot.ok);

  return snapshot.value.run.status;
}

function eventIdsOf(runs: RunStore, runId: string): readonly string[] {
  const events = runs.listEvents(runId);
  assert.ok(events.ok);

  return events.value.map((event) => event.eventId);
}

describe("the Ctrl-C handler", () => {
  it("writes the verdict before it aborts, so the abort's unwind cannot orphan the run", () => {
    const { runs, runId, controller, interrupt } = harness();

    let statusWhenAborted = "";
    controller.signal.addEventListener("abort", () => {
      statusWhenAborted = statusOf(runs, runId);
    });

    interrupt("SIGINT");

    expect(controller.signal.aborted).toBe(true);
    expect(statusWhenAborted).toBe("cancelled");
    expect(statusOf(runs, runId)).toBe("cancelled");
  });

  it("is idempotent: a second Ctrl-C writes nothing and keeps the same verdict", () => {
    const { runs, runId, interrupt } = harness();

    interrupt("SIGINT");
    const afterFirst = eventIdsOf(runs, runId);

    interrupt("SIGINT");

    expect(eventIdsOf(runs, runId)).toEqual(afterFirst);
    expect(statusOf(runs, runId)).toBe("cancelled");
  });

  it("does not overwrite a verdict the run reached first", () => {
    const { runs, runId, controller, interrupt } = harness();
    assert.ok(
      runs.appendEvent(runId, {
        eventId: `${runId}:run:running`,
        at: Date.now(),
        payload: { type: "run.status", status: "running" },
      }).ok,
    );
    assert.ok(
      runs.appendEvent(runId, {
        eventId: `${runId}:run:succeeded`,
        at: Date.now(),
        payload: { type: "run.status", status: "succeeded" },
      }).ok,
    );
    const before = eventIdsOf(runs, runId);

    interrupt("SIGINT");

    // The operator was a moment late. The run stays what it is, the work still
    // stops, and nothing is reported as a failure.
    expect(statusOf(runs, runId)).toBe("succeeded");
    expect(eventIdsOf(runs, runId)).toEqual(before);
    expect(controller.signal.aborted).toBe(true);
  });

  it("still stops the work when the verdict could not be written, and says why", () => {
    const { runs, runId, controller, warnings } = harness();
    const unreadable: RunStore = {
      ...runs,
      getRun: () => err(appError("E_STORE_BUSY", "the database is locked")),
    };
    const interrupt = createInterrupt({
      runs: unreadable,
      clock: createSystemClock(),
      runId,
      controller,
      warn: (line) => {
        warnings.push(line);
      },
    });

    interrupt("SIGINT");

    // Nothing was recorded, but the money is still being spent: the work stops
    // anyway, and stderr says the log will not show a cancel.
    expect(controller.signal.aborted).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("E_STORE_BUSY");
  });
});
