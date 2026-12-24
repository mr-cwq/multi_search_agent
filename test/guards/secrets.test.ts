import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * The secrets step of `gate:s4`, on its first day.
 *
 * Two facts hold today and both matter: the ignore file keeps a real `.env` out of
 * the index while letting `.env.example` in, and nothing that looks like a `.env`
 * is tracked. S4-10 turns this file into the scanner — mode shapes plus entropy
 * over every tracked file and every build output, with line-level exemptions that
 * must say why.
 *
 * The scan reads `git ls-files` rather than walking the directory so that what is
 * checked is what would be published, not what happens to be on this disk.
 */
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

function tracked(): readonly string[] {
  const result = spawnSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" });

  if (result.status !== 0) {
    throw new Error(`git ls-files failed: ${result.stderr}`);
  }

  return result.stdout.split("\0").filter((entry) => entry !== "");
}

describe("the repository's secret hygiene", () => {
  it("ignores a real .env but keeps the example", () => {
    const ignore = readFileSync(new URL("../../.gitignore", import.meta.url), "utf8");

    expect(ignore).toMatch(/^\.env$/m);
    expect(ignore).toMatch(/^!\.env\.example$/m);
  });

  it("tracks no .env file", () => {
    const offenders = tracked().filter((path) => {
      const name = path.split("/").at(-1) ?? "";

      return name === ".env" || (name.startsWith(".env.") && name !== ".env.example");
    });

    expect(offenders).toEqual([]);
  });
});
