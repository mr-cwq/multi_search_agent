import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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

  /**
   * S4-09 on the command a user actually types: the same `msa search`, the same
   * output shape, and no key — because the source is a directory of recorded
   * provider bodies. Nothing here is a test hook: `MSA_SEARCH_SOURCE=fixture` is a
   * config an operator may run in, and this is what it does.
   */
  it("answers from a recorded cassette when the source is the fixture, with no key", async () => {
    const recorded = fileURLToPath(new URL("../../../eval/cassettes/q01-fts5-ranking", import.meta.url));

    const outcome = await runCli(["search", "--query", "sqlite fts5 bm25 ranking"], {
      env: { MSA_SEARCH_SOURCE: "fixture", MSA_SEARCH_FIXTURE: recorded, MSA_API_KEY: "" },
      cwd: workspace,
    });

    expect(outcome.code).toBe(0);

    const printed = JSON.parse(outcome.stdout) as { query: string; hits: readonly { url: string }[] };

    expect(printed.query).toBe("sqlite fts5 bm25 ranking");
    expect(printed.hits.length).toBeGreaterThan(0);
    expect(printed.hits[0]?.url).toMatch(/^https?:\/\//u);
  });

  it("refuses an unknown source given on the command line, naming the closed set", async () => {
    const outcome = await runCli(["search", "--query", "x", "--search-source", "bravee"], {
      env: { MSA_API_KEY: "test-key" },
      cwd: workspace,
    });

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toMatch(/^msa: E_INPUT_INVALID_VALUE: /);
    expect(outcome.stderr).toContain("searchSource");
    expect(outcome.stderr).toContain('"brave"');
    expect(outcome.stderr).toContain('"fixture"');
  });

  it("lists the flag in the usage text", async () => {
    const outcome = await runCli(["--help"], { cwd: workspace });

    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toMatch(/--search-source <src>\s+brave \| fixture/);
  });
});
