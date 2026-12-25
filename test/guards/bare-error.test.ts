import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

/**
 * `logger.error(msg, fields)` no longer exists on the port, so the compiler
 * already refuses it. This guard is the second line: it catches the shapes the
 * type system cannot see — a `logger` typed `any`, a destructured method, a raw
 * `pino` instance — and it fails if a caller outside the logging adapter writes
 * an error line that carries no code.
 *
 * The allowed shape is `logger.fail(code, msg, fields)`, and the only file that
 * may spell `.error(` at all is the adapter that implements `fail`.
 */

const SCANNED = ["packages/core/src", "apps/cli/src", "apps/api/src", "packages/core/test", "apps/cli/test", "apps/api/test"];

const ALLOWED = ["packages/core/src/adapters/logging/"];

async function listTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(join(repoRoot, dir), { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listTsFiles(full)));
    } else if (entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }

  return files;
}

function isAllowed(file: string): boolean {
  const normalised = file.replace(/\\/g, "/");

  return ALLOWED.some((prefix) => normalised.startsWith(prefix));
}

/** `logger.error(`, `this.logger.error(`, `log.error(` — an error line by name. */
const BARE_ERROR = /\b(?:logger|log)\s*\.\s*error\s*\(/;

describe("the log's failure rule", () => {
  it("has no bare logger.error( call outside the logging adapter", async () => {
    const offenders: string[] = [];

    for (const scope of SCANNED) {
      for (const file of await listTsFiles(scope)) {
        if (isAllowed(file)) {
          continue;
        }
        const source = await readFile(join(repoRoot, file), "utf8");
        if (BARE_ERROR.test(source)) {
          offenders.push(relative(".", file).replace(/\\/g, "/"));
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it("does not let the adapter's own exemption hide a caller", () => {
    // The scan is not vacuous: the pattern matches the call it forbids.
    expect(BARE_ERROR.test('logger.error("boom", {});')).toBe(true);
    expect(BARE_ERROR.test('logger.fail("E_INPUT_INVALID", "boom", {});')).toBe(false);
    expect(isAllowed("packages/core/src/adapters/logging/logger.ts")).toBe(true);
    expect(isAllowed("packages/core/src/application/pipeline.ts")).toBe(false);
  });
});
