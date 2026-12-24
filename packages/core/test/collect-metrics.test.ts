import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { collectMetrics } from "../src/adapters/metrics/report.js";
import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";
import type { ReportStats } from "../src/domain/claim.js";
import { METRIC_FAMILIES, METRIC_NAMES, RUN_DURATION_BUCKETS } from "../src/domain/metric-inventory.js";
import type { RunEventDraft, RunEventPayload } from "../src/domain/run-event.js";
import type { Run, Step } from "../src/domain/run.js";
import type { RunStore } from "../src/ports/run-store.js";
import { parsePrometheusText } from "../../../test/support/prometheus-text.js";
import type { ParsedFamily } from "../../../test/support/prometheus-text.js";

/**
 * The read side as one question: given a store, does a scrape say what the logs
 * say?
 *
 * The fixture writes a Run whose log touches every family the build declares, so
 * the coverage assertions below are about a real fold rather than about a list of
 * names — a family that stopped being derived shows up as a missing sample, not
 * as a test that never asked.
 */

const AT = 1766400000000;

const BUILD = { version: "0.1.0", node: "v22.23.0" } as const;

function runOf(id: string): Run {
  return {
    id,
    question: `Question for ${id}?`,
    status: "queued",
    createdAt: AT,
    constraints: { maxRounds: 1, budgetUsd: 0.1 },
  };
}

function stepOf(runId: string, id: string, kind: Step["kind"]): Step {
  return {
    id,
    runId,
    kind,
    inputHash: `sha256:${id}`,
    status: "pending",
    attempts: 0,
    createdAt: AT,
  };
}

const STATS: ReportStats = {
  claimsTotal: 3,
  unsupportedTotal: 1,
  citationOffered: 3,
  citationResolved: 2,
  citationResolveRatio: 2 / 3,
  byReason: { no_citation: 0, missing_evidence: 1, offset_mismatch: 0, source_gone: 0 },
};

let seq = 0;

function append(runs: RunStore, runId: string, payload: RunEventPayload): void {
  seq += 1;
  const draft: RunEventDraft = { eventId: `${runId}_e${String(seq)}`, at: AT + seq, payload };
  const appended = runs.appendEvent(runId, draft);
  assert.ok(appended.ok, `event ${String(seq)} was refused: ${appended.ok ? "" : appended.error.message}`);
}

/** The Run whose log touches every family the build publishes, then succeeds. */
function writeRichRun(runs: RunStore): void {
  const run = runOf("run_rich");
  const retrieve = stepOf(run.id, "step_retrieve", "retrieve");
  const gate = stepOf(run.id, "step_gate", "support-gate");

  assert.ok(runs.createRun(run).ok);
  append(runs, run.id, { type: "run.status", status: "running" });

  append(runs, run.id, { type: "step.created", step: retrieve });
  append(runs, run.id, { type: "step.status", stepId: retrieve.id, status: "running", attempts: 1 });
  append(runs, run.id, {
    type: "step.ended",
    stepId: retrieve.id,
    outcome: "failed",
    attempts: 1,
    code: "E_FETCH_TIMEOUT",
  });
  append(runs, run.id, {
    type: "step.retried",
    stepId: retrieve.id,
    attempt: 2,
    retryClass: "transport",
    delayMs: 250,
    cause: "E_FETCH_TIMEOUT",
  });
  append(runs, run.id, { type: "step.status", stepId: retrieve.id, status: "running", attempts: 2 });
  append(runs, run.id, {
    type: "step.ended",
    stepId: retrieve.id,
    outcome: "succeeded",
    attempts: 2,
    usage: { inputTokens: 200, outputTokens: 40, microUsd: 70 },
  });
  append(runs, run.id, {
    type: "run.degraded",
    reason: "budget_query_halved",
    atRound: 1,
    detail: "The budget halved this round's queries.",
  });

  append(runs, run.id, { type: "step.created", step: gate });
  append(runs, run.id, { type: "step.status", stepId: gate.id, status: "running", attempts: 1 });
  append(runs, run.id, {
    type: "step.ended",
    stepId: gate.id,
    outcome: "succeeded",
    attempts: 1,
    stats: STATS,
  });
  // A finished step whose product was missing: the reopen carries the cause the
  // scrape counts, and the second attempt is what makes the log legal.
  append(runs, run.id, { type: "step.reopened", stepId: gate.id, attempt: 2, cause: "output_missing" });

  append(runs, run.id, {
    type: "run.metrics",
    counters: [
      // What the run's own process saw: these have no dimension a log could give
      // them back, so they arrive as a snapshot and are added in by the scrape.
      { family: METRIC_NAMES.sourceHitTotal, labels: { outcome: "hit" }, value: 4 },
      { family: METRIC_NAMES.sourceFailTotal, labels: { reason: "timeout" }, value: 1 },
      { family: METRIC_NAMES.fetchBytesTotal, labels: { kind: "page" }, value: 2048 },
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
  });
  append(runs, run.id, { type: "run.status", status: "succeeded" });
}

/** A run that never wrote a ledger: it fails, and its counters still count. */
function writeFailedRun(runs: RunStore): void {
  const run = runOf("run_failed");
  assert.ok(runs.createRun(run).ok);
  append(runs, run.id, { type: "run.status", status: "running" });
  append(runs, run.id, { type: "run.status", status: "failed" });
}

function familyNamed(families: readonly ParsedFamily[], name: string): ParsedFamily | undefined {
  return families.find((family) => family.name === name);
}

function sampleOf(
  families: readonly ParsedFamily[],
  name: string,
  labels: Readonly<Record<string, string>> = {},
): number | undefined {
  for (const family of families) {
    const sample = family.samples.find(
      (candidate) =>
        candidate.name === name &&
        Object.entries(labels).every(([label, value]) => candidate.labels[label] === value),
    );
    if (sample !== undefined) {
      return sample.value;
    }
  }

  return undefined;
}

describe("collecting the metrics of a store", () => {
  it("counts every run in the store, at the status each one reached", () => {
    const runs = createMemoryRunStore();
    writeRichRun(runs);
    writeFailedRun(runs);

    const collected = collectMetrics({ source: runs, build: BUILD });
    assert.ok(collected.ok);

    const families = parsePrometheusText(collected.value.render());

    expect(sampleOf(families, METRIC_NAMES.runTotal, { status: "succeeded" })).toBe(1);
    expect(sampleOf(families, METRIC_NAMES.runTotal, { status: "failed" })).toBe(1);
  });

  it("mentions every family the build declares, once its logs have something to say", () => {
    const runs = createMemoryRunStore();
    writeRichRun(runs);
    writeFailedRun(runs);

    const collected = collectMetrics({ source: runs, build: BUILD });
    assert.ok(collected.ok);

    const families = parsePrometheusText(collected.value.render());
    const named = new Set(families.map((family) => family.name));

    // The inventory is the build's promise; this is the scrape keeping it.
    const missing = METRIC_FAMILIES.map((family) => family.name).filter((name) => !named.has(name));
    expect(missing).toEqual([]);
  });

  it("folds a run's ledger into the scrape, so a duration is the one the run measured", () => {
    const runs = createMemoryRunStore();
    writeRichRun(runs);

    const collected = collectMetrics({ source: runs, build: BUILD });
    assert.ok(collected.ok);

    const families = parsePrometheusText(collected.value.render());

    assert.equal(familyNamed(families, METRIC_NAMES.runDuration)?.type, "histogram");
    expect(sampleOf(families, `${METRIC_NAMES.runDuration}_count`)).toBe(1);
    expect(sampleOf(families, `${METRIC_NAMES.runDuration}_sum`)).toBe(12);
    expect(
      sampleOf(families, `${METRIC_NAMES.runDuration}_bucket`, { le: "+Inf" }),
    ).toBe(1);
  });

  it("derives the gate's numbers from the step that judged, not from the store", () => {
    const runs = createMemoryRunStore();
    writeRichRun(runs);

    const collected = collectMetrics({ source: runs, build: BUILD });
    assert.ok(collected.ok);

    const families = parsePrometheusText(collected.value.render());

    expect(sampleOf(families, METRIC_NAMES.claimTotal, { decision: "supported" })).toBe(3);
    expect(sampleOf(families, METRIC_NAMES.claimTotal, { decision: "unsupported" })).toBe(1);
    expect(
      sampleOf(families, METRIC_NAMES.claimUnsupportedTotal, { reason: "missing_evidence" }),
    ).toBe(1);
    expect(sampleOf(families, METRIC_NAMES.citationOfferedTotal)).toBe(3);
    expect(sampleOf(families, METRIC_NAMES.citationResolvedTotal)).toBe(2);
    // What the calls cost is a fold over `step.ended`, so it survives without the
    // process that spent it — the same reason a duration does not.
    expect(
      sampleOf(families, METRIC_NAMES.tokensTotal, { kind: "retrieve", direction: "input" }),
    ).toBe(200);
    expect(
      sampleOf(families, METRIC_NAMES.tokensTotal, { kind: "retrieve", direction: "output" }),
    ).toBe(40);
    expect(sampleOf(families, METRIC_NAMES.costMicroUsdTotal)).toBe(70);
  });

  it("adds in what the run's own process saw, so a request count survives the process that made it", () => {
    const runs = createMemoryRunStore();
    writeRichRun(runs);

    const collected = collectMetrics({ source: runs, build: BUILD });
    assert.ok(collected.ok);

    const families = parsePrometheusText(collected.value.render());

    expect(sampleOf(families, METRIC_NAMES.sourceHitTotal, { outcome: "hit" })).toBe(4);
    expect(sampleOf(families, METRIC_NAMES.sourceFailTotal, { reason: "timeout" })).toBe(1);
    expect(sampleOf(families, METRIC_NAMES.fetchBytesTotal, { kind: "page" })).toBe(2048);
  });

  it("renders only the build's own family for an empty store, rather than failing", () => {
    const collected = collectMetrics({ source: createMemoryRunStore(), build: BUILD });
    assert.ok(collected.ok);

    const families = parsePrometheusText(collected.value.render());

    expect(families.map((family) => family.name)).toEqual([METRIC_NAMES.buildInfo]);
    expect(sampleOf(families, METRIC_NAMES.buildInfo, { version: BUILD.version, node: BUILD.node })).toBe(1);
  });
});
