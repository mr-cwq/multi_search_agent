import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

/**
 * The inspect suite: `pnpm test:inspect`.
 *
 * It drives real runs through the real scheduler (`run/support/harness.ts`) and
 * then reads them back through the same `inspectRun` + `describeEvent` the CLI
 * prints. The seam is deliberately the read model, not the terminal: an assertion
 * on stdout would go red every time a label is reworded, and S4-08's acceptance
 * ("three commands to the failing step") is about what can be known, not about
 * column widths.
 */
const core = fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: { "@msa/core": core },
  },
  test: {
    include: ["inspect/*.test.ts"],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
