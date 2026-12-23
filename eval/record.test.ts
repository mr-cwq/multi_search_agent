import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, it } from "vitest";

import { corpusDir, repoRoot } from "./support/paths.js";
import { recordQuestion } from "./support/record.js";
import { evaluate } from "./support/replay.js";
import { loadRegression } from "./support/regression.js";
import { FIXED_NOW } from "./support/world.js";

/**
 * Recording is the other half of the cassette: a live run in, a directory of
 * four readable files out, and a replay of that directory reproduces the same
 * evidence — matched on normalised URL and quote hash, so a reflowed page or a
 * changed extractor shows up as drift instead of as a near miss.
 *
 * The recording here targets a temp directory, so this test says nothing about
 * what is committed under `eval/cassettes/`; it says the tool works. `seed.test.ts`
 * is what writes the committed set.
 */

const ROOT = repoRoot();

describe("recording a cassette", () => {
  it(
    "writes a cassette that replays to the same evidence",
    async () => {
      const set = loadRegression(ROOT);
      const spec = set.questions[0];

      if (spec === undefined) {
        throw new Error("the regression set is empty");
      }

      const scratch = mkdtempSync(join(tmpdir(), "msa-record-"));

      try {
        const recorded = await recordQuestion(spec, {
          corpusDir: corpusDir(),
          outDir: scratch,
          now: FIXED_NOW,
        });

        if (!recorded.ok) {
          throw new Error(`${recorded.error.code}: ${recorded.error.message}`);
        }

        const { cassette, retrieval } = recorded.value;

        // Four readable files, no opaque blob: a reviewer has to be able to open
        // the thing and see what was recorded.
        for (const name of ["search.json", "pages.json", "expected.json"]) {
          if (!existsSync(join(scratch, name))) {
            throw new Error(`the recording did not write ${name}`);
          }
        }

        if (cassette.pages.length !== spec.sources.length) {
          throw new Error(
            `recorded ${String(cassette.pages.length)} pages, the question names ${String(spec.sources.length)}`,
          );
        }

        if (cassette.missing.length !== 0) {
          throw new Error(`the recording is missing ${cassette.missing.join(", ")}`);
        }

        if (cassette.exchanges.length === 0) {
          throw new Error("the recording kept no search exchange");
        }

        // The raw HTML, not the extracted text: a replay runs the real extractor.
        const html = cassette.pages[0]?.html ?? "";

        if (!html.includes("<article")) {
          throw new Error("the cassette did not keep the page's raw HTML");
        }

        const onDisk = JSON.parse(readFileSync(join(scratch, "expected.json"), "utf8")) as {
          documents: string[];
          evidence: { url: string; offset: number; quoteHash: string }[];
        };

        if (onDisk.evidence.length !== retrieval.evidence.length) {
          throw new Error("expected.json disagrees with the run it was taken from");
        }

        if (onDisk.documents.length !== retrieval.documents.length) {
          throw new Error("expected.json names a different set of documents than the run");
        }

        if (!onDisk.evidence.every((evidence) => /^[0-9a-f]{64}$/u.test(evidence.quoteHash))) {
          throw new Error("expected.json carries something other than quote digests");
        }

        // AC3, mechanically: replay the thing that was just written and compare.
        const replayed = await evaluate(spec, scratch);

        if (!replayed.ok) {
          throw new Error(`the recording does not replay: ${replayed.failures.join("; ")}`);
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it(
    "refuses a question whose corpus page does not exist",
    async () => {
      const set = loadRegression(ROOT);
      const spec = set.questions[0];

      if (spec === undefined) {
        throw new Error("the regression set is empty");
      }

      const scratch = mkdtempSync(join(tmpdir(), "msa-record-"));

      try {
        const recorded = await recordQuestion(
          { ...spec, sources: [...spec.sources, "no-such-page"] },
          { corpusDir: corpusDir(), outDir: scratch, now: FIXED_NOW },
        );

        if (recorded.ok) {
          throw new Error("a question naming a page that does not exist was recorded");
        }

        if (recorded.error.code !== "E_STORE_NOT_FOUND") {
          throw new Error(`expected E_STORE_NOT_FOUND, got ${recorded.error.code}`);
        }

        if (!recorded.error.message.includes("no-such-page")) {
          throw new Error(`the refusal does not name the page: ${recorded.error.message}`);
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
