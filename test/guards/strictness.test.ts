import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const tscBin = require.resolve("typescript/bin/tsc");

type TscOutcome = { code: number; output: string };

/** Spawning a cold tsc on a CI runner can take well over vitest's 5s default. */
const SPAWN_TIMEOUT_MS = 90_000;

async function typecheck(source: string): Promise<TscOutcome> {
  const dir = await mkdtemp(join(tmpdir(), "msa-guard-"));
  const file = join(dir, "fixture.ts");
  try {
    await writeFile(file, source, "utf8");
    const args = [
      tscBin,
      "--noEmit",
      "--strict",
      "--target",
      "es2023",
      "--module",
      "nodenext",
      "--moduleResolution",
      "nodenext",
      file,
    ];
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, args, { cwd: dir });
      return { code: 0, output: `${stdout}${stderr}` };
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failure.code ?? 1, output: `${failure.stdout ?? ""}${failure.stderr ?? ""}` };
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("typescript strictness guard", () => {
  it("rejects an implicit any, so strict mode is genuinely on", async () => {
    const outcome = await typecheck("export function add(a, b) {\n  return a + b;\n}\n");

    expect(outcome.code).not.toBe(0);
    expect(outcome.output).toContain("implicitly has an 'any' type");
  }, SPAWN_TIMEOUT_MS);

  it("accepts the same function once parameters are typed", async () => {
    const outcome = await typecheck(
      "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    );

    expect(outcome.code).toBe(0);
  }, SPAWN_TIMEOUT_MS);
});
