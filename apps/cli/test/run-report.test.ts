import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  GATE_VERSION,
  REPORT_STEP_KIND,
  STEP_OUTPUT_SCHEMA_VERSION,
  markdownOf,
  openSqliteRunStore,
  openSqliteStepOutputStore,
  readReport,
  reportJsonOf,
  reportOf,
} from "@msa/core";
import type { Report, RunEventPayload, SqliteRunStore } from "@msa/core";

import { runCli } from "./support/run-cli.js";

/**
 * `msa run report`: the report a run published, on stdout, in the two forms a
 * reader may want it — Markdown for a person, `report.json` for a program.
 *
 * The fixture is a real database written through the stores' public API and then
 * read by a *separate* CLI process, so what is asserted is what an operator gets
 * from a run that finished in an earlier process.
 */

let workspace: string;
let dbPath: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "msa-report-"));
  dbPath = join(workspace, "msa.sqlite");
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

const ENV = { MSA_API_KEY: "", MSA_LOG_LEVEL: "info" };

function opened<T extends { close: () => void }>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
  if (!result.ok) {
    throw new Error(result.error.message);
  }

  return result.value;
}

async function migrate(): Promise<void> {
  const outcome = await runCli(["db", "migrate", "--db", dbPath], { env: ENV, cwd: workspace });
  expect(outcome.code, outcome.stderr).toBe(0);
}

async function create(question: string): Promise<string> {
  const outcome = await runCli(["run", "create", "--db", dbPath, "--question", question], {
    env: ENV,
    cwd: workspace,
  });

  expect(outcome.code, outcome.stderr).toBe(0);

  return outcome.stdout.trim();
}

/** The report this fixture's gate publishes: one section, `kept` claims, one citation. */
function reportWith(kept: number): Report {
  return reportOf(
    "How fts5 ranks",
    [
      {
        title: "How it ranks",
        claims: Array.from({ length: kept }, (_, index) => ({
          text: `Claim ${String(index + 1)}. [1]`,
          citations: [1],
        })),
      },
    ],
    {
      citations: [
        {
          n: 1,
          evidenceId: "ev_a",
          documentId: "doc_a",
          url: "https://example.test/a",
          offset: 12,
          quote: "bm25 ranks per row",
          reachable: null,
        },
      ],
      unsupported: [],
      stats: {
        claimsTotal: kept,
        unsupportedTotal: 0,
        citationOffered: kept,
        citationResolved: kept,
        citationResolveRatio: 1,
        byReason: { no_citation: 0, missing_evidence: 0, offset_mismatch: 0, source_gone: 0 },
      },
      metadata: {
        rounds: 1,
        sources: ["https://example.test/a"],
        degraded: [],
        usage: { inputTokens: 10, outputTokens: 20, microUsd: 13 },
        costUsd: "0.000013",
        pricingVersion: "2026-12-01",
        model: "gpt-4o-mini",
        gateVersion: GATE_VERSION,
      },
    },
  );
}

/** One counter for the fixture's event ids, so a re-used id is a test bug, not a store one. */
let eventSeq = 0;

/** Appends a short script of events through the store's own public API. */
function appendAll(runs: SqliteRunStore, runId: string, payloads: readonly RunEventPayload[]): void {
  for (const payload of payloads) {
    eventSeq += 1;
    const appended = runs.appendEvent(runId, {
      eventId: `${runId}:ev:${String(eventSeq)}`,
      at: 1766400100000 + eventSeq,
      payload,
    });
    expect(appended.ok, appended.ok ? "" : appended.error.message).toBe(true);
  }
}

/**
 * Writes a finished run with one succeeded gate step and its artifact, and hands
 * back both the report that was written and the report the store reads back.
 *
 * The two are equal as values and not as text: the side table stores a canonical
 * rendering, so the read-back object's fields come out in key order. That is the
 * object both entries serve, so the byte assertions below are made against it.
 */
async function published(
  question: string,
  kept: number,
): Promise<{ runId: string; written: Report; stored: Report }> {
  await migrate();
  const runId = await create(question);
  const written = reportWith(kept);

  const runs = opened(openSqliteRunStore(dbPath));
  const outputs = opened(openSqliteStepOutputStore(dbPath));
  try {
    const stepId = REPORT_STEP_KIND;
    appendAll(runs, runId, [
      {
        type: "step.created",
        step: {
          id: stepId,
          runId,
          kind: REPORT_STEP_KIND,
          inputHash: "sha256:gate",
          status: "pending",
          attempts: 1,
          createdAt: 1766400100000,
        },
      },
      { type: "step.status", stepId, status: "running", attempts: 1 },
    ]);

    const stored = outputs.put({
      runId,
      stepId,
      kind: REPORT_STEP_KIND,
      inputHash: "sha256:gate",
      schemaVersion: STEP_OUTPUT_SCHEMA_VERSION,
      payload: written,
      createdAt: 1766400100000,
    });
    expect(stored.ok).toBe(true);

    appendAll(runs, runId, [
      {
        type: "step.ended",
        stepId,
        outcome: "succeeded",
        attempts: 1,
        outputHash: stored.ok ? stored.value.outputHash : undefined,
      },
      { type: "run.status", status: "running" },
      { type: "run.status", status: "succeeded" },
    ]);

    const readBack = readReport(runs, outputs, runId);
    expect(readBack.ok).toBe(true);

    return { runId, written, stored: readBack.ok ? readBack.value : written };
  } finally {
    outputs.close();
    runs.close();
  }
}

async function report(runId: string, ...flags: readonly string[]) {
  return runCli(["run", "report", runId, "--db", dbPath, ...flags], { env: ENV, cwd: workspace });
}

describe("msa run report", () => {
  it("prints the Markdown a person reads, and exits 0", async () => {
    const { runId, stored } = await published("How does fts5 rank?", 2);

    const outcome = await report(runId);

    expect(outcome.code, outcome.stderr).toBe(0);
    expect(outcome.stdout).toBe(`${markdownOf(stored)}\n`);
  });

  it("prints report.json with --json, as the report itself", async () => {
    const { runId, written, stored } = await published("How does fts5 rank?", 2);

    const outcome = await report(runId, "--json");

    expect(outcome.code, outcome.stderr).toBe(0);
    // The whole document, not a wrapper around it: a program that pipes this into
    // `jq .sections` should not have to know where the report was nested.
    expect(outcome.stdout).toBe(reportJsonOf(stored));
    // And the artifact a reader parses is the report it published, field for field.
    expect(JSON.parse(outcome.stdout)).toEqual(written);
  });
});

describe("msa run report when there is nothing to report", () => {
  it("calls an id nobody created a missing run, not a missing report", async () => {
    await migrate();

    const outcome = await report("run_ffffffffffff");

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("E_STORE_NOT_FOUND");
    expect(outcome.stdout).toBe("");
  });

  it("says a run has not published yet, and exits 1", async () => {
    await migrate();
    const runId = await create("still queued?");

    const outcome = await report(runId);

    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toContain("E_REPORT_NOT_FOUND");
    expect(outcome.stderr).toContain("queued");
    // Nothing but the sentence: a reader that got half a report would be worse
    // off than one that got none.
    expect(outcome.stdout).toBe("");
  });

  it("refuses a call without an id", async () => {
    const outcome = await runCli(["run", "report", "--db", dbPath], { env: ENV, cwd: workspace });

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("E_INPUT_INVALID_VALUE");
  });
});

describe("msa run report --help", () => {
  it("documents the command and its flag, so the usage proves itself", async () => {
    const outcome = await runCli(["run", "report", "--help"], { env: ENV, cwd: workspace });

    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toContain("run report <run-id>");
    expect(outcome.stdout).toContain("--json");
    expect(outcome.stdout).toContain("E_REPORT_NOT_FOUND");
  });
});
