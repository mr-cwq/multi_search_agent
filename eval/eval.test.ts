import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, it } from "vitest";

import { openCassetteStore, retrieve } from "@msa/core";

import { corpusDir, repoRoot } from "./support/paths.js";
import { cassetteDirOf, evaluate, replayRig } from "./support/replay.js";
import { loadRegression, parseRegression } from "./support/regression.js";
import { listCorpusSlugs, readCorpus, startCorpusSite } from "./support/world.js";

/**
 * The regression set, replayed.
 *
 * Four things are asserted here, and they are four different questions:
 *
 * 1. every question still produces evidence inside its budget — the set's point,
 *    with the drift check inside `evaluate` so the budget cannot be met by
 *    different text;
 * 2. a replay needs no key and opens no socket — the property that makes the set
 *    runnable on a machine with no credentials and no network;
 * 3. deleting one page from one cassette turns that question red on the fetch
 *    rate — the proof that the rate is load-bearing rather than decorative;
 * 4. the set's own rule about a lowered floor is enforced, not just documented.
 */

const ROOT = repoRoot();

describe("the regression set", () => {
  it(
    "replays every question inside its budget",
    async () => {
      const set = loadRegression(ROOT);
      const failures: string[] = [];

      for (const spec of set.questions) {
        const dir = cassetteDirOf(ROOT, spec.id);

        if (!existsSync(join(dir, "search.json"))) {
          throw new Error(`${spec.id} has no cassette under eval/cassettes; run pnpm eval:seed`);
        }

        const verdict = await evaluate(spec, dir);

        for (const failure of verdict.failures) {
          failures.push(`${spec.id}: ${failure}`);
        }

        // Per question, not on average: a set where nine questions carry a tenth
        // is a set that reports nothing.
        if (verdict.evidence < spec.minEvidence) {
          failures.push(
            `${spec.id}: ${String(verdict.evidence)} passages, floor is ${String(spec.minEvidence)}`,
          );
        }

        if (verdict.documents < 3) {
          failures.push(`${spec.id}: ${String(verdict.documents)} documents, needs 3`);
        }
      }

      if (failures.length > 0) {
        throw new Error(`the regression set has ${String(failures.length)} failure(s):\n${failures.join("\n")}`);
      }
    },
    120_000,
  );

  it(
    "replays with no key and without opening a socket",
    async () => {
      const set = loadRegression(ROOT);
      const spec = set.questions[0];

      if (spec === undefined) {
        throw new Error("the regression set is empty");
      }

      const saved = new Map<string, string | undefined>();

      for (const name of Object.keys(process.env)) {
        if (name.startsWith("MSA_")) {
          saved.set(name, process.env[name]);
          delete process.env[name];
        }
      }

      const pages = readCorpus(corpusDir(), listCorpusSlugs(corpusDir()));
      const site = await startCorpusSite(pages);
      const realFetch = globalThis.fetch;
      globalThis.fetch = () => {
        throw new Error("a replay opened a network connection");
      };

      try {
        const loaded = openCassetteStore(cassetteDirOf(ROOT, spec.id)).load();

        if (!loaded.ok) {
          throw new Error(loaded.error.message);
        }

        const run = await retrieve(spec.question, replayRig(loaded.value).deps);

        if (!run.ok) {
          throw new Error(`${run.error.code}: ${run.error.message}`);
        }

        // The corpus is up and heard nothing: no page was re-fetched, and
        // `robots.txt` was never asked for either.
        if (site.requests().length !== 0) {
          throw new Error(`a replay asked the corpus for ${site.requests().join(", ")}`);
        }

        if (run.value.evidence.length < spec.minEvidence) {
          throw new Error(
            `a keyless replay produced ${String(run.value.evidence.length)} passages, floor is ${String(spec.minEvidence)}`,
          );
        }
      } finally {
        globalThis.fetch = realFetch;
        await site.close();

        for (const [name, value] of saved) {
          if (value !== undefined) {
            process.env[name] = value;
          }
        }
      }
    },
    120_000,
  );

  it(
    "turns a question red on the fetch rate when one cassette page is deleted",
    async () => {
      const set = loadRegression(ROOT);
      const spec = set.questions[0];

      if (spec === undefined) {
        throw new Error("the regression set is empty");
      }

      const before = await evaluate(spec, cassetteDirOf(ROOT, spec.id));

      if (!before.ok) {
        throw new Error(`${spec.id} does not pass before a page is deleted: ${before.failures.join("; ")}`);
      }

      const scratch = mkdtempSync(join(tmpdir(), "msa-eval-"));
      const doctored = join(scratch, spec.id);

      try {
        cpSync(cassetteDirOf(ROOT, spec.id), doctored, { recursive: true });

        const victim = readdirSync(join(doctored, "pages"))[0];

        if (victim === undefined) {
          throw new Error("the cassette has no page files to delete");
        }

        rmSync(join(doctored, "pages", victim));

        const after = await evaluate(spec, doctored);

        if (after.ok) {
          throw new Error("deleting a page left the question green");
        }

        const rate = after.failures.find((failure) => failure.startsWith("minFetchSuccessRate"));

        if (rate === undefined) {
          throw new Error(`the question went red for another reason: ${after.failures.join("; ")}`);
        }

        // Four pages, one gone: 3/4 is the number the floor was set against.
        if (!rate.includes("3/4")) {
          throw new Error(`the rate is not the one a deleted page implies: ${rate}`);
        }

        if (!rate.includes("missing pages: http://corpus.eval/p/")) {
          throw new Error(`the failure does not name the missing page: ${rate}`);
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it("refuses a lowered evidence floor that does not say why", () => {
    const raw = JSON.parse(readFileSync(join(ROOT, "eval", "regression.json"), "utf8")) as {
      questions: Record<string, unknown>[];
    };

    const question = raw.questions[0];

    if (question === undefined) {
      throw new Error("the regression set is empty");
    }

    const refused = parseRegression({ ...raw, questions: [{ ...question, minEvidence: 5 }] });

    if (refused.ok) {
      throw new Error("a floor of 5 without a why was accepted");
    }

    if (!refused.error.message.includes("needs a why")) {
      throw new Error(`the refusal does not explain itself: ${refused.error.message}`);
    }

    const explained = parseRegression({
      ...raw,
      questions: [{ ...question, minEvidence: 5, why: "this topic only ever has two pages" }],
    });

    if (!explained.ok) {
      throw new Error(`a floor of 5 with a why was refused: ${explained.error.message}`);
    }
  });
});
