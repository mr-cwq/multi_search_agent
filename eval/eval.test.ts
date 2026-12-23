import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { describe, it } from "vitest";

import { openCassetteStore, pageFileName, retrieve } from "@msa/core";

import { corpusDir, repoRoot } from "./support/paths.js";
import { overlapOf, overlapReport } from "./support/overlap.js";
import { cassetteDirOf, evaluate, replayRig } from "./support/replay.js";
import { loadRegression, parseRegression } from "./support/regression.js";
import { listCorpusSlugs, readCorpus, startCorpusSite } from "./support/world.js";

/**
 * The regression set, replayed.
 *
 * Five things are asserted here, and they are five different questions:
 *
 * 1. every question still produces evidence inside its budget — the set's point,
 *    with the drift check inside `evaluate` so the budget cannot be met by
 *    different text;
 * 2. a replay needs no key and opens no socket — the property that makes the set
 *    runnable on a machine with no credentials and no network;
 * 3. deleting one page from one cassette turns that question red on the fetch
 *    rate — the proof that the rate is load-bearing rather than decorative;
 * 4. deleting one sentence a recording quoted turns that question red on drift —
 *    the same proof for the evidence identity, which the floors cannot see;
 * 5. the set's own rule about a lowered floor is enforced, not just documented.
 *
 * The run-to-run overlap is *not* one of them: two replays agree by construction,
 * so the ratio would measure the cassette. That case asserts the determinism and
 * then says so out loud.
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

        const run = await retrieve(spec.question, spec.queries, replayRig(loaded.value).deps);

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

  it(
    "turns a question red when a sentence its recording quoted is deleted",
    async () => {
      const set = loadRegression(ROOT);
      const spec = set.questions[0];

      if (spec === undefined) {
        throw new Error("the regression set is empty");
      }

      const loaded = openCassetteStore(cassetteDirOf(ROOT, spec.id)).load();

      if (!loaded.ok) {
        throw new Error(loaded.error.message);
      }

      // Replay once to learn what this recording actually quoted, then delete one
      // of those sentences from the page it came from. Deriving the deletion from
      // the replay keeps the case true when the corpus text changes; hard-coding a
      // sentence would make it a test of the corpus.
      const run = await retrieve(spec.question, spec.queries, replayRig(loaded.value).deps);

      if (!run.ok) {
        throw new Error(`${run.error.code}: ${run.error.message}`);
      }

      const quoted = run.value.evidence.find((evidence) => evidence.quote.length >= 60);

      if (quoted === undefined) {
        throw new Error("no passage long enough to cut a sentence out of");
      }

      const page = loaded.value.pages.find((candidate) => candidate.url === quoted.url);

      if (page === undefined) {
        throw new Error(`the quoted page is not in the cassette: ${quoted.url}`);
      }

      // A window that survives extraction verbatim, so the deletion really removes
      // words rather than markup the extractor had already dropped.
      let sentence = "";

      for (let at = 0; at + 40 <= quoted.quote.length; at += 1) {
        const window = quoted.quote.slice(at, at + 40);

        if (page.html.includes(window)) {
          sentence = window;
          break;
        }
      }

      if (sentence === "") {
        throw new Error("no 40-character window of the quote appears verbatim in the page");
      }

      const scratch = mkdtempSync(join(tmpdir(), "msa-eval-"));
      const doctored = join(scratch, spec.id);

      try {
        cpSync(cassetteDirOf(ROOT, spec.id), doctored, { recursive: true });
        writeFileSync(
          join(doctored, "pages", pageFileName(page.url)),
          gzipSync(Buffer.from(page.html.replace(sentence, ""), "utf8")),
        );

        const after = await evaluate(spec, doctored);

        if (after.ok) {
          throw new Error(`deleting "${sentence}" left the question green`);
        }

        const drift = after.failures.find((failure) => failure.startsWith("drift:"));

        if (drift === undefined) {
          throw new Error(`the question went red for another reason: ${after.failures.join("; ")}`);
        }

        // The recording lost at least the passage that quoted this sentence.
        if (!/recorded passages gone/u.test(drift)) {
          throw new Error(`the drift does not report a lost passage: ${drift}`);
        }

        process.stdout.write(`deleting a quoted sentence turned ${spec.id} red: ${drift}\n`);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it(
    "says the run-to-run overlap is undecidable in replay instead of passing it silently",
    async () => {
      const set = loadRegression(ROOT);
      const spec = set.questions[0];

      if (spec === undefined) {
        throw new Error("the regression set is empty");
      }

      const loaded = openCassetteStore(cassetteDirOf(ROOT, spec.id)).load();

      if (!loaded.ok) {
        throw new Error(loaded.error.message);
      }

      const first = await retrieve(spec.question, spec.queries, replayRig(loaded.value).deps);
      const second = await retrieve(spec.question, spec.queries, replayRig(loaded.value).deps);

      if (!first.ok || !second.ok) {
        throw new Error("a replay of a committed cassette failed");
      }

      // The number a replay does produce has to be 1.0: that is the frozen clock
      // and the stored bytes doing their job. It is also why the floor below is
      // not decidable here — 1.0 is a property of the fixture.
      const measured = overlapOf(first.value, second.value);

      if (measured.ratio !== 1) {
        throw new Error(
          `two replays of one cassette disagreed: ${String(measured.shared)} of ${String(measured.either)}`,
        );
      }

      const line = overlapReport(measured, "replay");

      if (!line.includes("skipped (replay)")) {
        throw new Error(`the report does not say it skipped: ${line}`);
      }

      process.stdout.write(`${line}\n`);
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

  it("refuses a question with no queries to follow", () => {
    // `queries` is the set's stand-in for a plan. A question without one would
    // still replay — through the rewriter — so nothing downstream would fail; the
    // set would simply stop measuring the plan path while claiming to.
    const raw = JSON.parse(readFileSync(join(ROOT, "eval", "regression.json"), "utf8")) as {
      questions: Record<string, unknown>[];
    };

    const question = raw.questions[0];

    if (question === undefined) {
      throw new Error("the regression set is empty");
    }

    const withoutQueries: Record<string, unknown> = Object.fromEntries(
      Object.entries(question).filter(([key]) => key !== "queries"),
    );

    for (const doctored of [withoutQueries, { ...question, queries: [] }, { ...question, queries: ["  "] }]) {
      const refused = parseRegression({ ...raw, questions: [doctored] });

      if (refused.ok) {
        throw new Error(`accepted a question whose queries are ${JSON.stringify(doctored["queries"])}`);
      }

      if (!refused.error.message.includes("queries")) {
        throw new Error(`the refusal does not name the field: ${refused.error.message}`);
      }
    }
  });
});
