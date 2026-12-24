import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { describeEvent } from "../src/application/describe-event.js";
import type { RunEvent, RunEventPayload } from "../src/domain/run-event.js";
import type { Run, Step } from "../src/domain/run.js";

/**
 * One line per fact, so a person reading `msa inspect` can tell a timeout from a
 * budget stop without a JSON viewer. The line is what the operator sees, so the
 * cases are written as the lines they expect, not as a regex over the internals.
 */

const AT = Date.UTC(2026, 0, 22, 9, 30, 0);

const RUN: Run = {
  id: "run_01",
  question: 'What changed in "node:sqlite"?',
  status: "queued",
  createdAt: AT,
  constraints: { maxRounds: 2, budgetUsd: 0.3 },
};

const STEP: Step = {
  id: "step_01",
  runId: RUN.id,
  kind: "synthesize",
  inputHash: "sha256:abc",
  status: "pending",
  attempts: 0,
  createdAt: AT,
};

function line(seq: number, payload: RunEventPayload): string {
  const event: RunEvent = { runId: RUN.id, seq, eventId: `ev_${String(seq)}`, at: AT, payload };

  return describeEvent(event);
}

describe("how one event reads on a line", () => {
  it("keeps the shape a reader already relies on: seq, type, time, then the facts", () => {
    assert.equal(
      line(1, { type: "run.created", run: RUN }),
      '1  run.created  2026-01-22T09:30:00.000Z  question="What changed in \\"node:sqlite\\"?"',
    );
  });

  it("says where a status moved to, and on which attempt", () => {
    assert.equal(
      line(2, { type: "run.status", status: "running" }),
      "2  run.status  2026-01-22T09:30:00.000Z  status=running",
    );
    assert.equal(
      line(3, { type: "step.status", stepId: STEP.id, status: "running", attempts: 2 }),
      "3  step.status  2026-01-22T09:30:00.000Z  step=step_01 status=running attempts=2",
    );
  });

  it("shows a step being created with what it is", () => {
    assert.equal(
      line(2, { type: "step.created", step: STEP }),
      "2  step.created  2026-01-22T09:30:00.000Z  step=step_01 kind=synthesize",
    );
  });

  it("shows a failure with its code and the attempt it ended", () => {
    assert.equal(
      line(4, {
        type: "step.ended",
        stepId: STEP.id,
        outcome: "failed",
        code: "E_LLM_TIMEOUT",
        attempts: 1,
      }),
      "4  step.ended  2026-01-22T09:30:00.000Z  step=step_01 outcome=failed code=E_LLM_TIMEOUT attempts=1",
    );
  });

  it("shows what an attempt cost, in the unit the ledger adds up", () => {
    assert.equal(
      line(5, {
        type: "step.ended",
        stepId: STEP.id,
        outcome: "succeeded",
        attempts: 1,
        usage: { inputTokens: 1200, outputTokens: 300, microUsd: 3550 },
        pricingVersion: "prices-2026-12",
        outputHash: "sha256:0f1e",
      }),
      "5  step.ended  2026-01-22T09:30:00.000Z  step=step_01 outcome=succeeded attempts=1 " +
        "usage=inputTokens=1200 outputTokens=300 microUsd=3550 pricing=prices-2026-12 output=sha256:0f1e",
    );
  });

  it("shows what a step was skipped for, without inventing a cost", () => {
    assert.equal(
      line(4, { type: "step.ended", stepId: STEP.id, outcome: "skipped", attempts: 1 }),
      "4  step.ended  2026-01-22T09:30:00.000Z  step=step_01 outcome=skipped attempts=1",
    );
  });

  it("shows what the gate counted, so the refusal is readable without the artifact", () => {
    assert.equal(
      line(6, {
        type: "step.ended",
        stepId: "support-gate",
        outcome: "succeeded",
        attempts: 1,
        outputHash: "sha256:9a2b",
        stats: {
          claimsTotal: 7,
          unsupportedTotal: 2,
          citationOffered: 6,
          citationResolved: 3,
          citationResolveRatio: 0.5,
          byReason: { no_citation: 1, missing_evidence: 1, offset_mismatch: 0, source_gone: 0 },
        },
      }),
      "6  step.ended  2026-01-22T09:30:00.000Z  step=support-gate outcome=succeeded attempts=1 " +
        "output=sha256:9a2b claims=7 unsupported=2 resolved=0.500",
    );
  });

  it("shows why a step is being tried again, and how long it waited", () => {
    assert.equal(
      line(5, {
        type: "step.retried",
        stepId: STEP.id,
        attempt: 2,
        retryClass: "transport",
        delayMs: 500,
        cause: "E_LLM_RATE_LIMIT",
      }),
      '5  step.retried  2026-01-22T09:30:00.000Z  step=step_01 attempt=2 class=transport delayMs=500 cause="E_LLM_RATE_LIMIT"',
    );
  });

  it("shows what the run gave up, and in which round", () => {
    assert.equal(
      line(6, {
        type: "run.degraded",
        reason: "budget_query_halved",
        atRound: 2,
        detail: "half the queries fit",
      }),
      '6  run.degraded  2026-01-22T09:30:00.000Z  reason=budget_query_halved round=2 detail="half the queries fit"',
    );
  });

  it("shows a heartbeat as the bare fact it is", () => {
    assert.equal(
      line(7, { type: "run.heartbeat", at: AT }),
      "7  run.heartbeat  2026-01-22T09:30:00.000Z",
    );
  });

  it("shows the run reporting its own ledger, and how much of it there is", () => {
    // The three numbers an operator wants from a ledger line: how many families,
    // and how they split. The values themselves are in the payload, which
    // `msa export` prints; a line per sample would bury the log.
    assert.equal(
      line(8, {
        type: "run.metrics",
        counters: [
          { family: "msa_source_hit_total", labels: { outcome: "hit" }, value: 3 },
          { family: "msa_fetch_bytes_total", labels: { kind: "page" }, value: 4096 },
        ],
        histograms: [
          {
            family: "msa_run_duration_seconds",
            labels: {},
            bounds: [1, 5, 30],
            bucketCounts: [0, 1, 2],
            sum: 12.5,
            count: 2,
          },
        ],
      }),
      "8  run.metrics  2026-01-22T09:30:00.000Z  families=3 counters=2 histograms=1",
    );
  });

  it("prints a payload it has never seen instead of crashing on it", () => {
    // A row written by a newer build: the union is closed in this build, so the
    // only honest thing to do is show it verbatim.
    const fromTheFuture = {
      type: "step.compacted",
      stepId: STEP.id,
      kept: 3,
    } as unknown as RunEventPayload;

    assert.equal(
      line(9, fromTheFuture),
      '9  step.compacted  2026-01-22T09:30:00.000Z  payload={"type":"step.compacted","stepId":"step_01","kept":3}',
    );
  });
});

