import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

/**
 * The claims suite: `pnpm test:claims`.
 *
 * Its own config for the same reason `run/` and `report/` have one: it is a step
 * with its own name in `gate-steps.json` (S3), and a step whose `run` is `pnpm test`
 * would be a step that runs everything and calls it one thing.
 *
 * What it asks that the other suites do not: *does the support gate name the right
 * reason?* Every case stages one kind of failure — a claim that cites nothing, a
 * line outside the block, a passage whose offset moved, a row that outlived its
 * page — and asserts the code that comes back, not the fact that something was
 * refused. One case tampers with a real SQLite file to prove the gate reads the
 * store rather than a fixture.
 *
 * `fileParallelism: false` because the tamper case opens, closes and reopens one
 * database file; a second worker doing its own is fine in principle, and the suite
 * is short enough that the simpler rule wins.
 */
const core = fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: { "@msa/core": core },
  },
  test: {
    include: ["claims/*.test.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
