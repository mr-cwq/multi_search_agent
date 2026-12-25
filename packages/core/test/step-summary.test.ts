import { describe, expect, it } from "vitest";

import { stepSummaryOf, stepTimingsOf } from "../src/application/step-summary.js";
import type { RunEvent } from "../src/domain/run-event.js";

/**
 * The per-step line, read out of the log it summarises.
 *
 * Every expectation here is a number the log already states: the `ms` is the gap
 * between an attempt's own `running` and its `ended`, the `microUsd` is the usage
 * that same event carries. Nothing is measured a second way, which is the whole
 * reason this function takes events instead of a stopwatch.
 */

const STEP = "retrieve-r1";

function event(seq: number, at: number, payload: RunEvent["payload"]): RunEvent {
  return { eventId: `e${String(seq)}`, runId: "run_1", seq, at, payload };
}

function created(at: number): RunEvent {
  return event(1, at, {
    type: "step.created",
    step: {
      id: STEP,
      runId: "run_1",
      kind: "retrieve",
      inputHash: "hash",
      status: "pending",
      attempts: 1,
      createdAt: at,
    },
  });
}

function running(seq: number, at: number, attempt: number): RunEvent {
  return event(seq, at, { type: "step.status", stepId: STEP, status: "running", attempts: attempt });
}

function ended(
  seq: number,
  at: number,
  attempt: number,
  outcome: "succeeded" | "failed" | "skipped",
  extra: { code?: "E_FETCH_TIMEOUT" | "E_FETCH_BLOCKED"; detail?: string; microUsd?: number } = {},
): RunEvent {
  return event(seq, at, {
    type: "step.ended",
    stepId: STEP,
    outcome,
    attempts: attempt,
    ...(extra.code === undefined ? {} : { code: extra.code }),
    ...(extra.detail === undefined ? {} : { detail: extra.detail }),
    ...(extra.microUsd === undefined
      ? {}
      : { usage: { inputTokens: 10, outputTokens: 5, microUsd: extra.microUsd }, pricingVersion: "test" }),
  });
}

const RETRIEVE = { kind: "retrieve" as const, round: 1 };
const FALLBACK = { attempts: 0, ms: 7 };

describe("stepSummaryOf", () => {
  it("measures a successful attempt from its own running event, with no code", () => {
    const summary = stepSummaryOf(
      [created(1_000), running(2, 1_100, 1), ended(3, 1_950, 1, "succeeded", { microUsd: 40 })],
      STEP,
      RETRIEVE,
      FALLBACK,
    );

    expect(summary).toEqual({
      kind: "retrieve",
      round: 1,
      outcome: "succeeded",
      attempts: 1,
      ms: 850,
      microUsd: 40,
    });
    expect("code" in summary).toBe(false);
  });

  it("carries the code and the detail of a failed attempt", () => {
    const summary = stepSummaryOf(
      [
        created(1_000),
        running(2, 1_100, 2),
        ended(3, 1_300, 2, "failed", { code: "E_FETCH_BLOCKED", detail: "robots refused" }),
      ],
      STEP,
      RETRIEVE,
      FALLBACK,
    );

    expect(summary).toMatchObject({
      outcome: "failed",
      attempts: 2,
      ms: 200,
      microUsd: 0,
      code: "E_FETCH_BLOCKED",
      detail: "robots refused",
    });
  });

  it("takes the address out of the detail while keeping the sentence", () => {
    const summary = stepSummaryOf(
      [
        created(1_000),
        running(2, 1_100, 1),
        ended(3, 1_200, 1, "failed", {
          code: "E_FETCH_BLOCKED",
          detail: "page https://example.test/a/b?c=1 under C:\\Users\\someone\\pages refused",
        }),
      ],
      STEP,
      RETRIEVE,
      FALLBACK,
    );

    expect(summary.detail).toBe("page *** under *** refused");
    expect(summary.detail).not.toContain("example.test");
    expect(summary.detail).not.toContain("Users");
  });

  it("measures the second attempt against its own running event, not the first's", () => {
    const summary = stepSummaryOf(
      [
        created(1_000),
        running(2, 1_100, 1),
        ended(3, 1_400, 1, "failed", { code: "E_FETCH_TIMEOUT" }),
        running(4, 5_000, 2),
        ended(5, 5_500, 2, "succeeded"),
      ],
      STEP,
      RETRIEVE,
      FALLBACK,
    );

    expect(summary.attempts).toBe(2);
    expect(summary.ms).toBe(500);
  });

  it("falls back to the caller's clock and code when the attempt left no step.ended", () => {
    const summary = stepSummaryOf([created(1_000), running(2, 1_100, 1)], STEP, RETRIEVE, {
      attempts: 1,
      ms: 33,
      code: "E_CANCELLED",
    });

    expect(summary).toEqual({
      kind: "retrieve",
      round: 1,
      outcome: "failed",
      attempts: 1,
      ms: 33,
      microUsd: 0,
      code: "E_CANCELLED",
    });
  });

  it("takes the attempt count from the log even when the end is missing", () => {
    const summary = stepSummaryOf([created(1_000), running(2, 1_100, 3)], STEP, RETRIEVE, {
      attempts: 1,
      ms: 33,
    });

    expect(summary.attempts).toBe(3);
  });

  it("ignores another step's events", () => {
    const summary = stepSummaryOf(
      [
        created(1_000),
        running(2, 1_100, 1),
        ended(3, 1_400, 1, "succeeded"),
        event(4, 1_500, { type: "step.status", stepId: "plan", status: "running", attempts: 1 }),
      ],
      STEP,
      RETRIEVE,
      FALLBACK,
    );

    expect(summary.outcome).toBe("succeeded");
    expect(summary.ms).toBe(300);
  });
});

describe("stepTimingsOf", () => {
  it("measures each step against its own start and end, in the order the steps were made", () => {
    const other = "plan-r1";
    const events: RunEvent[] = [
      created(1_000),
      event(2, 1_010, { type: "step.status", stepId: other, status: "running", attempts: 1 }),
      running(3, 1_100, 1),
      event(4, 1_200, { type: "step.ended", stepId: other, outcome: "succeeded", attempts: 1 }),
      ended(5, 1_400, 1, "succeeded"),
    ];

    expect(stepTimingsOf([{ id: other }, { id: STEP }], events)).toEqual([
      { stepId: other, ms: 190 },
      { stepId: STEP, ms: 300 },
    ]);
  });

  it("says null rather than zero when a step never ended", () => {
    // A bar of width zero would be a claim that the step took no time; a step whose
    // `step.ended` never reached the log has no duration to draw at all.
    const timings = stepTimingsOf([{ id: STEP }], [created(1_000), running(2, 1_100, 1)]);

    expect(timings).toEqual([{ stepId: STEP, ms: null }]);
  });

  it("says null when the end is there but no start precedes it", () => {
    // `step.created` is the start when nothing says `running`, so a log whose first
    // line for this step is the end is the only way an end has no start — and even
    // then the duration is unknown rather than zero.
    const timings = stepTimingsOf([{ id: STEP }], [ended(2, 1_400, 1, "succeeded")]);

    expect(timings[0]?.ms).toBeNull();
  });

  it("floors a negative gap at zero, so a clock that steps back cannot make time run backwards", () => {
    const timings = stepTimingsOf(
      [{ id: STEP }],
      [created(1_000), running(2, 2_000, 1), ended(3, 1_500, 1, "succeeded")],
    );

    expect(timings).toEqual([{ stepId: STEP, ms: 0 }]);
  });
});
