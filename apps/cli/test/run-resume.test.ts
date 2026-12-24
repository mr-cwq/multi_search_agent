import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { cancelRun, createRun, openSqliteRunStore } from "@msa/core";

import { runCli } from "./support/run-cli.js";

/**
 * `run resume` as a program: the door checks, the status it answers a finished
 * run with, and the refusal a second writer earns.
 *
 * What a resume *does* to a log is `resumeRun`'s own suite; what only a real
 * process can show is the exit code, because the CLI's contract is the number a
 * script branches on. No key and no model are set here: nothing in this file
 * should reach a paid call, and a test that needed one would say so by failing.
 */

let workdir: string;
let dbPath: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "msa-resume-"));
  dbPath = join(workdir, "msa.sqlite");
});

afterEach(() => {
  rmSync(workdir, { recursive: true, force: true });
});

const env = {
  MSA_API_KEY: "",
  MSA_LLM_API_KEY: "",
  MSA_LLM: "",
};

function resume(args: readonly string[]) {
  return runCli(["run", "resume", ...args, "--db", dbPath], { cwd: workdir, env });
}

/** A run on disk, in the state the test needs, without starting a pipeline. */
function seed(status: "queued" | "running" | "cancelled"): string {
  const at = Date.now();
  const opened = openSqliteRunStore(dbPath);
  if (!opened.ok) {
    throw new Error(`store did not open: ${opened.error.message}`);
  }

  try {
    const created = createRun(
      { store: opened.value, now: () => at, newRunId: () => "run_seeded" },
      { question: "what is already on disk", budgetUsd: 0.1 },
    );
    if (!created.ok) {
      throw new Error(`run was not created: ${created.error.message}`);
    }

    const runId = created.value.run.id;

    if (status === "running") {
      const started = opened.value.appendEvent(runId, {
        eventId: `${runId}:run:running`,
        at,
        payload: { type: "run.status", status: "running" },
      });
      if (!started.ok) {
        throw new Error(`run was not started: ${started.error.message}`);
      }
    }

    if (status === "cancelled") {
      const cancelled = cancelRun(
        { runs: opened.value, clock: { now: () => at, sleep: () => Promise.resolve(true) } },
        { runId },
      );
      if (!cancelled.ok) {
        throw new Error(`run was not cancelled: ${cancelled.error.message}`);
      }
    }

    return runId;
  } finally {
    opened.value.close();
  }
}

describe("run resume, before it spends anything", () => {
  it("refuses without a run id, with exit 2", async () => {
    const outcome = await resume([]);

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("E_INPUT_INVALID_VALUE");
    expect(outcome.stderr).toContain("run id");
    expect(outcome.stdout).toBe("");
  });

  it("refuses an id that is not on disk, with exit 2", async () => {
    const outcome = await resume(["run_nothing_here"]);

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("E_STORE_NOT_FOUND");
    expect(outcome.stdout).toBe("");
  });
});

describe("run resume on a run that is already over", () => {
  it("answers with the status's own exit code, and does not need a key to do it", async () => {
    const runId = seed("cancelled");

    const outcome = await resume([runId]);

    // 4 is `cancelled`, from the same table `inspect` and `--help` quote.
    expect(outcome.code).toBe(4);
    expect(outcome.stdout).toContain(`run ${runId}`);
    // Diagnostics on stderr are fine; a refusal is not.
    expect(outcome.stderr).not.toContain("msa:");
  });

  it("writes nothing: a finished run is a fact, not a draft", async () => {
    const runId = seed("cancelled");
    const before = await inspectEvents(runId);

    await resume([runId]);

    expect(await inspectEvents(runId)).toEqual(before);
  });
});

describe("run resume on a run that may still be alive", () => {
  it("refuses with E_STORE_BUSY while the log is fresh, and starts nothing", async () => {
    // A run that has been `running` for a moment and whose log stops there: the
    // shape a killed process leaves is the same as the shape a slow one leaves, so
    // the resumer must wait for silence rather than race the second writer.
    const runId = seed("running");

    const outcome = await resume([runId]);

    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toContain("E_STORE_BUSY");
    expect(outcome.stdout).toBe("");
  });

  it("gets past the owner check for a queued run, and stops at the missing key instead", async () => {
    const runId = seed("queued");

    const outcome = await resume([runId]);

    // Nobody has ever held a queued run, so the resume is allowed to proceed; it
    // then refuses at the door every paid command has (exit 2, and it says which
    // variable is missing) rather than three steps into a run it cannot search.
    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("MSA_API_KEY");
  });

  it("lets an operator who knows the process is dead say so, instead of waiting", async () => {
    // Thirty seconds of silence is the default guess about a process nobody can
    // see. An operator watching `taskkill` land does not have to guess: `--stale-after
    // 0` says the log's age is settled, and the resume proceeds past the owner
    // check to the door it shares with every paid command.
    const runId = seed("running");

    const outcome = await resume([runId, "--stale-after", "0"]);

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("MSA_API_KEY");
    expect(outcome.stderr).not.toContain("E_STORE_BUSY");
  });

  it("refuses a threshold that is not a whole number of milliseconds", async () => {
    const runId = seed("running");

    const outcome = await resume([runId, "--stale-after", "soon"]);

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("E_INPUT_INVALID_VALUE");
    expect(outcome.stderr).toContain("stale-after");
  });
});

async function inspectEvents(runId: string): Promise<readonly string[]> {
  const outcome = await runCli(["inspect", runId, "--db", dbPath], { cwd: workdir, env });

  expect(outcome.code).toBe(0);

  return outcome.stdout.split("\n").filter((line) => line.startsWith("  "));
}
