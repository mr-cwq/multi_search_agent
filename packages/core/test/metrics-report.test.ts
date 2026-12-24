import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { contributeRun } from "../src/application/metrics-report.js";
import { METRIC_NAMES, RUN_DURATION_BUCKETS } from "../src/domain/metric-inventory.js";
import type { CounterSample, MetricsSnapshot } from "../src/domain/metrics.js";
import type { RunEvent, RunEventPayload, RunSnapshot } from "../src/domain/run-event.js";
import type { Run, Step } from "../src/domain/run.js";
import type { ReportStats } from "../src/domain/claim.js";

/**
 * The fold from one Run's log to counter increments, worked out by hand.
 *
 * Every expected value below is a literal computed from the events written in the
 * case, never read back out of `contributeRun` — a test that asked the fold what
 * the fold said would pass no matter what the fold did.
 */

const AT = 1766400000000;

const RUN: Run = {
  id: "run_01",
  question: "What changed in Node 22's sqlite support?",
  status: "succeeded",
  createdAt: AT,
  constraints: { maxRounds: 2, budgetUsd: 0.3 },
};

const RETRIEVE: Step = {
  id: "step_retrieve",
  runId: RUN.id,
  kind: "retrieve",
  inputHash: "sha256:retrieve",
  status: "succeeded",
  attempts: 2,
  createdAt: AT,
};

const GATE: Step = {
  id: "step_gate",
  runId: RUN.id,
  kind: "support-gate",
  inputHash: "sha256:gate",
  status: "succeeded",
  attempts: 1,
  createdAt: AT,
};

function snapshotOf(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return { run: RUN, steps: [RETRIEVE, GATE], metricsReported: true, lastSeq: 9, ...overrides };
}

function event(seq: number, payload: RunEventPayload): RunEvent {
  return { eventId: `ev_${String(seq)}`, at: AT + seq, runId: RUN.id, seq, payload };
}

const STATS: ReportStats = {
  claimsTotal: 3,
  unsupportedTotal: 1,
  citationOffered: 3,
  citationResolved: 2,
  citationResolveRatio: 2 / 3,
  byReason: { no_citation: 0, missing_evidence: 1, offset_mismatch: 0, source_gone: 0 },
};

const LEDGER: MetricsSnapshot = {
  counters: [
    {
      family: METRIC_NAMES.stepTotal,
      labels: { kind: "retrieve", outcome: "succeeded" },
      value: 2,
    },
  ],
  histograms: [
    {
      family: METRIC_NAMES.runDuration,
      labels: {},
      bounds: [...RUN_DURATION_BUCKETS],
      bucketCounts: [1, 1, 1, 1, 1, 1, 1, 1, 1],
      sum: 12,
      count: 1,
    },
  ],
};

/** `msa_x{a=b,c=d}=n`, with the labels sorted so the list is comparable. */
function rendered(counters: readonly CounterSample[]): string[] {
  return counters.map((sample) => {
    const labels = Object.keys(sample.labels)
      .sort()
      .map((name) => `${name}=${sample.labels[name] ?? ""}`)
      .join(",");

    return `${sample.family}{${labels}}=${String(sample.value)}`;
  });
}

const FULL_LOG: readonly RunEvent[] = [
  event(1, {
    type: "run.created",
    run: { ...RUN, status: "queued" },
  }),
  event(2, {
    type: "step.ended",
    stepId: RETRIEVE.id,
    outcome: "succeeded",
    attempts: 1,
    usage: { inputTokens: 120, outputTokens: 30, microUsd: 45 },
  }),
  event(3, {
    type: "step.retried",
    stepId: RETRIEVE.id,
    attempt: 2,
    retryClass: "transport",
    delayMs: 250,
    cause: "E_FETCH_TIMEOUT",
  }),
  event(4, {
    type: "step.ended",
    stepId: RETRIEVE.id,
    outcome: "failed",
    attempts: 1,
    code: "E_FETCH_TIMEOUT",
  }),
  event(5, { type: "step.reopened", stepId: GATE.id, attempt: 2, cause: "output_missing" }),
  event(6, {
    type: "run.degraded",
    reason: "budget_query_halved",
    atRound: 2,
    detail: "The budget halved this round's queries.",
  }),
  event(7, {
    type: "step.ended",
    stepId: GATE.id,
    outcome: "succeeded",
    attempts: 1,
    stats: STATS,
    usage: { inputTokens: 80, outputTokens: 10, microUsd: 15 },
  }),
  event(8, { type: "run.metrics", counters: LEDGER.counters, histograms: LEDGER.histograms }),
];

describe("deriving a run's metrics from its log", () => {
  it("counts each fact once, from the event that states it", () => {
    const contribution = contributeRun(snapshotOf(), FULL_LOG);
    assert.ok(contribution.ok, "a log the fold accepts is folded");

    expect(rendered(contribution.value.counters)).toEqual([
      // One per Run, at the status its log ended on.
      "msa_run_total{status=succeeded}=1",
      // Every ended attempt, including the one a retry replaced.
      "msa_step_total{kind=retrieve,outcome=succeeded}=1",
      "msa_step_retry_total{retry_class=transport}=1",
      "msa_step_total{kind=retrieve,outcome=failed}=1",
      "msa_step_reopen_total{cause=output_missing}=1",
      "msa_run_degraded_total{reason=budget_query_halved}=1",
      "msa_step_total{kind=support-gate,outcome=succeeded}=1",
      // The gate's own numbers, every reason present even at zero.
      "msa_claim_total{decision=supported}=3",
      "msa_claim_total{decision=unsupported}=1",
      "msa_claim_unsupported_total{reason=no_citation}=0",
      "msa_claim_unsupported_total{reason=missing_evidence}=1",
      "msa_claim_unsupported_total{reason=offset_mismatch}=0",
      "msa_claim_unsupported_total{reason=source_gone}=0",
      "msa_citation_offered_total{}=3",
      "msa_citation_resolved_total{}=2",
      // What the calls cost, added up: two attempts that were paid for, and one
      // that failed after its retry had already spent its own tokens.
      "msa_tokens_total{direction=input,kind=retrieve}=120",
      "msa_tokens_total{direction=output,kind=retrieve}=30",
      "msa_tokens_total{direction=input,kind=support-gate}=80",
      "msa_tokens_total{direction=output,kind=support-gate}=10",
      "msa_cost_micro_usd_total{}=60",
    ]);
    // The ledger travels unread: the read side does not re-derive a duration.
    expect(contribution.value.snapshot).toEqual(LEDGER);
  });

  it("takes the last judgement when the gate judged twice, not the sum of both", () => {
    const first: ReportStats = { ...STATS, claimsTotal: 9, citationOffered: 9 };
    const second: ReportStats = { ...STATS, claimsTotal: 2, citationOffered: 2 };

    const contribution = contributeRun(snapshotOf(), [
      event(1, { type: "step.ended", stepId: GATE.id, outcome: "succeeded", attempts: 1, stats: first }),
      event(2, { type: "step.reopened", stepId: GATE.id, attempt: 2, cause: "output_missing" }),
      event(3, { type: "step.ended", stepId: GATE.id, outcome: "succeeded", attempts: 2, stats: second }),
    ]);
    assert.ok(contribution.ok);

    const counter = (family: string, labels: Readonly<Record<string, string>> = {}): number | undefined =>
      contribution.value.counters.find(
        (sample) =>
          sample.family === family &&
          Object.entries(labels).every(([name, value]) => sample.labels[name] === value),
      )?.value;

    expect(counter(METRIC_NAMES.claimTotal, { decision: "supported" })).toBe(2);
    expect(counter(METRIC_NAMES.citationOfferedTotal)).toBe(2);
  });

  it("answers null for the ledger a run never wrote, rather than an empty one", () => {
    const contribution = contributeRun(snapshotOf({ metricsReported: false }), FULL_LOG.slice(0, 7));
    assert.ok(contribution.ok);

    expect(contribution.value.snapshot).toBeNull();
  });

  it("calls a log that ended a step its projection does not hold an internal error", () => {
    const contribution = contributeRun(
      snapshotOf({ steps: [GATE] }),
      [event(1, { type: "step.ended", stepId: RETRIEVE.id, outcome: "succeeded", attempts: 1 })],
    );

    expect(contribution.ok).toBe(false);
    if (!contribution.ok) {
      expect(contribution.error.code).toBe("E_INTERNAL");
      expect(contribution.error.message).toContain("step_retrieve");
    }
  });

  it("counts a run with no events beyond its creation once, as the status it holds", () => {
    const contribution = contributeRun(snapshotOf({ steps: [], run: { ...RUN, status: "running" } }), []);
    assert.ok(contribution.ok);

    expect(rendered(contribution.value.counters)).toEqual(["msa_run_total{status=running}=1"]);
  });
});
