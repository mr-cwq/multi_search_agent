import { defineConfig } from "vitest/config";

/**
 * The contract between `apps/web` and `packages/core` (ADR-0025).
 *
 * Separate from `vitest.config.ts` for one reason: these assertions import the
 * barrel, which loads `better-sqlite3`, and they resolve `@msa/core/browser`
 * through `exports` to `dist`. Keeping them out of `pnpm test` keeps the
 * behaviour suite buildable from a clean checkout; the gate runs `build` first.
 */
export default defineConfig({
  test: {
    include: ["test/web-contract/**/*.test.ts"],
    environment: "node",
    testTimeout: 60_000,
  },
});
