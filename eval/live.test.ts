import { describe, expect, it } from "vitest";

import { CONFIG_DEFAULTS, createLiveRetrieval, createSearchFromConfig, retrieve } from "@msa/core";
import type { Retrieval } from "@msa/core";

import { judgeFloors } from "./support/floors.js";
import { overlapOf, overlapReport, OVERLAP_FLOOR } from "./support/overlap.js";
import { repoRoot } from "./support/paths.js";
import { measuringMetrics } from "./support/replay.js";
import { loadRegression } from "./support/regression.js";
import type { QuestionSpec } from "./support/regression.js";

/**
 * The same floors, against the open web: `pnpm gate:s1:live`.
 *
 * Two things are asserted, and they are the two a replay cannot decide.
 *
 * One — every question still clears its evidence, document, fetch-rate and page
 * size floors when the pages are real. A replay proves the pipeline reads the same
 * text; only this proves the text is still out there.
 *
 * Two — two runs *now* still find mostly the same passages, at or above 70%. The
 * ratio is a property of the web, not of the fixture: search results shift between
 * calls, pages change between fetches. In replay the same ratio is 1.0 by
 * construction, which is why that gate prints `skipped (replay)` instead of a pass.
 *
 * What is deliberately *not* asserted here is drift against `expected.json`. A
 * recording is one afternoon's answer; a live page edited since then is not a
 * regression, and a suite that went red every time the web moved would be turned
 * off within a week.
 *
 * A key is mandatory. Without one this fails with what is missing rather than
 * skipping to green — a live gate that reports success when it ran nothing is
 * worse than no gate.
 */

/** Three questions by default: a free provider key has a daily ceiling. */
const DEFAULT_QUESTIONS = 3;

function apiKey(): string {
  const key = (process.env["MSA_API_KEY"] ?? "").trim();

  if (key === "") {
    throw new Error(
      "MSA_API_KEY is not set, and this suite asserts against the live web. It does not skip and report green.",
    );
  }

  return key;
}

/**
 * How many questions this run covers: three unless `MSA_LIVE_QUESTIONS=all`.
 *
 * Three because each question spends several provider calls, and a nightly that
 * trips the rate limit is a nightly that gets muted. `all` exists for the evening
 * someone wants the whole set judged against the real web, not for CI.
 */
function selectQuestions(questions: readonly QuestionSpec[]): readonly QuestionSpec[] {  const raw = (process.env["MSA_LIVE_QUESTIONS"] ?? "").trim().toLowerCase();

  if (raw === "") {
    return questions.slice(0, DEFAULT_QUESTIONS);
  }

  if (raw === "all") {
    return questions;
  }

  throw new Error(`MSA_LIVE_QUESTIONS must be empty or "all", not "${raw}"`);
}

async function liveRun(question: string, key: string): Promise<{ run: Retrieval; bytes: ReturnType<typeof measuringMetrics>["bytes"] }> {
  const measured = measuringMetrics();
  // The live gate dials the provider, so it names that source outright rather than
  // inheriting whatever the machine's `MSA_SEARCH_SOURCE` happens to be: a gate that
  // silently replayed a cassette when someone left the fixture set would report the
  // web green without touching it.
  const search = createSearchFromConfig({
    ...CONFIG_DEFAULTS,
    searchSource: "brave",
    apiKey: key,
  });

  if (!search.ok) {
    throw new Error(`${search.error.code}: ${search.error.message}`);
  }

  const deps = createLiveRetrieval({ search: search.value, metrics: measured.metrics });
  const run = await retrieve(question, undefined, deps);

  if (!run.ok) {
    throw new Error(`${run.error.code}: ${run.error.message}`);
  }

  const counted = measured.bytes();

  // Without this the page-size floor would pass on a run that measured nothing:
  // 0 bytes per page is under any ceiling. The metrics port is the only thing that
  // reports bytes, so its silence has to be a failure rather than a small number.
  if (counted.pages === 0 && run.value.fetches.succeeded > 0) {
    throw new Error("the run fetched pages but reported no bytes, so maxAvgPageBytes cannot be judged");
  }

  return { run: run.value, bytes: measured.bytes };
}

describe("the live web", () => {
  it(
    "clears every floor the replay asserts, on pages nobody recorded",
    async () => {
      const key = apiKey();
      const selected = selectQuestions(loadRegression(repoRoot()).questions);
      const failures: string[] = [];

      for (const spec of selected) {
        const { run, bytes } = await liveRun(spec.question, key);
        const floors = judgeFloors(spec, run, bytes());

        // One line per question into the gate log, pass or fail: the numbers are
        // what makes a red here diagnosable without a rerun.
        process.stdout.write(
          `${spec.id}: ${String(floors.evidence)} passages, ${String(floors.documents)} documents, fetch ${floors.fetchRate.toFixed(2)}, ${String(Math.round(floors.avgPageBytes))} B/page\n`,
        );

        failures.push(...floors.failures.map((failure) => `${spec.id} ${failure}`));
      }

      expect(failures).toEqual([]);
    },
    600_000,
  );

  it(
    "finds mostly the same passages twice in a row",
    async () => {
      const key = apiKey();
      const first = selectQuestions(loadRegression(repoRoot()).questions)[0];

      if (first === undefined) {
        throw new Error("the regression set is empty");
      }

      const before = await liveRun(first.question, key);
      const after = await liveRun(first.question, key);
      const measured = overlapOf(before.run, after.run);
      const line = overlapReport(measured, "live");

      process.stdout.write(`${line}\n`);

      expect(measured.either).toBeGreaterThan(0);
      expect(measured.ratio).toBeGreaterThanOrEqual(OVERLAP_FLOOR);
    },
    600_000,
  );
});
