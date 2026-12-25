import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openSqliteRunStore } from "@msa/core";
import type { RunStore, Step } from "@msa/core";
import Database from "better-sqlite3";

import { runCli } from "./support/run-cli.js";

let workspace: string;
let dbPath: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "msa-spine-"));
  dbPath = join(workspace, "msa.sqlite");
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

const ENV = { MSA_API_KEY: "", MSA_LOG_LEVEL: "info" };

async function create(question: string): Promise<{ id: string; code: number; stdout: string; stderr: string }> {
  const outcome = await runCli(["run", "create", "--db", dbPath, "--question", question], {
    env: ENV,
    cwd: workspace,
  });

  return { id: outcome.stdout.trim(), ...outcome };
}

describe("msa run create", () => {
  it("prints the id of the run it created and exits 0", async () => {
    const outcome = await create("What changed in Node 22's sqlite support?");

    expect(outcome.code, outcome.stderr).toBe(0);
    expect(outcome.id).toMatch(/^run_[0-9a-f]{12}$/);
  });

  it("refuses a create without a question", async () => {
    const outcome = await runCli(["run", "create", "--db", dbPath], { env: ENV, cwd: workspace });

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("E_INPUT_INVALID");
    expect(outcome.stderr).toContain("question");
  });

  it("refuses a blank question instead of storing an empty run", async () => {
    const outcome = await runCli(["run", "create", "--db", dbPath, "--question", "   "], {
      env: ENV,
      cwd: workspace,
    });

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("E_INPUT_INVALID_VALUE");
  });
});

describe("msa inspect", () => {
  it("reads back a run from a later process, so it really is on disk", async () => {
    const created = await create("durable question?");
    expect(created.code).toBe(0);

    // A second process, a second connection: nothing is remembered in memory.
    const outcome = await runCli(["inspect", created.id, "--db", dbPath], { env: ENV, cwd: workspace });

    expect(outcome.code, outcome.stderr).toBe(0);
    expect(outcome.stdout).toContain(`run ${created.id}`);
    expect(outcome.stdout).toContain("status queued");
    expect(outcome.stdout).toMatch(/created \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
    expect(outcome.stdout).toContain("events 1");
    expect(outcome.stdout).toMatch(/1 {2}run\.created {2}\d{4}-\d{2}-\d{2}T/);
  });

  it("exits 2 with a not-found code for an id nobody created", async () => {
    const outcome = await runCli(["inspect", "run_ffffffffffff", "--db", dbPath], {
      env: ENV,
      cwd: workspace,
    });

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("E_STORE_NOT_FOUND");
    expect(outcome.stdout).toBe("");
  });
});

/**
 * The inspect half of "the log says how it went": these events are written
 * through the store's own public API, then read back by a *separate* CLI
 * process, so what is asserted is what an operator would actually see.
 */
function appendForInspect(runId: string): void {
  const opened = openSqliteRunStore(dbPath);
  if (!opened.ok) {
    throw new Error(`could not open ${dbPath}: ${opened.error.message}`);
  }

  const store: RunStore = opened.value;
  const step: Step = {
    id: "step_01",
    runId,
    kind: "synthesize",
    inputHash: "sha256:abc",
    status: "pending",
    attempts: 0,
    createdAt: 1766400000000,
  };

  const appended = [
    store.appendEvent(runId, { eventId: "ev_2", at: 1766400100000, payload: { type: "run.status", status: "running" } }),
    store.appendEvent(runId, { eventId: "ev_3", at: 1766400200000, payload: { type: "step.created", step } }),
    store.appendEvent(runId, {
      eventId: "ev_4",
      at: 1766400300000,
      payload: { type: "step.status", stepId: step.id, status: "running", attempts: 1 },
    }),
    store.appendEvent(runId, {
      eventId: "ev_5",
      at: 1766400400000,
      payload: {
        type: "step.ended",
        stepId: step.id,
        outcome: "failed",
        code: "E_LLM_TIMEOUT",
        attempts: 1,
        usage: { inputTokens: 900, outputTokens: 0, microUsd: 2700 },
        pricingVersion: "prices-2026-12",
      },
    }),
    store.appendEvent(runId, {
      eventId: "ev_6",
      at: 1766400500000,
      payload: {
        type: "step.retried",
        stepId: step.id,
        attempt: 2,
        retryClass: "transport",
        delayMs: 500,
        cause: "E_LLM_TIMEOUT",
      },
    }),
    store.appendEvent(runId, {
      eventId: "ev_7",
      at: 1766400600000,
      payload: { type: "step.status", stepId: step.id, status: "running", attempts: 2 },
    }),
    store.appendEvent(runId, {
      eventId: "ev_8",
      at: 1766400700000,
      payload: {
        type: "step.ended",
        stepId: step.id,
        outcome: "succeeded",
        attempts: 2,
        usage: { inputTokens: 1200, outputTokens: 300, microUsd: 3550 },
        pricingVersion: "prices-2026-12",
        outputHash: "sha256:0f1e",
      },
    }),
    store.appendEvent(runId, {
      eventId: "ev_9",
      at: 1766400800000,
      payload: {
        type: "run.degraded",
        reason: "budget_query_halved",
        atRound: 2,
        detail: "half the queries fit",
      },
    }),
    store.appendEvent(runId, { eventId: "ev_10", at: 1766400900000, payload: { type: "run.heartbeat", at: 1766400900000 } }),
  ];

  for (const result of appended) {
    if (!result.ok) {
      throw new Error(`append failed: ${result.error.code} ${result.error.message}`);
    }
  }

  opened.value.close();
}

/**
 * The gate's own judgement, written through the store's public API: a step that
 * began and ended, with the numbers it counted. `msa inspect` sees only events, so
 * this is what "the log says what was refused" means at the command level.
 */
function appendGateForInspect(runId: string): void {
  const opened = openSqliteRunStore(dbPath);
  if (!opened.ok) {
    throw new Error(`could not open ${dbPath}: ${opened.error.message}`);
  }

  const store: RunStore = opened.value;
  const step: Step = {
    id: "support-gate",
    runId,
    kind: "support-gate",
    inputHash: "sha256:def",
    status: "pending",
    attempts: 0,
    createdAt: 1766401000000,
  };

  const appended = [
    store.appendEvent(runId, {
      eventId: "ev_gate_1",
      at: 1766401000000,
      payload: { type: "step.created", step },
    }),
    store.appendEvent(runId, {
      eventId: "ev_gate_2",
      at: 1766401000500,
      payload: { type: "step.status", stepId: step.id, status: "running", attempts: 1 },
    }),
    store.appendEvent(runId, {
      eventId: "ev_gate_3",
      at: 1766401001000,
      payload: {
        type: "step.ended",
        stepId: step.id,
        outcome: "succeeded",
        attempts: 1,
        outputHash: "sha256:0a0a",
        stats: {
          claimsTotal: 3,
          unsupportedTotal: 1,
          citationOffered: 3,
          citationResolved: 2,
          citationResolveRatio: 2 / 3,
          byReason: { no_citation: 0, missing_evidence: 1, offset_mismatch: 0, source_gone: 0 },
        },
      },
    }),
  ];

  for (const result of appended) {
    if (!result.ok) {
      throw new Error(`append failed: ${result.error.code} ${result.error.message}`);
    }
  }

  opened.value.close();
}

describe("msa inspect on a log with more to say", () => {
  it("prints how each attempt ended, what it cost, why it retried and what the run gave up", async () => {
    const created = await create("what does the log know?");
    expect(created.code).toBe(0);
    appendForInspect(created.id);

    const outcome = await runCli(["inspect", created.id, "--db", dbPath], { env: ENV, cwd: workspace });

    expect(outcome.code, outcome.stderr).toBe(0);
    expect(outcome.stdout).toContain("events 10");
    expect(outcome.stdout).toMatch(/step\.ended .*outcome=failed code=E_LLM_TIMEOUT attempts=1 /);
    expect(outcome.stdout).toMatch(/usage=inputTokens=900 outputTokens=0 microUsd=2700 pricing=prices-2026-12/);
    expect(outcome.stdout).toMatch(/step\.retried .*attempt=2 class=transport delayMs=500 cause="E_LLM_TIMEOUT"/);
    expect(outcome.stdout).toMatch(/step\.ended .*outcome=succeeded attempts=2 usage=inputTokens=1200/);
    expect(outcome.stdout).toMatch(/run\.degraded .*reason=budget_query_halved round=2 detail="half the queries fit"/);
    expect(outcome.stdout).toMatch(/run\.heartbeat .*\d{4}-\d{2}-\d{2}T/);
  });

  it("prints what the gate vouched for and what it refused", async () => {
    const created = await create("did the gate say anything?");
    expect(created.code).toBe(0);
    appendGateForInspect(created.id);

    const outcome = await runCli(["inspect", created.id, "--db", dbPath], { env: ENV, cwd: workspace });

    expect(outcome.code, outcome.stderr).toBe(0);
    expect(outcome.stdout).toContain("step=support-gate kind=support-gate");
    // The numbers the gate stored, on the line that reports the judgement: a reader
    // of the log sees the refusal rate without fetching an artifact.
    expect(outcome.stdout).toMatch(
      /step\.ended .*step=support-gate outcome=succeeded attempts=1 .*claims=3 unsupported=1 resolved=0\.667/,
    );
  });

  it("prints a row written by a newer build instead of dying on it", async () => {
    const created = await create("what if the log is newer than the reader?");
    expect(created.code).toBe(0);

    // The only honest way to simulate a rollback deploy: a row this build has
    // no contract for, written by the store that will own the file tomorrow.
    const db = new Database(dbPath);
    db.prepare("INSERT INTO run_events (run_id, seq, event_id, at, payload) VALUES (?, ?, ?, ?, ?)").run(
      created.id,
      2,
      "ev_future",
      1766400200000,
      JSON.stringify({ type: "run.compacted", kept: 3 }),
    );
    db.prepare("UPDATE runs SET last_seq = ? WHERE id = ?").run(2, created.id);
    db.close();

    const outcome = await runCli(["inspect", created.id, "--db", dbPath], { env: ENV, cwd: workspace });

    expect(outcome.code, outcome.stderr).toBe(0);
    expect(outcome.stdout).toContain("run.compacted");
    expect(outcome.stdout).toContain('payload={"type":"run.compacted","kept":3}');
  });
});

/**
 * A run that ended by failing its plan step, written through the store's public
 * API so the CLI reads it from a real file in a real second process. The first
 * attempt carries a `detail` naming the endpoint it could not reach: that is the
 * sentence S4-08 says must arrive scrubbed.
 */
function appendFailureForInspect(runId: string): void {
  const opened = openSqliteRunStore(dbPath);
  if (!opened.ok) {
    throw new Error(`could not open ${dbPath}: ${opened.error.message}`);
  }

  const store: RunStore = opened.value;
  const step: Step = {
    id: "plan",
    runId,
    kind: "plan",
    inputHash: "sha256:plan",
    status: "pending",
    attempts: 0,
    createdAt: 1766402000000,
  };

  const appended = [
    // A run may not jump from queued to failed: the log's own table insists it was
    // running first, and this fixture is written through the same table.
    store.appendEvent(runId, {
      eventId: "ev_f_0",
      at: 1766401999000,
      payload: { type: "run.status", status: "running" },
    }),
    store.appendEvent(runId, { eventId: "ev_f_1", at: 1766402000000, payload: { type: "step.created", step } }),
    store.appendEvent(runId, {
      eventId: "ev_f_2",
      at: 1766402001000,
      payload: { type: "step.status", stepId: step.id, status: "running", attempts: 1 },
    }),
    store.appendEvent(runId, {
      eventId: "ev_f_3",
      at: 1766402002000,
      payload: {
        type: "step.ended",
        stepId: step.id,
        outcome: "failed",
        code: "E_LLM_TIMEOUT",
        attempts: 1,
        detail: "the model did not answer at https://llm.example.test/v1/chat",
      },
    }),
    store.appendEvent(runId, {
      eventId: "ev_f_4",
      at: 1766402003000,
      payload: {
        type: "step.retried",
        stepId: step.id,
        attempt: 2,
        retryClass: "transport",
        delayMs: 500,
        cause: "E_LLM_TIMEOUT",
      },
    }),
    store.appendEvent(runId, {
      eventId: "ev_f_5",
      at: 1766402003500,
      payload: { type: "step.status", stepId: step.id, status: "running", attempts: 2 },
    }),
    store.appendEvent(runId, {
      eventId: "ev_f_6",
      at: 1766402004500,
      payload: { type: "step.ended", stepId: step.id, outcome: "failed", code: "E_LLM_TIMEOUT", attempts: 2 },
    }),
    store.appendEvent(runId, {
      eventId: "ev_f_7",
      at: 1766402005000,
      payload: { type: "run.status", status: "failed" },
    }),
  ];

  for (const result of appended) {
    if (!result.ok) {
      throw new Error(`append failed: ${result.error.code} ${result.error.message}`);
    }
  }

  opened.value.close();
}

describe("msa inspect on a run that failed", () => {
  it("names the step, the first time it failed, and the code, with the address masked", async () => {
    const created = await create("why did it die?");
    expect(created.code).toBe(0);
    appendFailureForInspect(created.id);

    const outcome = await runCli(["inspect", created.id, "--db", dbPath], { env: ENV, cwd: workspace });

    expect(outcome.code, outcome.stderr).toBe(0);
    expect(outcome.stdout).toContain("status failed");
    expect(outcome.stdout).toContain("failures 1");
    // Attempts and the *first* failure's clock, not the last retry's.
    const firstFailedAt = new Date(1766402002000).toISOString();
    expect(outcome.stdout).toContain(
      `plan kind=plan attempts=2 first_failed=${firstFailedAt} code=E_LLM_TIMEOUT detail=`,
    );
    // The page the step could not read is not reprinted into a ticket.
    expect(outcome.stdout).not.toContain("llm.example.test");
    expect(outcome.stdout).toContain("the model did not answer at ***");
  });

  it("says there are no failures instead of saying nothing", async () => {
    const created = await create("which run has nothing to blame?");
    expect(created.code).toBe(0);

    const outcome = await runCli(["inspect", created.id, "--db", dbPath], { env: ENV, cwd: workspace });

    expect(outcome.code, outcome.stderr).toBe(0);
    expect(outcome.stdout).toContain("failures none");
  });
});

describe("msa export", () => {
  it("writes the log to stdout as JSONL, seq-dense from 1", async () => {
    const created = await create("export me?");
    expect(created.code).toBe(0);
    appendFailureForInspect(created.id);

    const outcome = await runCli(["export", created.id, "--db", dbPath], { env: ENV, cwd: workspace });

    expect(outcome.code, outcome.stderr).toBe(0);

    const lines = outcome.stdout.split("\n").filter((line) => line.trim() !== "");
    expect(lines).toHaveLength(9);

    const parsed = lines.map((line) => JSON.parse(line) as { seq: number; payload: { type: string } });
    expect(parsed.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(parsed[0]?.payload.type).toBe("run.created");
    // The exported detail is as clean as the printed one.
    expect(outcome.stdout).not.toContain("llm.example.test");
  });

  it("writes the same bytes to a file when asked", async () => {
    const created = await create("export me to a file?");
    expect(created.code).toBe(0);
    appendFailureForInspect(created.id);

    const target = join(workspace, "events.jsonl");
    const outcome = await runCli(["export", created.id, "--db", dbPath, "--out", target], {
      env: ENV,
      cwd: workspace,
    });

    expect(outcome.code, outcome.stderr).toBe(0);
    expect(outcome.stdout).toBe("");

    const written = await readFile(target, "utf8");
    expect(written.split("\n").filter((line) => line.trim() !== "")).toHaveLength(9);
    expect(written).toMatch(/"seq":1/);
  });

  it("refuses an id nobody created, and writes no file at all", async () => {
    const target = join(workspace, "missing.jsonl");

    const outcome = await runCli(["export", "run_ffffffffffff", "--db", dbPath, "--out", target], {
      env: ENV,
      cwd: workspace,
    });

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("E_STORE_NOT_FOUND");
    expect(outcome.stdout).toBe("");
    // Not half a file: nothing at all.
    await expect(readFile(target, "utf8")).rejects.toThrow();
  });
});

describe("correlation ids on the spine", () => {
  it("logs every line of a create with the same run_id it printed", async () => {
    const created = await create("which id will the logs carry?");

    const lines = created.stderr
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line["run_id"]).toBe(created.id);
      expect(typeof line["level"]).toBe("string");
      expect(typeof line["msg"]).toBe("string");
    }
  });

  it("logs an inspect with the same run_id as the run it read", async () => {
    const created = await create("inspect logs too");
    const outcome = await runCli(["inspect", created.id, "--db", dbPath], { env: ENV, cwd: workspace });

    const lines = outcome.stderr
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line["run_id"]).toBe(created.id);
    }
  });
});


