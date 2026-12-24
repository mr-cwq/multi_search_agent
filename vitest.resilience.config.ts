import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

/**
 * The resilience suite: `pnpm test:resilience`.
 *
 * It starts as the retry policy's own shape — two transport retries on a 500/1000
 * ladder, one immediate semantic repair, nothing for a decision — and S4-07 grows
 * it into the three things that keep a flaky world from becoming a flaky product:
 * a source that is cut off after three consecutive failures, a `Retry-After` the
 * scheduler honours but caps, and a fetch budget that belongs to one round.
 *
 * No network, no real waiting: the clock is injected and the policy is a value.
 */
const core = fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: { "@msa/core": core },
  },
  test: {
    include: ["resilience/*.test.ts"],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
