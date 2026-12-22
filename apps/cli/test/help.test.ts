import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const run = promisify(execFile);

const cliEntry = fileURLToPath(new URL("../dist/index.js", import.meta.url));

describe("msa --help", () => {
  it("starts from a real process and exits 0 with usage text", async () => {
    if (!existsSync(cliEntry)) {
      throw new Error(
        `CLI entry not built: ${cliEntry}\nRun \`pnpm build\` before \`pnpm test\`.`,
      );
    }

    const { stdout } = await run(process.execPath, [cliEntry, "--help"]);

    expect(stdout).toContain("usage: msa");
    expect(stdout).toMatch(/multi-search-agent/);
  });
});
