import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";

import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";
import { beatRun } from "../src/application/heartbeat.js";
import type { Run } from "../src/domain/run.js";
import type { RunStore } from "../src/ports/run-store.js";
import { createFakeClock } from "./support/fake-clock.js";

/**
 * A heartbeat is a lease, not progress: it is the only thing that lets a live
 * process say "do not resume me" while a step is waiting on a slow host. So what
 * matters is that it is written, that its id cannot repeat, and that it stops
 * when the run does.
 */

const RUN_ID = "run_heartbeat01";

function harness(status: Run["status"] = "running") {
  const runs = createMemoryRunStore();
  const clock = createFakeClock();
  const run: Run = {
    id: RUN_ID,
    question: "is anybody home",
    status: "queued",
    createdAt: clock.now(),
    constraints: { maxRounds: 1, budgetUsd: 0.1 },
  };
  assert.ok(runs.createRun(run).ok);

  if (status !== "queued") {
    const moved = runs.appendEvent(RUN_ID, {
      eventId: `${RUN_ID}:run:${status}`,
      at: clock.now(),
      payload: { type: "run.status", status },
    });
    assert.ok(moved.ok);
  }

  return { runs, clock, deps: { runs, clock } };
}

function ids(runs: RunStore): readonly string[] {
  const events = runs.listEvents(RUN_ID);
  assert.ok(events.ok);

  return events.value.map((event) => event.eventId);
}

describe("beatRun", () => {
  it("writes one heartbeat with one clock, so liveness has one answer", () => {
    const { clock, deps } = harness();
    clock.advance(5_000);

    const beat = beatRun(deps, RUN_ID);

    assert.ok(beat.ok);
    assert.ok(beat.value !== null);
    expect(beat.value.eventId).toBe(`${RUN_ID}:heartbeat:1`);
    expect(beat.value.payload).toEqual({ type: "run.heartbeat", at: clock.now() });
  });

  it("counts the beats already in the log, so a restart cannot reuse an id", () => {
    const { clock, deps } = harness();
    assert.ok(beatRun(deps, RUN_ID).ok);
    clock.advance(5_000);
    assert.ok(beatRun(deps, RUN_ID).ok);
    clock.advance(5_000);

    const third = beatRun(deps, RUN_ID);

    assert.ok(third.ok);
    expect(third.value?.eventId).toBe(`${RUN_ID}:heartbeat:3`);
    expect(ids(deps.runs).filter((id) => id.includes(":heartbeat:"))).toEqual([
      `${RUN_ID}:heartbeat:1`,
      `${RUN_ID}:heartbeat:2`,
      `${RUN_ID}:heartbeat:3`,
    ]);
  });

  it("stops beating once the run is over, because a lease on a finished run is a lie", () => {
    const { deps } = harness("cancelled");
    const before = ids(deps.runs);

    const beat = beatRun(deps, RUN_ID);

    assert.ok(beat.ok);
    expect(beat.value).toBeNull();
    expect(ids(deps.runs)).toEqual(before);
  });
});
