import { describe, expect, it } from "vitest";

import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";
import { createRun } from "../src/application/create-run.js";
import { exportedEvents } from "../src/application/export-run.js";
import { failuresOf } from "../src/application/step-failures.js";
import type { Step } from "../src/domain/run.js";
import type { RunStore } from "../src/ports/run-store.js";

/**
 * The two reads S4-08 adds, on a log written by the store's own table rather than
 * by hand-made literals: `failuresOf` (what `inspect` prints) and `exportedEvents`
 * (what `export` writes).
 *
 * The fixture is the shortest run that can fail: one plan step, two attempts, both
 * refused by the provider.
 */
function storeWithRun(): { readonly store: RunStore; readonly runId: string } {
  const store = createMemoryRunStore();
  const created = createRun({ store, now: () => 1_766_402_000_000, newRunId: () => "run_export" }, {
    question: "why did the model not answer?",
    budgetUsd: 0.3,
  });
  if (!created.ok) {
    throw new Error(`createRun: ${created.error.code}`);
  }

  return { store, runId: created.value.run.id };
}

function appendFailure(store: RunStore, runId: string): void {
  const step: Step = {
    id: "plan",
    runId,
    kind: "plan",
    inputHash: "sha256:plan",
    status: "pending",
    attempts: 0,
    createdAt: 1_766_402_001_000,
  };

  const appended = [
    store.appendEvent(runId, { eventId: "e2", at: 1_766_402_001_000, payload: { type: "run.status", status: "running" } }),
    store.appendEvent(runId, { eventId: "e3", at: 1_766_402_001_000, payload: { type: "step.created", step } }),
    store.appendEvent(runId, {
      eventId: "e4",
      at: 1_766_402_002_000,
      payload: { type: "step.status", stepId: step.id, status: "running", attempts: 1 },
    }),
    store.appendEvent(runId, {
      eventId: "e5",
      at: 1_766_402_003_000,
      payload: {
        type: "step.ended",
        stepId: step.id,
        outcome: "failed",
        code: "E_LLM_TIMEOUT",
        attempts: 1,
        detail: "the model did not answer at https://llm.example.test/v1/chat",
      },
    }),
    store.appendEvent(runId, {
      eventId: "e6",
      at: 1_766_402_004_000,
      payload: {
        type: "step.retried",
        stepId: step.id,
        attempt: 2,
        retryClass: "transport",
        delayMs: 500,
        cause: "E_LLM_TIMEOUT",
      },
    }),
    store.appendEvent(runId, {
      eventId: "e7",
      at: 1_766_402_005_000,
      payload: { type: "step.status", stepId: step.id, status: "running", attempts: 2 },
    }),
    store.appendEvent(runId, {
      eventId: "e8",
      at: 1_766_402_006_000,
      payload: { type: "step.ended", stepId: step.id, outcome: "failed", code: "E_LLM_TIMEOUT", attempts: 2 },
    }),
    store.appendEvent(runId, { eventId: "e9", at: 1_766_402_007_000, payload: { type: "run.status", status: "failed" } }),
  ];

  for (const result of appended) {
    if (!result.ok) {
      throw new Error(`append: ${result.error.code} ${result.error.message}`);
    }
  }
}

function read(store: RunStore, runId: string) {
  const snapshot = store.getRun(runId);
  if (!snapshot.ok) {
    throw new Error(`getRun: ${snapshot.error.code}`);
  }

  const events = store.listEvents(runId);
  if (!events.ok) {
    throw new Error(`listEvents: ${events.error.code}`);
  }

  return { steps: snapshot.value.steps, events: events.value };
}

describe("the failures of a run", () => {
  it("reports the first failure's clock, code and detail, with the attempts it took", () => {
    const { store, runId } = storeWithRun();
    appendFailure(store, runId);

    const { steps, events } = read(store, runId);
    const failures = failuresOf(steps, events);

    expect(failures).toHaveLength(1);
    const failure = failures[0];
    expect(failure?.stepId).toBe("plan");
    expect(failure?.kind).toBe("plan");
    expect(failure?.attempts).toBe(2);
    // The first `step.ended: failed`, not the second: 1_766_402_003_000.
    expect(failure?.at).toBe(1_766_402_003_000);
    expect(failure?.code).toBe("E_LLM_TIMEOUT");
    expect(failure?.detail).toBe("the model did not answer at https://llm.example.test/v1/chat");
  });

  it("says nothing for a run whose steps never failed", () => {
    const { store, runId } = storeWithRun();

    const { steps, events } = read(store, runId);

    expect(failuresOf(steps, events)).toHaveLength(0);
  });
});

describe("exporting a log", () => {
  it("answers the whole log in seq order, and refuses an id it never had", () => {
    const { store, runId } = storeWithRun();
    appendFailure(store, runId);

    const exported = exportedEvents(store, runId);
    expect(exported.ok).toBe(true);
    if (!exported.ok) {
      return;
    }

    // run.created plus the eight rows above.
    expect(exported.value.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

    const missing = exportedEvents(store, "run_missing");
    expect(missing.ok).toBe(false);
    if (missing.ok) {
      return;
    }

    expect(missing.error.code).toBe("E_STORE_NOT_FOUND");
  });
});
