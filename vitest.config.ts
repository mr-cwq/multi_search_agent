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
     * A ceiling, not an expectation: the slowest honest test here spawns the built
     * CLI or streams 48 MB through a loopback socket, so on a machine busy with
     * something else (a full-disk antivirus scan, a parallel build) a 5 s or 20 s
     * cap fails a test that is working correctly. The assertions are unchanged;
     * only how long a slow machine may take before we call it stuck.
     */
    testTimeout: 60_000,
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
