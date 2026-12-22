import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runCli } from "./support/run-cli.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "msa-config-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function writeConfig(body: string): Promise<string> {
  const path = join(workspace, "msa.config.json");
  await writeFile(path, body, "utf8");

  return path;
}

type ShownConfig = {
  readonly configVersion: number;
  readonly model: string;
  readonly logLevel: string;
  readonly dataDir: string;
  readonly budgetUsd: number;
  readonly apiKey: string | null;
};

function shown(stdout: string): ShownConfig {
  return JSON.parse(stdout) as ShownConfig;
}

describe("msa config show", () => {
  it("prints the effective configuration with the key masked", async () => {
    const outcome = await runCli(["config", "show"], {
      env: { MSA_API_KEY: "sk-live-topsecret", MSA_MODEL: "gpt-from-env" },
      cwd: workspace,
    });

    expect(outcome.code).toBe(0);
    expect(shown(outcome.stdout).model).toBe("gpt-from-env");
    expect(shown(outcome.stdout).apiKey).toBe("***");
    expect(outcome.stdout).not.toContain("sk-live-topsecret");
    expect(outcome.stderr).toBe("");
  });

  it("prints null for a key that is not configured", async () => {
    const outcome = await runCli(["config", "show"], {
      env: { MSA_API_KEY: "" },
      cwd: workspace,
    });

    expect(outcome.code).toBe(0);
    expect(shown(outcome.stdout).apiKey).toBeNull();
  });

  it("lets a flag beat the environment and the file", async () => {
    const configPath = await writeConfig(JSON.stringify({ configVersion: 1, model: "from-file" }));

    const withFlag = await runCli(
      ["config", "show", "--config", configPath, "--model", "from-flag"],
      { env: { MSA_MODEL: "from-env", MSA_API_KEY: "" }, cwd: workspace },
    );
    const envOnly = await runCli(["config", "show", "--config", configPath], {
      env: { MSA_MODEL: "from-env", MSA_API_KEY: "" },
      cwd: workspace,
    });
    const fileOnly = await runCli(["config", "show", "--config", configPath], {
      env: { MSA_API_KEY: "" },
      cwd: workspace,
    });

    expect(shown(withFlag.stdout).model).toBe("from-flag");
    expect(shown(envOnly.stdout).model).toBe("from-env");
    expect(shown(fileOnly.stdout).model).toBe("from-file");
  });

  it("exits 2 and names the key when the config file is incomplete", async () => {
    const configPath = await writeConfig(JSON.stringify({ model: "gpt-x" }));

    const outcome = await runCli(["config", "show", "--config", configPath], {
      env: { MSA_API_KEY: "" },
      cwd: workspace,
    });

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("E_INPUT_INVALID");
    expect(outcome.stderr).toContain("configVersion");
    expect(outcome.stdout).toBe("");
  });

  it("reports file name, line and column for broken JSON", async () => {
    const configPath = await writeConfig('{\n  "configVersion": 1,\n  "model": ,\n}');

    const outcome = await runCli(["config", "show", "--config", configPath], {
      env: { MSA_API_KEY: "" },
      cwd: workspace,
    });

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("msa.config.json");
    expect(outcome.stderr).toContain("line 3");
    expect(outcome.stderr).toMatch(/column \d+/);
  });

  it("reports a config file that was asked for by name but is not there", async () => {
    const outcome = await runCli(["config", "show", "--config", join(workspace, "absent.json")], {
      env: { MSA_API_KEY: "" },
      cwd: workspace,
    });

    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain("E_INPUT_INVALID");
    expect(outcome.stderr).toContain("absent.json");
  });
});
