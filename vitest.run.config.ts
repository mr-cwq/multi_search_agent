import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

/**
 * The orchestration run: `pnpm test:run`.
 *
 * A third suite, and the reason is a different question. `pnpm test` asks
 * "does this unit still behave"; the eval run asks "does the pipeline still read
 * the same passages"; this one asks **"does a run still close"** — plan, rounds,
 * report, budget, retries, cancel, resume — end to end, with a fake clock, a
 * scripted model and a world on loopback, in seconds and without a key.
 *
 * It is kept out of the main suite because the cases are whole runs: they would
 * dominate a red-green loop that should be about one module. It is kept out of
 * the eval run because those cases replay recorded pages and are allowed to be
 * slow, while these may not be — a backoff that costs two seconds of real time
 * fails the point of the suite.
 *
 * `@msa/core` is aliased to the barrel's source so the suite speaks the
 * published entry (`ADR-0003`, checkpoint 3) without needing a prior build. The
 * one case that spawns a real process is the exception: a process needs
 * `apps/cli/dist`, so that file requires `pnpm build` first and says so.
 */
const core = fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: { "@msa/core": core },
  },
  test: {
    include: ["run/**/*.test.ts"],
    environment: "node",
    // A whole run is one case, and the one that kills a process has to start two.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // One file at a time: these cases park requests and count them, and a worker
    // pool would make the counts a property of the machine rather than the code.
    fileParallelism: false,
  },
});
