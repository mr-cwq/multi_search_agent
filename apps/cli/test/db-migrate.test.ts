import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { KNOWN_SCHEMA_VERSION } from "@msa/core";

import { runCli } from "./support/run-cli.js";

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "msa-db-"));
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe("msa db migrate", () => {
  it("creates the database and names every migration it ran", async () => {
    const path = join(workspace, "msa.sqlite");

    const outcome = await runCli(["db", "migrate", "--db", path], {
      env: { MSA_API_KEY: "" },
      cwd: workspace,
    });

    expect(outcome.code, outcome.stderr).toBe(0);
    expect(outcome.stdout).toContain("0001");
    expect(outcome.stderr).toBe("");
  });

  it("reports that there is nothing to do the second time", async () => {
    const path = join(workspace, "msa.sqlite");
    await runCli(["db", "migrate", "--db", path], { env: { MSA_API_KEY: "" }, cwd: workspace });

    const second = await runCli(["db", "migrate", "--db", path], {
      env: { MSA_API_KEY: "" },
      cwd: workspace,
    });

    expect(second.code).toBe(0);
    expect(second.stdout).toContain("up to date");
  });

  it("fails with a stable code when the database is newer than the code", async () => {
    const path = join(workspace, "msa.sqlite");
    await runCli(["db", "migrate", "--db", path], { env: { MSA_API_KEY: "" }, cwd: workspace });
    const db = new Database(path);
    db.pragma(`user_version = ${String(KNOWN_SCHEMA_VERSION + 3)}`);
    db.close();

    const outcome = await runCli(["db", "migrate", "--db", path], {
      env: { MSA_API_KEY: "" },
      cwd: workspace,
    });

    expect(outcome.code).not.toBe(0);
    expect(outcome.stderr).toContain("E_STORE_SCHEMA_TOO_NEW");
  });

  it("defaults to the database under the configured data dir", async () => {
    const outcome = await runCli(["db", "migrate"], {
      env: { MSA_API_KEY: "", MSA_DATA_DIR: join(workspace, "state") },
      cwd: workspace,
    });

    expect(outcome.code, outcome.stderr).toBe(0);
    const db = new Database(join(workspace, "state", "msa.sqlite"));
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(KNOWN_SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });
});
