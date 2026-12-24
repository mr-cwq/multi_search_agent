import { describe, expect, it } from "vitest";

import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";
import { createMemoryStepOutputStore } from "../src/adapters/memory/step-output-store.js";
import { latestPublishedReport, readReport } from "../src/application/published-report.js";
import { GATE_VERSION } from "../src/domain/claim.js";
import { REPORT_STEP_KIND } from "../src/domain/outcome.js";
import { reportOf } from "../src/domain/report.js";
import type { RunStatus } from "../src/domain/status.js";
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
        citationOffered: kept,
        citationResolved: kept,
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

/** Moves the fixture run along its own state machine, through the public log. */
function move(store: ReturnType<typeof harness>, ...statuses: readonly RunStatus[]): void {
  statuses.forEach((status, index) => {
    const moved = store.runs.appendEvent(RUN_ID, {
      eventId: `${RUN_ID}:status:${String(index + 1)}`,
      at: 10_000 + index,
      payload: { type: "run.status", status },
    });
    expect(moved.ok).toBe(true);
  });
}

/**
 * The surface a reader actually calls: it either hands over the report or says
 * why there is none. "No report" is an answer, not a crash — every case below is
 * a run that exists, so none of them may look like an unknown id and none of them
 * may look like an internal fault.
 */
describe("reading a report to serve it", () => {
  it("hands over the report the gate published", () => {
    const store = harness();
    publish(store, REPORT_STEP_KIND, 2, 1_000);
    move(store, "running", "succeeded");

    const read = readReport(store.runs, store.outputs, RUN_ID);

    expect(read.ok).toBe(true);
    expect(keptOf(read)).toBe(2);
  });

  it("says a run is still going instead of inventing a report", () => {
    const store = harness();
    move(store, "running");

    const read = readReport(store.runs, store.outputs, RUN_ID);

    expect(read.ok).toBe(false);
    expect(read.ok ? undefined : read.error.code).toBe("E_REPORT_NOT_FOUND");
    expect(read.ok ? undefined : read.error.message).toContain("running");
    expect(read.ok ? undefined : read.error.details?.["runId"]).toBe(RUN_ID);
  });

  it("says a queued run has not started, and a cancelled one will not finish", () => {
    const store = harness();
    const queued = readReport(store.runs, store.outputs, RUN_ID);
    expect(queued.ok ? undefined : queued.error.message).toContain("queued");

    move(store, "running", "cancelled");
    const cancelled = readReport(store.runs, store.outputs, RUN_ID);
    expect(cancelled.ok ? undefined : cancelled.error.message).toContain("cancelled");
  });

  it("points a failed run's reader at the log that says why", () => {
    const store = harness();
    move(store, "running", "failed");

    const read = readReport(store.runs, store.outputs, RUN_ID);

    expect(read.ok ? undefined : read.error.message).toContain(`msa inspect ${RUN_ID}`);
    expect(read.ok ? undefined : read.error.details?.["status"]).toBe("failed");
  });

  it("keeps an unknown id apart from a run without a report", () => {
    const store = harness();

    const absent = readReport(store.runs, store.outputs, "run_absent");
    expect(absent.ok ? undefined : absent.error.code).toBe("E_STORE_NOT_FOUND");
  });

  it("names a log that claims success with no published artifact as the disagreement it is", () => {
    // Not "no report yet": a run only reaches a terminal status once a gate step
    // succeeded, so this is a log and an output table that do not match, and the
    // sentence has to say that rather than imply more work is coming.
    const store = harness();
    move(store, "running", "succeeded");

    const read = readReport(store.runs, store.outputs, RUN_ID);

    expect(read.ok ? undefined : read.error.message).toContain("disagree");
  });
});
