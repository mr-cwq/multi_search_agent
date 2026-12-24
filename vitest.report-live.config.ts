import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

/**
 * The live half of the report suite: `pnpm test:report:live`.
 *
 * Its own config so the keyless gate cannot pick it up: `vitest.report.config.ts`
 * names this file in `exclude`, and this one includes nothing else. The same pair
 * the eval keeps (`vitest.eval.config.ts` / `vitest.live.config.ts`), for the same
 * reason — a gate that reports green having opened no socket is worse than no gate.
 */
const core = fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: { "@msa/core": core },
  },
  test: {
    include: ["report/live.test.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 900_000,
    hookTimeout: 900_000,
  },
});
