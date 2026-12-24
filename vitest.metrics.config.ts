import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

/**
 * The metrics suite: `pnpm test:metrics`.
 *
 * Its own config because it is its own step in `gate-steps.json`, the same reason
 * `run/`, `report/`, `claims/`, `inspect/`, `resilience/`, `configswap/` and
 * `load/` each have one: a step named `metrics` whose `run` is `pnpm test` would be
 * a step that runs everything and calls it one thing.
 *
 * What it asks: does `/metrics` say what the Prometheus grammar says it must, and
 * does it say everything the metric inventory promises? The reader in
 * `test/support/prometheus-text.ts` is written from the spec, so a green case
 * means the format is right rather than that our exporter agrees with itself.
 */
const core = fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: { "@msa/core": core },
  },
  test: {
    include: ["metrics/*.test.ts"],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
