import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runCli } from "./support/run-cli.js";

/**
 * `run start` as a program: what it refuses before it spends anything, what its
 * help promises, and which exit code a caller can branch on.
 *
 * The full run — a real plan, rounds and a report — needs a network and a model,
 * so it is the run suite's job (`#41`). What is asserted here holds for every
 * invocation: the door checks, and the documented contract of the exit codes.
 */

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "msa-runstart-"));
});

afterEach(() => {
  rmSync(workdir, { recursive: true, force: true });
});

/** No keys in the environment, a private database, and the working dir kept clean. */
const env = {
  MSA_API_KEY: "",
  MSA_LLM_API_KEY: "",
  MSA_LLM: "",
};

function start(args: readonly string[]) {
  return runCli(["run", "start", ...args, "--db", join(workdir, "msa.sqlite")], {
    cwd: workdir,
    env,
  });
}

describe("run start, before it spends anything", () => {
  it("refuses to start without a question, with exit 2", async () => {
    const outcome = await start([]);

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("E_INPUT_INVALID_VALUE");
    expect(outcome.stderr).toContain("--question");
    // Nothing was printed on stdout: a run never existed, so no `run <id>` line.
    expect(outcome.stdout).toBe("");
  });

  it("refuses to start without a search key, and names the variable", async () => {
    const outcome = await start(["--question", "how does fts5 rank"]);

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("E_INPUT_INVALID");
    expect(outcome.stderr).toContain("MSA_API_KEY");
    // The refusal happens before the run is created: nothing to inspect, no id.
    expect(outcome.stdout).toBe("");
  });

  it("tells an unknown subcommand apart from a bad flag", async () => {
    const outcome = await runCli(["run", "fly"], { cwd: workdir, env });

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("unknown command");
  });
});

describe("the documented exit codes", () => {
  it("prints the table in --help, so the numbers are a contract and not folklore", async () => {
    const outcome = await runCli(["--help"]);

    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toContain("run start --question");
    expect(outcome.stdout).toContain("exit codes:");
    for (const line of [
      "  0  the run succeeded",
      "  1  the run failed",
      "  2  the input was refused",
      "  3  the run stopped",
      "  4  the run was cancelled",
      "  5  a source refused us",
    ]) {
      expect(outcome.stdout).toContain(line);
    }
  });
});
