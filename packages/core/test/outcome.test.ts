import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import {
  REPORT_STEP_KIND,
  degradesOf,
  exitCodeOfStatus,
  hasReport,
  outcomeOf,
} from "../src/domain/outcome.js";
import type { RunDegradedPayload, RunEvent, RunEventPayload } from "../src/domain/run-event.js";
import type { Step, StepKind } from "../src/domain/run.js";
import type { RunStatus, StepStatus } from "../src/domain/status.js";

/**
 * The one judgement (ADR-0012): four answers, decided from the projection and the
 * log, so the scheduler cannot disagree with itself about how a run ended.
 */

const AT = 1_700_000_000_000;

function step(kind: StepKind, status: StepStatus): Step {
  return { id: `${kind}-1`, runId: "run_1", kind, inputHash: "hash", status, attempts: 1, createdAt: AT };
}

function degrade(reason: RunDegradedPayload["reason"]): RunDegradedPayload {
  return { type: "run.degraded", reason, atRound: 1, detail: `${reason} happened` };
}

function event(payload: RunEventPayload, seq: number): RunEvent {
  return { eventId: `run_1:${String(seq)}`, runId: "run_1", seq, at: AT, payload };
}

function log(payloads: readonly RunEventPayload[]): RunEvent[] {
  return payloads.map((payload, index) => event(payload, index + 1));
}

describe("hasReport", () => {
  it("needs a gate step that stands at succeeded, not a draft", () => {
    expect(hasReport([step("support-gate", "succeeded")])).toBe(true);
    // A step that ended without publishing is not a report, however it got there.
    expect(hasReport([step("support-gate", "failed")])).toBe(false);
    expect(hasReport([step("support-gate", "skipped")])).toBe(false);
    expect(hasReport([step("retrieve", "succeeded")])).toBe(false);
    // The one case the kind exists for: the model wrote claims and the gate refused
    // all of them, so there is no deliverable and the run has no report.
    expect(hasReport([step("synthesize", "succeeded")])).toBe(false);
    expect(REPORT_STEP_KIND).toBe("support-gate");
  });
});

describe("degradesOf", () => {
  it("keeps the degrades in log order, and drops everything else", () => {
    const found = degradesOf(
      log([
        { type: "run.status", status: "running" },
        degrade("plan_degraded"),
        { type: "run.heartbeat", at: AT },
        degrade("round_failed"),
      ]),
    );

    expect(found.map((payload) => payload.reason)).toEqual(["plan_degraded", "round_failed"]);
  });
});

describe("outcomeOf", () => {
  const reported = [step("plan", "succeeded"), step("synthesize", "succeeded"), step("support-gate", "succeeded")];

  it("says succeeded for a report with nothing given up", () => {
    expect(outcomeOf({ status: "running" }, reported, log([{ type: "run.status", status: "running" }]))).toBe("succeeded");
  });

  it("says degraded for a report that discloses a degrade — still a success", () => {
    expect(outcomeOf({ status: "running" }, reported, log([degrade("budget_query_halved")]))).toBe("degraded");
  });

  it("says failed when there is no report, degrades or not", () => {
    expect(outcomeOf({ status: "running" }, [step("plan", "succeeded")], log([degrade("round_failed")]))).toBe("failed");
  });

  it("says failed when the draft survived and the gate did not", () => {
    const gated = [step("plan", "succeeded"), step("synthesize", "succeeded"), step("support-gate", "failed")];

    expect(outcomeOf({ status: "running" }, gated, log([]))).toBe("failed");
  });

  it("lets a cancellation outrank a report", () => {
    expect(outcomeOf({ status: "cancelled" }, reported, log([{ type: "run.status", status: "cancelled" }]))).toBe("cancelled");
  });
});

describe("exitCodeOfStatus", () => {
  it("maps the four end states, treating degraded as success", () => {
    const codes: Record<string, number> = {};
    for (const status of ["succeeded", "degraded", "failed", "cancelled"] as const) {
      codes[status] = exitCodeOfStatus(status);
    }

    expect(codes).toEqual({ succeeded: 0, degraded: 0, failed: 1, cancelled: 4 });
  });

  it("does not answer 0 for a run that has not ended", () => {
    const notOver: RunStatus[] = ["queued", "running"];
    assert.deepEqual(notOver.map((status) => exitCodeOfStatus(status)), [1, 1]);
  });
});
