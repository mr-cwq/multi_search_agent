import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

/**
 * The eval run: `pnpm test:eval`.
 *
 * Kept out of the main suite on purpose. These cases replay ten recorded runs
 * against real sockets' worth of pages, and their value is the regression
 * question they answer ("does the pipeline still read the same passages?"), not
 * the seconds they add to every red-green loop. The S1 gate (#29) is where they
 * become mandatory.
 *
 * `@msa/core` is aliased to the barrel's source so the eval speaks the published
 * entry (`ADR-0003`, checkpoint 3) without needing a prior build.
 */
const core = fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: { "@msa/core": core },
  },
  test: {
    include: ["eval/**/*.test.ts"],
    // Seeding writes into the repository; it runs through `pnpm eval:seed` only.
    // The live suite is excluded because it opens sockets: `pnpm test:live` and
    // `vitest.live.config.ts` own it, and a replay gate must stay keyless.
    exclude: ["eval/seed.test.ts", "eval/live.test.ts", "**/node_modules/**"],
    environment: "node",
    // A replay is fast; a recording opens sockets and runs the real extractor.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
