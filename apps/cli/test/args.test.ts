import { describe, expect, it } from "vitest";

import { runCli } from "./support/run-cli.js";

describe("msa argument handling", () => {
  it("starts from a real process and exits 0 with usage text", async () => {
    const outcome = await runCli(["--help"]);

    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toContain("usage: msa");
    expect(outcome.stdout).toContain("multi-search-agent");
  });

  it("rejects an unknown option with exit 2 and a stable input code", async () => {
    const outcome = await runCli(["--bad-flag"]);

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("E_INPUT_INVALID_OPTION");
    expect(outcome.stderr).toContain("--bad-flag");
    expect(outcome.stdout).toBe("");
  });

  it("tells a malformed option value apart from an unknown option", async () => {
    const outcome = await runCli(["--version=1"]);

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("E_INPUT_INVALID_VALUE");
    expect(outcome.stderr).not.toContain("E_INPUT_INVALID_OPTION");
  });

  it("keeps both input failures inside the family prefix scripts match on", async () => {
    const unknown = await runCli(["--nope"]);
    const missing = await runCli(["--version=1"]);

    expect(unknown.stderr).toContain("E_INPUT_INVALID");
    expect(missing.stderr).toContain("E_INPUT_INVALID");
    expect(unknown.code).toBe(missing.code);
  });

  it("never reports an argument problem as an internal error", async () => {
    const outcome = await runCli(["--bad-flag"]);

    expect(outcome.stderr).not.toContain("E_INTERNAL");
  });
});
