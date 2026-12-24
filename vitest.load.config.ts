import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

/**
 * The load suite: `pnpm test:load`.
 *
 * S4's exit asks whether ten concurrent runs stay inside a memory ceiling, leak no
 * handle and raise no unhandled rejection. That question is answered in one
 * process on purpose: child-process RSS is not readable the same way on Windows
 * and Linux, and what the acceptance criterion is really about is whether this
 * code stays bounded, not how Node's process model behaves.
 *
 * S4-10 raises the case from two runs to ten and adds the three measurements.
 */
const core = fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: { "@msa/core": core },
  },
  test: {
    include: ["load/*.test.ts"],
    environment: "node",
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
