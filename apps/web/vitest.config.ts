import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

/**
 * The web suites, in a browser-shaped document rather than in node.
 *
 * It lives in the package it configures, not at the repo root, because that is what
 * lets `@vitejs/plugin-react` resolve: pnpm puts it under `apps/web/node_modules`,
 * and a config one directory up could not see it without adding the plugin to the
 * root ledger as well.
 *
 * Separate from the root config because the two cannot share one `environment`:
 * a component test under `node` has no `document` to render into, and the reverse
 * would hand the core suites a DOM they must not need. The root config's include
 * does not reach `.tsx`, so nothing here is run twice.
 *
 * No coverage thresholds: the artifact is judged by `web:build` and, from S8, by
 * `web:perf`; a percentage over three pages would be a number that measures the
 * size of the CSS Modules more than the behaviour behind them.
 */
export default defineConfig({
  plugins: [react()],
  test: {
    // Relative to the repo root, which is where `pnpm web:unit` runs. Without it the
    // include below would be read from the root and the web run would sweep up the
    // node-side guard suites, which have no business under a DOM.
    root: "apps/web",
    include: ["test/**/*.test.{ts,tsx}"],
    environment: "happy-dom",
    testTimeout: 60_000,
  },
});
