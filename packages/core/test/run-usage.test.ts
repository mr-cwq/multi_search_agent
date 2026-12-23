import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { usageOf } from "../src/application/run-usage.js";
import type { RunEvent, RunEventPayload } from "../src/domain/run-event.js";

/**
 * The spend of a run is derived from its events, so this is the only way to
 * read it and the only thing a report or a metric may use. If this file and the
 * log ever disagreed, the log would be right.
 */

const AT = 1766400000000;

function eventsOf(payloads: readonly RunEventPayload[]): RunEvent[] {
  return payloads.map((payload, index) => ({
    runId: "run_01",
    seq: index + 1,
    eventId: `ev_${String(index + 1)}`,
    at: AT + index,
    payload,
  }));
}

describe("what a run has spent", () => {
  it("costs nothing until something has ended and said so", () => {
    const spend = usageOf(
      eventsOf([
        { type: "run.status", status: "running" },
        { type: "step.ended", stepId: "step_01", outcome: "skipped", attempts: 1 },
      ]),
    );

    assert.deepEqual(spend, { inputTokens: 0, outputTokens: 0, microUsd: 0 });
  });

  it("adds up both attempts of a step that had to be retried", () => {
    const spend = usageOf(
      eventsOf([
        {
          type: "step.ended",
          stepId: "step_01",
          outcome: "failed",
          code: "E_LLM_TIMEOUT",
          attempts: 1,
          usage: { inputTokens: 900, outputTokens: 0, microUsd: 2700 },
          pricingVersion: "prices-2026-12",
        },
        {
          type: "step.retried",
          stepId: "step_01",
          attempt: 2,
          retryClass: "transport",
          delayMs: 500,
          cause: "E_LLM_TIMEOUT",
        },
        {
          type: "step.ended",
          stepId: "step_01",
          outcome: "succeeded",
          attempts: 2,
          usage: { inputTokens: 1200, outputTokens: 300, microUsd: 3550 },
          pricingVersion: "prices-2026-12",
        },
      ]),
    );

    assert.deepEqual(
      spend,
      { inputTokens: 2100, outputTokens: 300, microUsd: 6250 },
      "a failed attempt that still burned tokens is still money spent",
    );
  });

  it("adds up across steps, because a run's cost is not one step's cost", () => {
    const spend = usageOf(
      eventsOf([
        {
          type: "step.ended",
          stepId: "step_plan",
          outcome: "succeeded",
          attempts: 1,
          usage: { inputTokens: 100, outputTokens: 20, microUsd: 400 },
        },
        {
          type: "step.ended",
          stepId: "step_plan",
          outcome: "succeeded",
          attempts: 1,
          usage: { inputTokens: 5, outputTokens: 5, microUsd: 25 },
        },
      ]),
    );

    assert.deepEqual(spend, { inputTokens: 105, outputTokens: 25, microUsd: 425 });
  });
});

