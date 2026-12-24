import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";

import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";
import { createMemoryStepOutputStore } from "../src/adapters/memory/step-output-store.js";
import { DEFAULT_STALE_AFTER_MS, resumeRun } from "../src/application/resume-run.js";
import type { ResumeDeps } from "../src/application/resume-run.js";
import { STEP_OUTPUT_SCHEMA_VERSION } from "../src/domain/step-output.js";
import type { Run, Step, StepKind } from "../src/domain/run.js";
import type { RunStore } from "../src/ports/run-store.js";
import type { StepOutputStore } from "../src/ports/step-output-store.js";
import { createFakeClock } from "./support/fake-clock.js";

const RUN_ID = "run_resume0001";
const QUESTION = "what survives a killed process?";

interface Harness {
  readonly runs: RunStore;
  readonly outputs: StepOutputStore;
  readonly clock: ReturnType<typeof createFakeClock>;
  readonly deps: ResumeDeps;
}

function harness(status: Run["status"] = "queued"): Harness {
  const clock = createFakeClock();
  const runs = createMemoryRunStore();
  const outputs = createMemoryStepOutputStore();

  const run: Run = {
    id: RUN_ID,
    question: QUESTION,
    status,
    createdAt: clock.now(),
    constraints: { maxRounds: 2, budgetUsd: 0.3 },
  };
  assert.ok(runs.createRun(run).ok);

  return { runs, outputs, clock, deps: { runs, outputs, clock } };
}

function append(
  runs: RunStore,
  clock: ReturnType<typeof createFakeClock>,
  eventId: string,
  payload: Parameters<RunStore["appendEvent"]>[1]["payload"],
): void {
  const written = runs.appendEvent(RUN_ID, { eventId, at: clock.now(), payload });
  assert.ok(written.ok, written.ok ? "" : written.error.message);
}

/** A started run, which is where any step can exist. */
function started(h: Harness): Harness {
  append(h.runs, h.clock, `${RUN_ID}:run:running`, { type: "run.status", status: "running" });

  return h;
}

function step(h: Harness, id: string, kind: StepKind, status: Step["status"], attempts = 1): void {
  const created: Step = {
    id,
    runId: RUN_ID,
    kind,
    inputHash: `hash-${id}`,
    status,
    attempts,
    createdAt: h.clock.now(),
  };
  append(h.runs, h.clock, `${RUN_ID}:${id}:created`, { type: "step.created", step: created });
}

function running(h: Harness, id: string, attempts = 1): void {
  append(h.runs, h.clock, `${RUN_ID}:${id}:running:${String(attempts)}`, {
    type: "step.status",
    stepId: id,
    status: "running",
    attempts,
  });
}

function ended(
  h: Harness,
  id: string,
  outcome: "succeeded" | "failed" | "skipped",
  options: { attempts?: number; code?: "E_FETCH_FAILED" } = {},
): void {
  const attempts = options.attempts ?? 1;
  append(h.runs, h.clock, `${RUN_ID}:${id}:ended:${String(attempts)}`, {
    type: "step.ended",
    stepId: id,
    outcome,
    attempts,
    ...(options.code === undefined ? {} : { code: options.code }),
  });
}

function storeOutput(h: Harness, id: string, kind: StepKind): void {
  const stored = h.outputs.put({
    runId: RUN_ID,
    stepId: id,
    kind,
    inputHash: `hash-${id}`,
    schemaVersion: STEP_OUTPUT_SCHEMA_VERSION,
    payload: { queries: ["a"] },
    createdAt: h.clock.now(),
  });
  assert.ok(stored.ok);
}

function eventIds(h: Harness): readonly string[] {
  const events = h.runs.listEvents(RUN_ID);
  assert.ok(events.ok);

  return events.value.map((event) => event.eventId);
}

function stepOf(h: Harness, id: string): Step {
  const snapshot = h.runs.getRun(RUN_ID);
  assert.ok(snapshot.ok);

  const found = snapshot.value.steps.find((candidate) => candidate.id === id);
  assert.ok(found !== undefined, `step ${id} is missing`);

  return found;
}

describe("resumeRun", () => {
  it("answers a finished run with its status and writes nothing", () => {
    const h = harness();
    h.clock.advance(60_000);
    append(h.runs, h.clock, `${RUN_ID}:run:cancelled`, { type: "run.status", status: "cancelled" });
    const before = eventIds(h);

    const resumed = resumeRun(h.deps, { runId: RUN_ID });

    assert.ok(resumed.ok);
    expect(resumed.value).toEqual({ kind: "finished", runId: RUN_ID, status: "cancelled" });
    expect(eventIds(h)).toEqual(before);
  });

  it("refuses a run whose log moved inside the window, and writes nothing", () => {
    const h = started(harness());
    h.clock.advance(DEFAULT_STALE_AFTER_MS - 1_000);
    const before = eventIds(h);

    const resumed = resumeRun(h.deps, { runId: RUN_ID });

    assert.ok(!resumed.ok);
    expect(resumed.error.code).toBe("E_STORE_BUSY");
    expect(resumed.error.details?.["reason"]).toBe("run_alive");
    expect(eventIds(h)).toEqual(before);
  });

  it("resumes once the log has stood still for the whole window", () => {
    const h = started(harness());
    h.clock.advance(DEFAULT_STALE_AFTER_MS);

    const resumed = resumeRun(h.deps, { runId: RUN_ID });

    assert.ok(resumed.ok);
    expect(resumed.value.kind).toBe("resume");
  });

  it("resumes a queued run without asking who owns it, because nobody does yet", () => {
    const h = harness("queued");

    const resumed = resumeRun(h.deps, { runId: RUN_ID });

    assert.ok(resumed.ok);
    expect(resumed.value).toEqual({ kind: "resume", runId: RUN_ID, reclaimed: [], reopened: [] });
  });

  it("leaves a finished step whose output is stored alone, and writes no event for it", () => {
    const h = started(harness());
    step(h, "plan", "plan", "pending");
    running(h, "plan");
    ended(h, "plan", "succeeded");
    storeOutput(h, "plan", "plan");
    h.clock.advance(DEFAULT_STALE_AFTER_MS);
    const before = eventIds(h);

    const resumed = resumeRun(h.deps, { runId: RUN_ID });

    assert.ok(resumed.ok);
    expect(eventIds(h)).toEqual(before);
    expect(stepOf(h, "plan").status).toBe("succeeded");
  });

  it("reopens a succeeded step whose output is gone instead of trusting the event", () => {
    const h = started(harness());
    step(h, "plan", "plan", "pending");
    running(h, "plan");
    ended(h, "plan", "succeeded");
    h.clock.advance(DEFAULT_STALE_AFTER_MS);

    const resumed = resumeRun(h.deps, { runId: RUN_ID });

    assert.ok(resumed.ok);
    assert.ok(resumed.value.kind === "resume");
    expect(resumed.value.reopened).toEqual(["plan"]);

    const plan = stepOf(h, "plan");
    expect(plan.status).toBe("pending");
    expect(plan.attempts).toBe(2);

    const events = h.runs.listEvents(RUN_ID);
    assert.ok(events.ok);
    const reopened = events.value.at(-1);
    expect(reopened?.payload).toEqual({
      type: "step.reopened",
      stepId: "plan",
      attempt: 2,
      cause: "output_missing",
    });
  });

  it("closes an in-flight attempt as failed and retries it, because its process is gone", () => {
    const h = started(harness());
    step(h, "retrieve-r1", "retrieve", "pending");
    running(h, "retrieve-r1");
    h.clock.advance(DEFAULT_STALE_AFTER_MS);

    const resumed = resumeRun(h.deps, { runId: RUN_ID });

    assert.ok(resumed.ok);
    assert.ok(resumed.value.kind === "resume");
    expect(resumed.value.reclaimed).toEqual(["retrieve-r1"]);

    const events = h.runs.listEvents(RUN_ID);
    assert.ok(events.ok);
    const tail = events.value.slice(-2).map((event) => event.payload);
    expect(tail).toEqual([
      {
        type: "step.ended",
        stepId: "retrieve-r1",
        outcome: "failed",
        code: "E_INTERNAL",
        attempts: 1,
        detail: "the attempt's process stopped before it answered; the resumer closed it",
      },
      {
        type: "step.retried",
        stepId: "retrieve-r1",
        attempt: 2,
        retryClass: "transport",
        delayMs: 0,
        cause: "E_INTERNAL",
      },
    ]);
    expect(stepOf(h, "retrieve-r1")).toMatchObject({ status: "pending", attempts: 2 });
  });

  it("retries a failed step under the code it actually ended with", () => {
    const h = started(harness());
    step(h, "retrieve-r1", "retrieve", "pending");
    running(h, "retrieve-r1");
    ended(h, "retrieve-r1", "failed", { code: "E_FETCH_FAILED" });
    h.clock.advance(DEFAULT_STALE_AFTER_MS);

    const resumed = resumeRun(h.deps, { runId: RUN_ID });

    assert.ok(resumed.ok);

    const events = h.runs.listEvents(RUN_ID);
    assert.ok(events.ok);
    expect(events.value.at(-1)?.payload).toMatchObject({
      type: "step.retried",
      stepId: "retrieve-r1",
      attempt: 2,
      cause: "E_FETCH_FAILED",
    });
    expect(stepOf(h, "retrieve-r1").status).toBe("pending");
  });

  it("is idempotent: a second resume of the repaired log writes nothing new", () => {
    const h = started(harness());
    step(h, "retrieve-r1", "retrieve", "pending");
    running(h, "retrieve-r1");
    h.clock.advance(DEFAULT_STALE_AFTER_MS);
    assert.ok(resumeRun(h.deps, { runId: RUN_ID }).ok);
    const afterFirst = eventIds(h);
    // The repair itself is fresh, so the second operator's resume has to wait out
    // the same window any live log would be given.
    h.clock.advance(DEFAULT_STALE_AFTER_MS);

    const again = resumeRun(h.deps, { runId: RUN_ID });

    assert.ok(again.ok);
    expect(eventIds(h)).toEqual(afterFirst);
  });

  it("does not touch a step that never started", () => {
    const h = started(harness());
    step(h, "plan", "plan", "pending");
    h.clock.advance(DEFAULT_STALE_AFTER_MS);
    const before = eventIds(h);

    const resumed = resumeRun(h.deps, { runId: RUN_ID });

    assert.ok(resumed.ok);
    expect(eventIds(h)).toEqual(before);
    expect(stepOf(h, "plan").status).toBe("pending");
  });
});
