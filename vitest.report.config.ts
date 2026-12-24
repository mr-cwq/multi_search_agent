import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

/**
 * The report suite: `pnpm test:report`.
 *
 * Its own config, not an include in the default one, for the same reason the run
 * suite has one: it is a gate step with its own name in `gate-steps.json`, and a
 * step whose `run` is `pnpm test` would be a step that runs everything and calls
 * it one thing.
 *
 * `fileParallelism: false` because the cases share a batch of ten runs and each
 * one measures wall time — a second worker measuring its own batch would turn the
 * wall clock into a measure of the machine.
 */
const core = fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: { "@msa/core": core },
  },
  test: {
    include: ["report/*.test.ts"],
    exclude: ["report/live.test.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
