import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  GATE_VERSION,
  REPORT_STEP_KIND,
  STEP_OUTPUT_SCHEMA_VERSION,
  createMemoryRunStore,
  createMemoryStepOutputStore,
  migrateDatabase,
  openSqliteRunStore,
  openSqliteStepOutputStore,
  readReport,
  reportJsonOf,
  reportOf,
} from "@msa/core";
import type { Report, RunStore, StepOutputStore } from "@msa/core";

import { buildServer } from "../src/server.js";

/**
 * `GET /runs/:id/report`: the same artifact the CLI prints, served over HTTP.
 *
 * The API is a reader (ADR-0008), and this route is the one place where "reader"
 * means handing over a document rather than describing a log. What is asserted is
 * therefore the bytes, not a shape: a caller who fetches this and a caller who
 * pipes `msa run report --json` must receive the same document.
 */

const AT = 1766400000000;
const RUN_ID = "run_reported";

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

/** One run, told to publish `report` at `AT` through the stores' public API. */
function publish(
  runs: RunStore,
  outputs: StepOutputStore,
  runId: string,
  report: Report,
  ...statuses: readonly ("running" | "succeeded" | "failed" | "cancelled")[]
): void {
  assert.ok(
    runs.createRun({
      id: runId,
      question: "what about fts5",
      status: "queued",
      createdAt: AT,
      constraints: { maxRounds: 2, budgetUsd: 0.3 },
    }).ok,
  );

  const stepId = REPORT_STEP_KIND;
  const events = [
    {
      type: "step.created" as const,
      step: {
        id: stepId,
        runId,
        kind: REPORT_STEP_KIND,
        inputHash: "sha256:gate",
        status: "pending" as const,
        attempts: 1,
        createdAt: AT,
      },
    },
    { type: "step.status" as const, stepId, status: "running" as const, attempts: 1 },
  ];

  const stored = outputs.put({
    runId,
    stepId,
    kind: REPORT_STEP_KIND,
    inputHash: "sha256:gate",
    schemaVersion: STEP_OUTPUT_SCHEMA_VERSION,
    payload: report,
    createdAt: AT,
  });
  assert.ok(stored.ok);

  const ended = [
    {
      type: "step.ended" as const,
      stepId,
      outcome: "succeeded" as const,
      attempts: 1,
      outputHash: stored.value.outputHash,
    },
  ];

  const appended = [...events, ...ended, ...statuses.map((status) => ({ type: "run.status" as const, status }))];
  appended.forEach((payload, index) => {
    assert.ok(runs.appendEvent(runId, { eventId: `${runId}:ev:${String(index + 1)}`, at: AT + index, payload }).ok);
  });
}

async function withServer(
  runs: RunStore,
  outputs: StepOutputStore,
  body: (server: ReturnType<typeof buildServer>) => Promise<void>,
): Promise<void> {
  const server = buildServer({ store: runs, outputs });

  try {
    await body(server);
  } finally {
    await server.close();
  }
}

describe("GET /runs/:id/report", () => {
  it("serves the published report, as the same bytes the CLI prints", async () => {
    const runs = createMemoryRunStore();
    const outputs = createMemoryStepOutputStore();
    const written = reportWith(2);
    publish(runs, outputs, RUN_ID, written, "running", "succeeded");

    const stored = readReport(runs, outputs, RUN_ID);
    expect(stored.ok).toBe(true);

    await withServer(runs, outputs, async (server) => {
      const response = await server.inject({ method: "GET", url: `/runs/${RUN_ID}/report` });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("application/json");
      // One serializer, both entries: what a reader parses here is what a reader
      // parses from `msa run report --json`, down to the trailing newline.
      expect(response.body).toBe(stored.ok ? reportJsonOf(stored.value) : "");
      expect(response.json<Report>()).toEqual(written);
    });
  });

  it("answers a run with no report with 404 and a code, not a 500", async () => {
    const runs = createMemoryRunStore();
    const outputs = createMemoryStepOutputStore();
    assert.ok(
      runs.createRun({
        id: "run_queued",
        question: "still waiting",
        status: "queued",
        createdAt: AT,
        constraints: { maxRounds: 2, budgetUsd: 0.3 },
      }).ok,
    );

    await withServer(runs, outputs, async (server) => {
      const response = await server.inject({ method: "GET", url: "/runs/run_queued/report" });

      expect(response.statusCode).toBe(404);
      const body = response.json<{ code: string; message: string }>();
      expect(body.code).toBe("E_REPORT_NOT_FOUND");
      expect(body.message).toContain("queued");
    });
  });

  it("keeps an unknown run apart from a run without a report", async () => {
    const runs = createMemoryRunStore();
    const outputs = createMemoryStepOutputStore();
    publish(runs, outputs, RUN_ID, reportWith(1), "running", "succeeded");

    await withServer(runs, outputs, async (server) => {
      const response = await server.inject({ method: "GET", url: "/runs/run_nobody/report" });

      expect(response.statusCode).toBe(404);
      expect(response.json<{ code: string }>().code).toBe("E_STORE_NOT_FOUND");
    });
  });

  it("stays a read route: no writing the report, no re-running the gate", async () => {
    const runs = createMemoryRunStore();
    const outputs = createMemoryStepOutputStore();
    publish(runs, outputs, RUN_ID, reportWith(1), "running", "succeeded");

    await withServer(runs, outputs, async (server) => {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
        const response = await server.inject({ method, url: `/runs/${RUN_ID}/report` });

        expect(response.statusCode, method).toBe(404);
      }
    });
  });
});

/**
 * The one claim the two entries cannot make separately: that a reader who fetches
 * and a reader who pipes are handed the same document. Both read the same SQLite
 * file here — the CLI as a separate process, the API from inside this one.
 */
describe("the two entries, one report", () => {
  it("hands the CLI and the API byte-identical JSON for the same run", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "msa-report-api-"));
    const dbPath = join(workspace, "msa.sqlite");

    try {
      expect(migrateDatabase(dbPath).ok).toBe(true);

      const runs = openSqliteRunStore(dbPath);
      const outputs = openSqliteStepOutputStore(dbPath);
      assert.ok(runs.ok);
      assert.ok(outputs.ok);

      const written = reportWith(3);
      publish(runs.value, outputs.value, RUN_ID, written, "running", "succeeded");
      runs.value.close();
      outputs.value.close();

      const cliEntry = fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url));
      const printed = await new Promise<string>((resolve, reject) => {
        execFile(
          process.execPath,
          [cliEntry, "run", "report", RUN_ID, "--json", "--db", dbPath],
          { env: { ...process.env, MSA_API_KEY: "" }, cwd: workspace, windowsHide: true },
          (error, stdout, stderr) => {
            if (error === null) {
              resolve(stdout);
            } else {
              reject(new Error(`${error.message}\n${stderr}`));
            }
          },
        );
      });

      const reopenedRuns = openSqliteRunStore(dbPath);
      const reopenedOutputs = openSqliteStepOutputStore(dbPath);
      assert.ok(reopenedRuns.ok);
      assert.ok(reopenedOutputs.ok);

      try {
        await withServer(reopenedRuns.value, reopenedOutputs.value, async (server) => {
          const response = await server.inject({ method: "GET", url: `/runs/${RUN_ID}/report` });

          expect(response.statusCode).toBe(200);
          expect(response.body).toBe(printed);
          expect(JSON.parse(printed)).toEqual(written);
        });
      } finally {
        reopenedOutputs.value.close();
        reopenedRuns.value.close();
      }
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
