import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runCli } from "./support/run-cli.js";

/**
 * `msa search` without a key is the ticket's second acceptance criterion, and it
 * is about the process a user gets: exit 2, and one line on stderr in the house
 * format. The key itself never appears — not in the message, not in the usage.
 */

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "msa-search-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

describe("msa search", () => {
  it("refuses to start without a provider key, and says which variable to set", async () => {
    const outcome = await runCli(["search", "--query", "node 22 sqlite"], {
      env: { MSA_API_KEY: "" },
      cwd: workspace,
    });

    expect(outcome.code).toBe(2);
    expect(outcome.stdout).toBe("");
    expect(outcome.stderr).toMatch(/^msa: E_INPUT_INVALID: /);
    expect(outcome.stderr).toContain("MSA_API_KEY");
  });

  it("asks for the query before it asks for the key", async () => {
    const outcome = await runCli(["search"], { env: { MSA_API_KEY: "sk-live-never-printed" }, cwd: workspace });

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toMatch(/^msa: E_INPUT_INVALID_VALUE: /);
    expect(outcome.stdout).not.toContain("sk-live-never-printed");
    expect(outcome.stderr).not.toContain("sk-live-never-printed");
  });
});
