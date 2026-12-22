import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "apps/*/test/**/*.test.ts",
      "packages/*/test/**/*.test.ts",
      "test/guards/**/*.test.ts",
    ],
    environment: "node",
    /**
     * Coverage is a gate, not a report: these thresholds are what makes
     * `pnpm test` fail when a behaviour stops being exercised. Deleting a test
     * in `domain` is supposed to turn the build red, so the numbers sit just
     * above what the suite earns today and are raised when it earns more.
     *
     * Only `packages/core` is instrumented. The CLI and the API are covered by
     * tests that spawn them as real processes, which no in-process provider can
     * see; counting those files would report 0% for code that is exercised.
     */
    coverage: {
      provider: "v8",
      reporter: ["text-summary"],
      include: ["packages/core/src/**/*.ts"],
      exclude: [
        "packages/core/src/index.ts",
        // Type declarations only: there is no runtime code to cover.
        "packages/core/src/domain/evidence.ts",
        "**/*.d.ts",
      ],
      thresholds: {
        lines: 89,
        functions: 94,
        statements: 89,
        branches: 79,
        // The domain is pure logic with no I/O excuse. Set where the suite
        // stands today, so any test that stops exercising a rule turns this red.
        "packages/core/src/domain/**/*.ts": {
          lines: 88,
          functions: 94,
          statements: 89,
          branches: 83,
        },
      },
    },
  },
});
