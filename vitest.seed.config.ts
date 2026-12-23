import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

/**
 * Seeding the cassettes: `pnpm eval:seed`.
 *
 * The same config as the eval run, with one environment variable set, because the
 * happy path of `eval/seed.test.ts` is skipped unless it is asked for: seeding
 * writes into the repository, and a test run must never do that.
 */
const core = fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: { "@msa/core": core },
  },
  test: {
    include: ["eval/seed.test.ts"],
    environment: "node",
    testTimeout: 300_000,
    hookTimeout: 300_000,
    env: { MSA_SEED: "1" },
  },
});
