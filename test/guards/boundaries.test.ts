import { spawnSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const coreDir = join(repoRoot, "packages", "core");
const apiDir = join(repoRoot, "apps", "api");
const PROBE_FILE = "__boundary_probe.ts";

/** These tests spawn pnpm, eslint and tsc; a cold Windows runner needs more than 5s. */
const SPAWN_TIMEOUT_MS = 90_000;

type Outcome = { readonly code: number; readonly output: string };

/** pnpm/npx are .cmd shims on Windows, so they need a shell. */
function runPnpm(args: readonly string[], cwd: string = repoRoot): Outcome {
  const result = spawnSync("pnpm", [...args], {
    cwd,
    encoding: "utf8",
    shell: process.platform === "win32",
  });

  return { code: result.status ?? 1, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function runNode(args: readonly string[], cwd: string): Outcome {
  const result = spawnSync(process.execPath, [...args], { cwd, encoding: "utf8" });

  return { code: result.status ?? 1, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function withProbe<T>(layer: string, source: string, body: () => T): T {
  const path = join(coreDir, "src", layer, PROBE_FILE);
  writeFileSync(path, source, "utf8");
  try {
    return body();
  } finally {
    rmSync(path, { force: true });
  }
}

/**
 * `browser.ts` sits at `src` root rather than in a layer, so the probe is a sibling
 * the lint rule also covers (`browser*.ts`). Writing it next to the real file is the
 * point: the rule is matched by path, and a probe somewhere else would prove nothing
 * about the file that ships.
 */
const BROWSER_PROBE = "browser-probe.ts";

function withBrowserProbe<T>(source: string, body: () => T): T {
  const path = join(coreDir, "src", BROWSER_PROBE);
  writeFileSync(path, source, "utf8");
  try {
    return body();
  } finally {
    rmSync(path, { force: true });
  }
}

function lintBrowserProbe(): Outcome {
  return runPnpm(["exec", "eslint", join("packages", "core", "src", BROWSER_PROBE)]);
}

const ILLEGAL_IMPORTS = [
  {
    layer: "domain",
    source: 'import { ERROR_REGISTRY } from "../contracts/errors.js";\n\nexport const probe = ERROR_REGISTRY;\n',
  },
  {
    layer: "contracts",
    source: 'import { createLogger } from "../adapters/logging/logger.js";\n\nexport const probe = createLogger;\n',
  },
  {
    layer: "application",
    source: 'import { readConfigFile } from "../adapters/config/read-config-file.js";\n\nexport const probe = readConfigFile;\n',
  },
  {
    // Ports sit below the use cases; reaching up to one is the same mistake as
    // reaching up from any other layer, and tsc -b would refuse it too.
    layer: "ports",
    source: 'import { createRun } from "../application/create-run.js";\n\nexport const probe = createRun;\n',
  },
] as const;

describe("layer boundaries are enforced by lint", () => {
  for (const { layer, source } of ILLEGAL_IMPORTS) {
    it(`rejects ${layer} importing a layer above it`, () => {
      const outcome = withProbe(layer, source, () =>
        runPnpm(["exec", "eslint", join("packages", "core", "src", layer, PROBE_FILE)]),
      );

      expect(outcome.code, outcome.output).not.toBe(0);
      expect(outcome.output).toContain("no-restricted-imports");
      expect(outcome.output).toContain("may only depend on");
    }, SPAWN_TIMEOUT_MS);
  }

  it("leaves a legal downward import alone", () => {
    const outcome = withProbe(
      "adapters",
      'import { APP_ERROR_CODES } from "../domain/errors.js";\n\nexport const probe = APP_ERROR_CODES;\n',
      () => runPnpm(["exec", "eslint", join("packages", "core", "src", "adapters", PROBE_FILE)]),
    );

    expect(outcome.code, outcome.output).toBe(0);
  }, SPAWN_TIMEOUT_MS);

  it("keeps the database driver out of the layers that may not use packages", () => {
    const outcome = withProbe(
      "domain",
      'import Database from "better-sqlite3";\n\nexport const probe = Database;\n',
      () => runPnpm(["exec", "eslint", join("packages", "core", "src", "domain", PROBE_FILE)]),
    );

    expect(outcome.code, outcome.output).not.toBe(0);
    expect(outcome.output).toContain("no-restricted-imports");
    expect(outcome.output).toContain("better-sqlite3");
  }, SPAWN_TIMEOUT_MS);
});

describe("the browser door is enforced by lint", () => {
  it("rejects an adapter behind the door, which is how a bundle would break", () => {
    const outcome = withBrowserProbe(
      'export * from "./adapters/sqlite/run-store.js";\n',
      lintBrowserProbe,
    );

    expect(outcome.code, outcome.output).not.toBe(0);
    expect(outcome.output).toContain("no-restricted-imports");
    expect(outcome.output).toContain("nothing else");
  }, SPAWN_TIMEOUT_MS);

  it("rejects a node built-in behind the door", () => {
    const outcome = withBrowserProbe(
      'import { readFileSync } from "node:fs";\n\nexport const probe = readFileSync;\n',
      lintBrowserProbe,
    );

    expect(outcome.code, outcome.output).not.toBe(0);
    expect(outcome.output).toContain("must not reach a node built-in");
  }, SPAWN_TIMEOUT_MS);

  it("allows the use cases the door does open onto", () => {
    const outcome = withBrowserProbe(
      'export { describeEvent } from "./application/describe-event.js";\nexport { usageOf } from "./application/run-usage.js";\nexport { failuresOf } from "./application/step-failures.js";\nexport { stepTimingsOf } from "./application/step-summary.js";\n',
      lintBrowserProbe,
    );

    expect(outcome.code, outcome.output).toBe(0);
  }, SPAWN_TIMEOUT_MS);
});

describe("layer boundaries are enforced by project references", () => {
  it("fails tsc --build when a layer reaches upward", () => {
    const outcome = withProbe(
      "domain",
      'import { ERROR_REGISTRY } from "../contracts/errors.js";\n\nexport const probe = ERROR_REGISTRY;\n',
      () => runPnpm(["exec", "tsc", "-b", join("packages", "core", "tsconfig.build.json"), "--force"]),
    );

    // Restore a clean build graph before the next test looks at it.
    runPnpm(["exec", "tsc", "-b", join("packages", "core", "tsconfig.build.json")]);

    expect(outcome.code, outcome.output).not.toBe(0);
    expect(outcome.output).toMatch(/TS6307|not listed within the file list/);
  }, SPAWN_TIMEOUT_MS);
});

describe("callers can only use the published entry", () => {
  it("refuses a deep import that bypasses package exports", () => {
    expect(existsSync(join(coreDir, "dist", "index.js"))).toBe(true);

    const deep = runNode(
      ["--input-type=module", "-e", "await import('@msa/core/dist/domain/run.js')"],
      apiDir,
    );

    expect(deep.code).not.toBe(0);
    expect(deep.output).toContain("ERR_PACKAGE_PATH_NOT_EXPORTED");
  }, SPAWN_TIMEOUT_MS);

  it("allows the barrel import", () => {
    const barrel = runNode(
      ["--input-type=module", "-e", "const m = await import('@msa/core'); console.log(m.APP_NAME)"],
      apiDir,
    );

    expect(barrel.code, barrel.output).toBe(0);
    expect(barrel.output).toContain("multi-search-agent");
  }, SPAWN_TIMEOUT_MS);
});
