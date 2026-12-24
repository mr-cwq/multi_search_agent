import { beforeAll, describe, expect, it } from "vitest";

import { PRICING_VERSION, formatUsd } from "@msa/core";

import { loadRegression } from "../eval/support/regression.js";
import { repoRoot } from "../eval/support/paths.js";

import { MODEL_CALL_MS, PAGE_FETCH_MS, runOne } from "./support/one.js";
import type { RunOutcome } from "./support/one.js";
import {
  CEILINGS,
  p95Of,
  percentOf,
  pooledRatioOf,
  refusalLinesOf,
  sampleLine,
  setLine,
  verdictOf,
} from "./support/samples.js";

/**
 * The report suite: ten questions of the regression set, run as whole Runs.
 *
 * It asks one question the other two suites do not — *does a run still close?*
 * Eval asks whether retrieval still reads the same passages; `run/` asks whether
 * the loop behaves under faults, cancels and kills. This one takes the ten
 * questions nobody recorded a *model* for and drives plan → round → report with a
 * scripted model (ADR-0015), then judges the product and the two clocks ADR-0014
 * promised: virtual seconds for how much external interaction a run is allowed,
 * wall milliseconds for whether anything inside really blocks.
 *
 * Everything is offline. The pages are the committed cassettes, the model is a
 * file, the clock is a fake; nothing here opens a socket or reads a key, which is
 * why it can be a step of `gate:s2` next to `run/` and under `gate:s1`'s `eval`.
 */

const set = loadRegression(repoRoot());
const ran: RunOutcome[] = [];

/**
 * The share of offered citations that has to resolve, per question and for the set.
 *
 * The ticket's number, not the gate's: a recorded page is a page the run fetched, so
 * these ten measure exactly `1`, and the floor is what a *live* page may cost a run
 * before the report has stopped being checkable.
 */
const RESOLVE_FLOOR = 0.98;

function samples() {
  return ran.map((entry) => entry.sample);
}

beforeAll(async () => {
  for (const spec of set.questions) {
    ran.push(await runOne(spec));
  }
}, 300_000);

describe("the report suite", () => {
  it("turns every question of the set into a draft report", () => {
    expect(ran).toHaveLength(set.questions.length);

    const failures: string[] = [];
    let succeeded = 0;

    for (const { sample } of ran) {
      if (sample.status !== "succeeded" || !sample.hasReport || sample.report === null) {
        failures.push(
          `${sample.id}: ${sample.status}, hasReport ${String(sample.hasReport)}, degraded [${sample.degraded.join(", ")}]`,
        );
        continue;
      }

      succeeded += 1;

      const { report } = sample;

      if (report.title.trim() === "" || report.sections.length === 0) {
        failures.push(`${sample.id}: the report is empty`);
      }
      if (sample.citations === 0) {
        failures.push(`${sample.id}: the report cites none of the ${String(sample.recordable)} recorded passages`);
      }
      // Every claim the gate published rests on a number its own reference list
      // carries: the gate guarantees this, and the suite checks the guarantee
      // rather than trusting it.
      const listed = new Set(report.citations.map((citation) => citation.n));

      for (const section of report.sections) {
        if (section.claims.length === 0) {
          failures.push(`${sample.id}: "${section.title}" carries no claim`);
        }
        for (const claim of section.claims) {
          if (claim.text.trim() === "") {
            failures.push(`${sample.id}: "${section.title}" has a claim that says nothing`);
          }
          if (claim.citations.length === 0) {
            failures.push(`${sample.id}: "${section.title}" · "${claim.text}" cites nothing`);
          }
          for (const n of claim.citations) {
            if (!listed.has(n)) {
              failures.push(
                `${sample.id}: "${section.title}" · "${claim.text}" cites [${String(n)}], which the reference list does not carry`,
              );
            }
          }
        }
      }
      if (sample.degraded.length > 0) {
        failures.push(`${sample.id}: a recorded run degraded — [${sample.degraded.join(", ")}]`);
      }
    }

    // The floor is 95%, and ten questions are what the set has: one failing
    // question is 90%, so the rate is a restatement of "every question", said the
    // way the ticket says it instead of rounding it up to "all".
    expect(succeeded / set.questions.length).toBeGreaterThanOrEqual(0.95);
    expect(failures).toEqual([]);
  });

  it("publishes no claim the evidence did not hold, on any of the ten", () => {
    const failures: string[] = [];

    for (const { sample } of ran) {
      const verdict = verdictOf(sample);

      if (sample.report === null) {
        failures.push(`${sample.id}: no report was published, so nothing was held`);
        continue;
      }

      // A refusal is a claim the gate wrote down and then took back; the report's own
      // count and the list it carries have to agree, or one of the two is lying about
      // the other and the ratio below is a number nobody can check.
      if (sample.report.unsupported.length !== verdict.refused) {
        failures.push(
          `${sample.id}: ${String(sample.report.unsupported.length)} refusal(s) on the list, ${String(verdict.refused)} in its stats`,
        );
      }

      // AC ③, the red side: a line per refused claim, naming the question, the
      // sentence, the heading and the reason code, so a log alone finds the claim.
      for (const line of refusalLinesOf(sample)) {
        process.stdout.write(`${line}\n`);
        failures.push(line);
      }

      if (verdict.ratio < RESOLVE_FLOOR) {
        failures.push(
          `${sample.id}: ${percentOf(verdict.ratio)} of its citations resolved, under the ${percentOf(RESOLVE_FLOOR)} floor`,
        );
      }
    }

    // One line for the ten, printed pass or fail: the product indicator the ticket
    // names, so a green run still says what the set measured.
    process.stdout.write(`${setLine(samples())}\n`);

    expect(failures).toEqual([]);
    expect(pooledRatioOf(samples())).toBeGreaterThanOrEqual(RESOLVE_FLOOR);
  });

  it("charges each run from the repository's price list, inside the ceiling", () => {
    const failures: string[] = [];

    for (const { sample } of ran) {
      const { report } = sample;

      if (report === null) {
        failures.push(`${sample.id}: no report, so nothing to price`);
        continue;
      }

      const { metadata } = report;

      // Money is segmented: the plan's call and the report's, and a round spends
      // nothing on the model. The total is what the log folds to (ADR-0007), so a
      // segment that disagrees with the log is the run double-counting itself.
      if (metadata.pricingVersion !== PRICING_VERSION) {
        failures.push(`${sample.id}: report priced at ${metadata.pricingVersion}, table says ${PRICING_VERSION}`);
      }
      if (metadata.usage.inputTokens <= 0 || metadata.usage.outputTokens <= 0 || metadata.usage.microUsd <= 0) {
        failures.push(`${sample.id}: report usage is not a priced call: ${JSON.stringify(metadata.usage)}`);
      }
      if (metadata.costUsd !== formatUsd(metadata.usage.microUsd)) {
        failures.push(`${sample.id}: costUsd ${metadata.costUsd} is not ${formatUsd(metadata.usage.microUsd)}`);
      }
      if (sample.spentBy.plan <= 0) {
        failures.push(`${sample.id}: the plan's call spent nothing, so it was never charged`);
      }
      if (sample.spentBy.retrieve !== 0) {
        failures.push(`${sample.id}: a retrieval round reported model spend (${String(sample.spentBy.retrieve)}µ$)`);
      }
      if (sample.spentBy.synthesize !== metadata.usage.microUsd) {
        failures.push(
          `${sample.id}: the log says the report spent ${String(sample.spentBy.synthesize)}µ$, the report says ${String(metadata.usage.microUsd)}µ$`,
        );
      }
      if (sample.microUsd !== sample.spentBy.plan + sample.spentBy.synthesize) {
        failures.push(`${sample.id}: ${String(sample.microUsd)}µ$ is not the sum of its segments`);
      }
      if (sample.microUsd > CEILINGS.microUsd) {
        failures.push(`${sample.id}: ${String(sample.microUsd)}µ$ over the ${String(CEILINGS.microUsd)}µ$ ceiling`);
      }
    }

    expect(failures).toEqual([]);
  });

  it("bounds the virtual duration, and only models interactions into it", () => {
    // The clock is a monotonic pusher, not a mocked `now`: everything it counts is
    // a modelled interaction. That is the property ADR-0014 asks for, and the
    // equality below is how it is checked rather than trusted — a wait that slept a
    // real second would leave the total where it was.
    for (const { sample } of ran) {
      expect(sample.virtualMs, sample.id).toBe(sample.modelCalls * MODEL_CALL_MS + sample.pages * PAGE_FETCH_MS);
    }

    const measured = p95Of(samples().map((sample) => sample.virtualMs));

    expect(measured).toBeGreaterThan(0);
    expect(measured).toBeLessThanOrEqual(CEILINGS.virtualMs);
  });

  it("bounds the wall clock, and prints every sample", () => {
    for (const { sample } of ran) {
      // Every sample, pass or fail: a red that does not print its numbers cannot be
      // diagnosed from the log alone, which is the one thing a gate must allow.
      process.stdout.write(`${sampleLine(sample)}\n`);
    }

    const measured = p95Of(samples().map((sample) => sample.wallMs));

    expect(measured).toBeGreaterThan(0);
    expect(measured).toBeLessThanOrEqual(CEILINGS.wallMs);
  });

  it("retries nothing, and repairs no model answer, on a recorded run", () => {
    const failures: string[] = [];

    for (const { sample, events } of ran) {
      if (sample.schemaFailures > 0) {
        failures.push(`${sample.id}: ${String(sample.schemaFailures)} answer(s) refused for their shape`);
      }

      const retried = events.filter((event) => event.payload.type === "step.retried");
      if (retried.length > 0) {
        failures.push(`${sample.id}: ${String(retried.length)} retry(ies) on a run with no faults in it`);
      }
    }

    // A clean run retries nothing. If this ever goes red the fixture has a fault in
    // it, and the retry suite is where that belongs.
    expect(failures).toEqual([]);
  });
});
