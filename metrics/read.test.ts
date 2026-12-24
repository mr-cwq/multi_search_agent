import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  METRIC_NAMES,
  RUN_DURATION_BUCKETS,
  migrateDatabase,
  openSqliteRunStore,
  openSqliteStepOutputStore,
} from "@msa/core";
import type { RunEventDraft, RunEventPayload, Step } from "@msa/core";

import { buildServer } from "../apps/api/src/server.js";
import { runCli } from "../apps/cli/test/support/run-cli.js";
import { parsePrometheusText, sampleNames } from "../test/support/prometheus-text.js";

/**
 * The two read surfaces, held to the same bytes.
 *
 * `msa metrics` exists so an operator without a server can read the same numbers
 * the API serves: the CLI prints, the route replies, and neither may add a header
 * the other lacks. So the cases here build one database file, read it twice — once
 * through a spawned process, once through the HTTP handler — and compare the whole
 * body, not a family or two.
 */

const AT = 1_766_400_000_000;

let counter = 0;

function append(runs: ReturnType<typeof openSqliteRunStore>, runId: string, payload: RunEventPayload): void {
  assert.ok(runs.ok);
  counter += 1;
  const draft: RunEventDraft = { eventId: `${runId}_e${String(counter)}`, at: AT + counter, payload };
  const appended = runs.value.appendEvent(runId, draft);
  assert.ok(appended.ok, appended.ok ? "" : appended.error.message);
}

function stepOf(runId: string, id: string, kind: Step["kind"]): Step {
  return { id, runId, kind, inputHash: `sha256:${id}`, status: "pending", attempts: 0, createdAt: AT };
}

/** Two runs: one that finished and reports a duration, one that failed and does not. */
function seed(database: string): void {
  const migrated = migrateDatabase(database);
  assert.ok(migrated.ok);

  const runs = openSqliteRunStore(database);
  assert.ok(runs.ok);

  try {
    const rich = "run_rich";
    const step = stepOf(rich, "step_retrieve", "retrieve");
    counter += 1;
    assert.ok(
      runs.value.createRun({
        id: rich,
        question: "What is the metrics read surface?",
        status: "queued",
        createdAt: AT,
        constraints: { maxRounds: 1, budgetUsd: 0.1 },
      }).ok,
    );
    append(runs, rich, { type: "run.status", status: "running" });
    append(runs, rich, { type: "step.created", step });
    append(runs, rich, { type: "step.status", stepId: step.id, status: "running", attempts: 1 });
    append(runs, rich, {
      type: "step.ended",
      stepId: step.id,
      outcome: "succeeded",
      attempts: 1,
      usage: { inputTokens: 300, outputTokens: 60, microUsd: 90 },
    });
    append(runs, rich, {
      type: "run.metrics",
      counters: [
        { family: METRIC_NAMES.sourceHitTotal, labels: { outcome: "hit" }, value: 4 },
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
    append(runs, rich, { type: "run.status", status: "succeeded" });

    const failed = "run_failed";
    counter += 1;
    assert.ok(
      runs.value.createRun({
        id: failed,
        question: "Did anything break?",
        status: "queued",
        createdAt: AT,
        constraints: { maxRounds: 1, budgetUsd: 0.1 },
      }).ok,
    );
    append(runs, failed, { type: "run.status", status: "running" });
    // A second run that also kept a ledger: the scrape has to add the two up rather
    // than let the last one win.
    append(runs, failed, {
      type: "run.metrics",
      counters: [
        { family: METRIC_NAMES.sourceFailTotal, labels: { reason: "timeout" }, value: 2 },
      ],
      histograms: [
        {
          family: METRIC_NAMES.runDuration,
          labels: {},
          bounds: [...RUN_DURATION_BUCKETS],
          bucketCounts: [1, 1, 1, 1, 1, 1, 1, 1, 1],
          sum: 6,
          count: 1,
        },
      ],
    });
    append(runs, failed, { type: "run.status", status: "failed" });
  } finally {
    runs.value.close();
  }
}

async function httpBody(database: string): Promise<string> {
  const runs = openSqliteRunStore(database);
  assert.ok(runs.ok);
  const outputs = openSqliteStepOutputStore(database);
  assert.ok(outputs.ok);

  const server = buildServer({ store: runs.value, outputs: outputs.value });
  try {
    const response = await server.inject({ method: "GET", url: "/metrics" });
    assert.equal(response.statusCode, 200);

    return response.body;
  } finally {
    await server.close();
    runs.value.close();
    outputs.value.close();
  }
}

describe("the metrics read surface, twice", () => {
  it("prints from a database file with no server listening, and names the build", async () => {
    const directory = mkdtempSync(join(tmpdir(), "msa-metrics-"));
    const database = join(directory, "msa.sqlite");

    try {
      seed(database);

      // No --base-url, no key, no port: reading metrics must not need any of them.
      const outcome = await runCli(["metrics", "--db", database]);
      expect(outcome.stderr).toBe("");
      expect(outcome.code).toBe(0);

      const families = parsePrometheusText(outcome.stdout);
      expect(sampleNames(families)).toContain(METRIC_NAMES.buildInfo);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("prints the same bytes the HTTP route replies with", async () => {
    const directory = mkdtempSync(join(tmpdir(), "msa-metrics-"));
    const database = join(directory, "msa.sqlite");

    try {
      seed(database);

      const printed = await runCli(["metrics", "--db", database]);
      assert.equal(printed.code, 0);
      const served = await httpBody(database);

      expect(printed.stdout).toBe(served);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("sums across runs and keeps the histogram's buckets equal to its count", async () => {
    const directory = mkdtempSync(join(tmpdir(), "msa-metrics-"));
    const database = join(directory, "msa.sqlite");

    try {
      seed(database);

      const printed = await runCli(["metrics", "--db", database]);
      const families = parsePrometheusText(printed.stdout);

      const runs = families.find((family) => family.name === METRIC_NAMES.runTotal);
      expect(runs?.samples.map((sample) => [sample.labels["status"], sample.value])).toEqual([
        ["failed", 1],
        ["succeeded", 1],
      ]);

      const duration = families.find((family) => family.name === METRIC_NAMES.runDuration);
      const buckets = (duration?.samples ?? []).filter((sample) => sample.name.endsWith("_bucket"));
      const count = (duration?.samples ?? []).find((sample) => sample.name.endsWith("_count"));
      const sum = (duration?.samples ?? []).find((sample) => sample.name.endsWith("_sum"));

      expect(count?.value).toBe(2);
      expect(sum?.value).toBe(18);
      expect(buckets.at(-1)?.labels["le"]).toBe("+Inf");
      expect(buckets.at(-1)?.value).toBe(count?.value);

      // The counters a ledger carried: one run's requests added to another's, and
      // the token count folded out of the events of the run that called a model.
      const sourceHit = families
        .flatMap((family) => family.samples)
        .find((sample) => sample.name === METRIC_NAMES.sourceHitTotal);
      expect(sourceHit?.value).toBe(4);

      const sourceFail = families
        .flatMap((family) => family.samples)
        .find((sample) => sample.name === METRIC_NAMES.sourceFailTotal);
      expect(sourceFail?.value).toBe(2);

      const tokens = families
        .flatMap((family) => family.samples)
        .find(
          (sample) =>
            sample.name === METRIC_NAMES.tokensTotal &&
            sample.labels["kind"] === "retrieve" &&
            sample.labels["direction"] === "input",
        );
      expect(tokens?.value).toBe(300);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("renders only the build's own family for an empty database, in text the parser accepts", async () => {
    const directory = mkdtempSync(join(tmpdir(), "msa-metrics-"));
    const database = join(directory, "msa.sqlite");

    try {
      assert.ok(migrateDatabase(database).ok);

      const outcome = await runCli(["metrics", "--db", database]);

      expect(outcome.code).toBe(0);
      const families = parsePrometheusText(outcome.stdout);
      expect(sampleNames(families)).toEqual([METRIC_NAMES.buildInfo]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
