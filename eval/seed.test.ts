import { describe, it } from "vitest";

import { loadRegression } from "./support/regression.js";
import { recordQuestion } from "./support/record.js";
import { repoRoot } from "./support/paths.js";
import { FIXED_NOW } from "./support/world.js";

/**
 * Writes the cassettes in `eval/cassettes/`: `pnpm eval:seed`.
 *
 * Skipped unless `MSA_SEED=1`, which only `vitest.seed.config.ts` sets. A test run
 * must never write into the repository — that is the difference between asking
 * "does the pipeline still agree with the recording?" and "make the recording
 * agree with the pipeline", and only one of those is a regression check.
 */

const enabled = process.env["MSA_SEED"] === "1";

describe.skipIf(!enabled)("seeding the eval cassettes", () => {
  it(
    "records every question in the regression set",
    async () => {
      const root = repoRoot();
      const set = loadRegression(root);

      for (const spec of set.questions) {
        const recorded = await recordQuestion(spec, {
          corpusDir: `${root}/eval/corpus`,
          outDir: `${root}/eval/cassettes/${spec.id}`,
          now: FIXED_NOW,
        });

        if (!recorded.ok) {
          throw new Error(`${spec.id}: ${recorded.error.code}: ${recorded.error.message}`);
        }

        const { retrieval } = recorded.value;

        process.stdout.write(
          `${spec.id}: ${String(retrieval.documents.length)} documents, ${String(retrieval.evidence.length)} passages, ${String(retrieval.fetches.succeeded)}/${String(retrieval.fetches.attempted)} fetches\n`,
        );
      }
    },
    300_000,
  );
});
