import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";

import { cancelRun } from "../src/application/cancel-run.js";
import { createRun } from "../src/application/create-run.js";
import { appError } from "../src/domain/errors.js";
import { err } from "../src/domain/result.js";
import type { RunStore } from "../src/ports/run-store.js";
import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";
import { createFakeClock } from "./support/fake-clock.js";

const RUN_ID = "run_cancel0001";
const QUESTION = "what is being cancelled?";

function harness() {
  const clock = createFakeClock();
  const runs = createMemoryRunStore();
  const created = createRun(
    { store: runs, now: () => clock.now(), newRunId: () => RUN_ID },
    { question: QUESTION, budgetUsd: 0.5 },
  );
  assert.ok(created.ok);

  return { runs, clock, deps: { runs, clock } };
}

function statusOf(runs: RunStore): string {
  const snapshot = runs.getRun(RUN_ID);
  assert.ok(snapshot.ok);

  return snapshot.value.run.status;
}

function eventIdsOf(runs: RunStore): readonly string[] {
  const events = runs.listEvents(RUN_ID);
  assert.ok(events.ok);

  return events.value.map((event) => event.eventId);
}

describe("cancelRun", () => {
  it("writes the terminal status and answers with it", () => {
    const { runs, deps } = harness();

    const cancelled = cancelRun(deps, { runId: RUN_ID, reason: "SIGINT" });

    assert.ok(cancelled.ok);
    expect(cancelled.value).toBe("cancelled");
    expect(statusOf(runs)).toBe("cancelled");
  });

  it("cancels a run that never started, because queued may stop too", () => {
    const { runs, deps } = harness();
    assert.equal(statusOf(runs), "queued");

    const cancelled = cancelRun(deps, { runId: RUN_ID });

    assert.ok(cancelled.ok);
    expect(statusOf(runs)).toBe("cancelled");
  });

  it("is idempotent: a second signal writes nothing new and still says cancelled", () => {
    const { runs, deps } = harness();
    assert.ok(cancelRun(deps, { runId: RUN_ID }).ok);
    const afterFirst = eventIdsOf(runs);

    const again = cancelRun(deps, { runId: RUN_ID });

    assert.ok(again.ok);
    expect(again.value).toBe("cancelled");
    expect(eventIdsOf(runs)).toEqual(afterFirst);
  });

  it("never overwrites a verdict already in the log", () => {
    const { runs, clock, deps } = harness();
    assert.ok(
      runs.appendEvent(RUN_ID, {
        eventId: `${RUN_ID}:run:running`,
        at: clock.now(),
        payload: { type: "run.status", status: "running" },
      }).ok,
    );
    assert.ok(
      runs.appendEvent(RUN_ID, {
        eventId: `${RUN_ID}:run:succeeded`,
        at: clock.now(),
        payload: { type: "run.status", status: "succeeded" },
      }).ok,
    );
    const before = eventIdsOf(runs);

    const cancelled = cancelRun(deps, { runId: RUN_ID });

    assert.ok(cancelled.ok);
    // The operator arrived a moment too late: the run is what it is.
    expect(cancelled.value).toBe("succeeded");
    expect(eventIdsOf(runs)).toEqual(before);
  });

  it("catches a conflict the store raised and answers with the stored verdict", () => {
    const { runs, clock } = harness();
    assert.ok(
      runs.appendEvent(RUN_ID, {
        eventId: `${RUN_ID}:run:running`,
        at: clock.now(),
        payload: { type: "run.status", status: "running" },
      }).ok,
    );

    // The racing writer finishes the run *between* our read and our write, so the
    // conflict is genuine and the identity check happens after it, not before.
    const racing: RunStore = {
      ...runs,
      appendEvent: (runId, draft) => {
        if (draft.eventId === `${RUN_ID}:run:cancelled`) {
          runs.appendEvent(runId, {
            eventId: `${RUN_ID}:run:degraded`,
            at: clock.now(),
            payload: { type: "run.status", status: "degraded" },
          });

          return err(appError("E_STORE_CONFLICT", "the run already ended"));
        }

        return runs.appendEvent(runId, draft);
      },
    };

    const cancelled = cancelRun({ runs: racing, clock }, { runId: RUN_ID });

    assert.ok(cancelled.ok);
    expect(cancelled.value).toBe("degraded");
    expect(statusOf(runs)).toBe("degraded");
  });

  it("reports an unknown run instead of inventing one", () => {
    const { deps } = harness();

    const cancelled = cancelRun(deps, { runId: "run_nobody" });

    assert.ok(!cancelled.ok);
    expect(cancelled.error.code).toBe("E_STORE_NOT_FOUND");
  });
});
