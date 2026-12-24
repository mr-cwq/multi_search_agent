import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

/**
 * The config-swap suite: `pnpm test:configswap`.
 *
 * S4's exit asks for two swaps to be config edits: which model a run talks to and
 * which source it searches. The first is already true and is asserted here; S4-09
 * adds the second (`config.searchSource` + a fixture adapter that reads a recorded
 * cassette directory), and the case lands in this file.
 *
 * Nothing here dials. A wiring decision is visible from the factory's answer, and
 * a case that needed a key could not run in CI.
 */
const core = fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: { "@msa/core": core },
  },
  test: {
    include: ["configswap/*.test.ts"],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
