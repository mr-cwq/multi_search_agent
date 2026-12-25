import { describe, expect, it } from "vitest";

import {
  CONFIG_DEFAULTS,
  createLiveRetrieval,
  createLlmFromConfig,
  createMemoryEvidenceStore,
  createMemoryRunStore,
  createMemoryStepOutputStore,
  createPipelineSteps,
  createRun,
  createSearchFromConfig,
  createSemaphore,
  createSystemClock,
  latestPublishedReport,
  runPipeline,
  usageOf,
} from "@msa/core";

import { loadRegression } from "../eval/support/regression.js";
import { repoRoot } from "../eval/support/paths.js";

import { RUN_BUDGET_USD, schemaFailuresOf } from "./support/one.js";

/**
 * The same loop, against the real web and the real model: `pnpm gate:s2:live`.
 *
 * What it asserts is deliberately small, and it is exactly what a replay cannot
 * answer: two questions of the set still come back as *draft reports*, written by
 * a model that had to follow the citation rule, and the bill is not zero.
 *
 * What it does **not** assert is time. A p95 against the open web measures the
 * weather (ADR-0014), and a nightly that goes red because a provider had a slow
 * afternoon is a nightly that gets muted. Nor does it compare the report's claims
 * against a recording: a page edited since the recording is not a regression.
 *
 * A key is mandatory, the same way the eval's live suite treats it: a live gate
 * that skips to green has asserted nothing and said everything was fine.
 *
 * **Two keys, because this is the first suite that needs both** (contracts/config:
 * `API_KEY_ENV` and `LLM_API_KEY_ENV`). The search key goes to `createLiveRetrieval`,
 * the model key to the LLM adapter; handing one to both would only be caught by
 * whichever provider rejected it, and would read as "the model works" on any day
 * the two happen to share a value.
 */

/** Two questions, not ten: every one spends several provider calls and several dollars of cheap tokens. */
const QUESTIONS = 2;

function required(name: "MSA_API_KEY" | "MSA_LLM_API_KEY", why: string): string {
  const key = (process.env[name] ?? "").trim();

  if (key === "") {
    throw new Error(`${name} is not set, and ${why}. It does not skip and report green.`);
  }

  return key;
}

/** The search provider's key: the pages have to come from somewhere real. */
function searchKey(): string {
  return required("MSA_API_KEY", "this suite retrieves from the live web");
}

/** The model's key: a separate secret, never the search key standing in for it. */
function llmKey(): string {
  return required("MSA_LLM_API_KEY", "this suite drives a real model");
}

describe("the report suite, live", () => {
  it(
    "writes a draft report for two questions, and spends money doing it",
    async () => {
      const key = searchKey();
      const model = llmKey();
      const selected = loadRegression(repoRoot()).questions.slice(0, QUESTIONS);

      if (selected.length < QUESTIONS) {
        throw new Error(`the regression set has ${String(selected.length)} questions, the live suite asks for ${String(QUESTIONS)}`);
      }

      const failures: string[] = [];

      for (const spec of selected) {
        const clock = createSystemClock();
        const runs = createMemoryRunStore();
        const outputs = createMemoryStepOutputStore();
        const evidence = createMemoryEvidenceStore();

        const created = createRun(
          { store: runs, now: () => clock.now(), newRunId: () => `live_${spec.id}` },
          { question: spec.question, budgetUsd: RUN_BUDGET_USD, maxRounds: 2 },
        );
        if (!created.ok) {
          failures.push(`${spec.id}: createRun: ${created.error.code}: ${created.error.message}`);
          continue;
        }

        const llm = createLlmFromConfig({ ...CONFIG_DEFAULTS, llm: "openai", llmApiKey: model, model: "gpt-4o-mini" });
        if (!llm.ok) {
          throw new Error(`${spec.id}: createLlmFromConfig: ${llm.error.code}: ${llm.error.message}`);
        }

        // The provider, named outright: this suite asserts against the open web, so
        // it must not inherit a `MSA_SEARCH_SOURCE` that would replay a cassette and
        // pass while touching nothing.
        const liveSearch = createSearchFromConfig({
          ...CONFIG_DEFAULTS,
          searchSource: "brave",
          apiKey: key,
        });
        if (!liveSearch.ok) {
          throw new Error(`${spec.id}: createSearchFromConfig: ${liveSearch.error.code}: ${liveSearch.error.message}`);
        }

        const steps = createPipelineSteps({
          runs,
          outputs,
          retrieval: createLiveRetrieval({ search: liveSearch.value, store: evidence, clock }),
          llm: llm.value,
          clock,
          config: { ...CONFIG_DEFAULTS, model: "gpt-4o-mini", llm: "openai", llmApiKey: model },
        });
        if (!steps.ok) {
          throw new Error(`${spec.id}: createPipelineSteps: ${steps.error.code}: ${steps.error.message}`);
        }

        const slots = createSemaphore(1);
        if (!slots.ok) {
          throw new Error(`${spec.id}: createSemaphore: ${slots.error.code}: ${slots.error.message}`);
        }

        const ran = await runPipeline(`live_${spec.id}`, { runs, clock, steps: steps.value, llmSlots: slots.value });
        if (!ran.ok) {
          failures.push(`${spec.id}: runPipeline: ${ran.error.code}: ${ran.error.message}`);
          continue;
        }

        const listed = runs.listEvents(`live_${spec.id}`);
        const events = listed.ok ? listed.value : [];
        // The newest judgement, because a run that recovered publishes twice.
        const read = latestPublishedReport(runs, outputs, `live_${spec.id}`);
        const published = read.ok ? read.value : null;
        const report =
          published === null
            ? null
            : {
                title: published.title,
                sections: published.sections,
                metadata: { pricingVersion: published.metadata.pricingVersion },
              };
        const spent = usageOf(events);

        process.stdout.write(
          `${spec.id}: ${ran.value.status}, ${String(ran.value.rounds)} round(s), report ${String(ran.value.hasReport)}, ${String(spent.microUsd)}µ$, degraded [${ran.value.degraded.join(", ")}]\n`,
        );

        if (ran.value.status !== "succeeded" || !ran.value.hasReport || report === null) {
          failures.push(`${spec.id}: ${ran.value.status}, hasReport ${String(ran.value.hasReport)}`);
        } else {
          if (typeof report.title !== "string" || !Array.isArray(report.sections) || report.sections.length === 0) {
            failures.push(`${spec.id}: the report is empty`);
          }
          if (typeof report.metadata?.pricingVersion !== "string" || report.metadata.pricingVersion === "") {
            failures.push(`${spec.id}: the report does not say which price list it was billed at`);
          }
        }

        // The bill is not zero: a run that reports a report and no spend has lost
        // its usage somewhere, and a later overrun would be invisible.
        if (spent.microUsd <= 0) {
          failures.push(`${spec.id}: the run spent ${String(spent.microUsd)}µ$, so nothing was charged`);
        }

        // A repair that succeeded is fine; a repair that *failed* is the run giving
        // up on the shape, which is what this assertion is about.
        failures.push(...schemaFailuresOf(events).map((detail) => `${spec.id}: ${detail}`));
      }

      expect(failures).toEqual([]);
    },
    900_000,
  );
});
