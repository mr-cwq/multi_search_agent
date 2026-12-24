import { describe, expect, it } from "vitest";

import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";
import { createMemoryStepOutputStore } from "../src/adapters/memory/step-output-store.js";
import { latestPublishedReport } from "../src/application/published-report.js";
import { GATE_VERSION } from "../src/domain/claim.js";
import { REPORT_STEP_KIND } from "../src/domain/outcome.js";
import { reportOf } from "../src/domain/report.js";
import { stepEndedEventId, stepRunningEventId } from "../src/domain/step-key.js";
import { STEP_OUTPUT_SCHEMA_VERSION } from "../src/domain/step-output.js";
import { createFakeClock } from "./support/fake-clock.js";

const RUN_ID = "run_published_report";

function harness() {
  const clock = createFakeClock();
  const runs = createMemoryRunStore();
  const outputs = createMemoryStepOutputStore();
  const created = runs.createRun({
    id: RUN_ID,
    question: "Which judgement is the report?",
    status: "queued",
    createdAt: clock.now(),
    constraints: { maxRounds: 2, budgetUsd: 0.3 },
  });

  expect(created.ok).toBe(true);

  return { clock, runs, outputs };
}

/** A gate step at time `at` that published a report keeping `kept` claims. */
function publish(
  store: ReturnType<typeof harness>,
  stepId: string,
  kept: number,
  at: number,
): void {
  const { runs, outputs } = store;
  const created = runs.appendEvent(RUN_ID, {
    eventId: `${RUN_ID}:${stepId}:created`,
    at,
    payload: {
      type: "step.created",
      step: {
        id: stepId,
        runId: RUN_ID,
        kind: REPORT_STEP_KIND,
        inputHash: `h(${stepId})`,
        status: "pending",
        attempts: 1,
        createdAt: at,
      },
    },
  });
  expect(created.ok).toBe(true);

  // A step may not jump from pending to a terminal state.
  const running = runs.appendEvent(RUN_ID, {
    eventId: stepRunningEventId(RUN_ID, stepId, 1),
    at,
    payload: { type: "step.status", stepId, status: "running", attempts: 1 },
  });
  expect(running.ok).toBe(true);

  const report = reportOf(
    "A report",
    [
      {
        title: "Findings",
        claims: Array.from({ length: kept }, (_, index) => ({
          text: `Claim ${String(index + 1)}.`,
          citations: [],
        })),
      },
    ],
    {
      citations: [],
      unsupported: [],
      stats: {
        claimsTotal: kept,
        unsupportedTotal: 0,
        byReason: { no_citation: 0, missing_evidence: 0, offset_mismatch: 0, source_gone: 0 },
        citationResolveRatio: 1,
      },
      metadata: {
        rounds: 1,
        sources: [],
        degraded: [],
        usage: { inputTokens: 0, outputTokens: 0, microUsd: 0 },
        costUsd: "0.000000",
        pricingVersion: "2026-12-01",
        model: "gpt-4o-mini",
        gateVersion: GATE_VERSION,
      },
    },
  );

  const stored = outputs.put({
    runId: RUN_ID,
    stepId,
    kind: REPORT_STEP_KIND,
    inputHash: `h(${stepId})`,
    schemaVersion: STEP_OUTPUT_SCHEMA_VERSION,
    payload: report,
    createdAt: at,
  });
  expect(stored.ok).toBe(true);

  const ended = runs.appendEvent(RUN_ID, {
    eventId: stepEndedEventId(RUN_ID, stepId, 1),
    at,
    payload: {
      type: "step.ended",
      stepId,
      outcome: "succeeded",
      attempts: 1,
      outputHash: stored.ok ? stored.value.outputHash : undefined,
    },
  });
  expect(ended.ok).toBe(true);
}

function keptOf(read: ReturnType<typeof latestPublishedReport>): number {
  if (!read.ok || read.value === null) {
    return -1;
  }

  return read.value.sections.reduce((total, section) => total + section.claims.length, 0);
}

describe("the report a reader is handed", () => {
  it("answers with the newest judgement, not the first one written", () => {
    const store = harness();
    publish(store, REPORT_STEP_KIND, 2, 1_000);
    // The revision stands beside the first report, under its own step id.
    publish(store, `${REPORT_STEP_KIND}-r2`, 4, 2_000);

    expect(keptOf(latestPublishedReport(store.runs, store.outputs, RUN_ID))).toBe(4);
  });

  it("answers with the first report when the revision published none", () => {
    const store = harness();
    publish(store, REPORT_STEP_KIND, 3, 1_000);

    expect(keptOf(latestPublishedReport(store.runs, store.outputs, RUN_ID))).toBe(3);
  });

  it("answers with nothing when no judgement succeeded", () => {
    const store = harness();
    const read = latestPublishedReport(store.runs, store.outputs, RUN_ID);

    expect(read.ok).toBe(true);
    expect(read.ok ? read.value : undefined).toBeNull();
  });

  it("reports an unknown run rather than answering with nothing", () => {
    const store = harness();
    const read = latestPublishedReport(store.runs, store.outputs, "run_absent");

    expect(read.ok).toBe(false);
    expect(read.ok ? undefined : read.error.code).toBe("E_STORE_NOT_FOUND");
  });
});
