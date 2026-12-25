import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runCli } from "./support/run-cli.js";

/**
 * `msa eval record` is the live half of the cassette, so its input checks are all
 * this suite can afford: the happy path needs a key, a provider and the public
 * internet. What is asserted here is the part that must not need any of them —
 * which argument is missing, and which failure comes first.
 */

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "msa-eval-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

describe("msa eval record", () => {
  it("asks for the question before it asks for the key", async () => {
    const outcome = await runCli(["eval", "record", "--out", join(workspace, "c")], {
      env: { MSA_API_KEY: "sk-live-never-printed" },
      cwd: workspace,
    });

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toMatch(/^msa: E_INPUT_INVALID_VALUE: /);
    expect(outcome.stderr).toContain("--question");
    expect(outcome.stderr).not.toContain("sk-live-never-printed");
  });

  it("asks for the output directory", async () => {
    const outcome = await runCli(["eval", "record", "--question", "how does fts5 rank"], {
      env: { MSA_API_KEY: "sk-live-never-printed" },
      cwd: workspace,
    });

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toMatch(/^msa: E_INPUT_INVALID_VALUE: /);
    expect(outcome.stderr).toContain("--out");
  });

  it("refuses to start without a provider key, and says which variable to set", async () => {
    const outcome = await runCli(
      ["eval", "record", "--question", "how does fts5 rank", "--out", join(workspace, "c")],
      { env: { MSA_API_KEY: "" }, cwd: workspace },
    );

    expect(outcome.code).toBe(2);
    expect(outcome.stdout).toBe("");
    expect(outcome.stderr).toMatch(/^msa: E_INPUT_INVALID: /);
    expect(outcome.stderr).toContain("MSA_API_KEY");
  });

  it("refuses a fixture source, because a recording is made from the provider", async () => {
    // Otherwise the collector would tee nothing and this command would write an
    // empty cassette that looks like a recording. A key is set on purpose: the
    // refusal has to be about the source, not about the missing secret.
    const outcome = await runCli(
      ["eval", "record", "--question", "how does fts5 rank", "--out", join(workspace, "c")],
      { env: { MSA_API_KEY: "sk-live-never-printed", MSA_SEARCH_SOURCE: "fixture" }, cwd: workspace },
    );

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toMatch(/^msa: E_INPUT_INVALID_VALUE: /);
    expect(outcome.stderr).toContain("MSA_SEARCH_SOURCE");
    expect(outcome.stderr).toContain("fixture");
    expect(outcome.stderr).not.toContain("sk-live-never-printed");
  });

  it("is listed in the usage text", async () => {
    const outcome = await runCli(["--help"], { cwd: workspace });

    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toContain("eval record");
    // `--out` serves two exits now: a cassette directory here, a file for `export`.
    expect(outcome.stdout).toMatch(/--out <path>\s+the cassette directory `eval record` writes/);
  });
});
