import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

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
