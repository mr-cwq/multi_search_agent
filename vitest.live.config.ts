import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

/**
 * The live run: `pnpm test:live`.
 *
 * A separate config because it is a separate claim. The eval replays cassettes and
 * needs nothing; this suite opens sockets and spends a provider quota, so it must
 * never run inside `pnpm test:eval` — a replay that quietly reached the network
 * would stop being evidence that the pipeline can run without one.
 *
 * It is also excluded from `vitest.eval.config.ts`, and `vitest.config.ts` never
 * included `eval/` at all: one place to add a suite, three places to keep it out.
 */
const core = fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: { "@msa/core": core },
  },
  test: {
    include: ["eval/live.test.ts"],
    environment: "node",
    // Real searches, robots.txt, politeness delays and page fetches, several
    // questions deep. Minutes, not seconds — and a red here should say what it saw,
    // so the timeout is generous rather than tight.
    testTimeout: 600_000,
    hookTimeout: 120_000,
    // One question at a time: the politeness gate is per host, and parallel live
    // runs would both hammer providers and blur the run-to-run overlap.
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
