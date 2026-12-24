import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import {
  CONFIG_DEFAULTS,
  citationOf,
  createMemoryRunStore,
  createMemoryStepOutputStore,
  createPipelineSteps,
  createRun,
  createScriptedLlmPort,
  createSemaphore,
  openCassetteStore,
  publishedReportFrom,
  runPipeline,
  usageOf,
} from "@msa/core";
import type {
  Citation,
  LlmPort,
  PipelineOutcome,
  Report,
  RetrieveDeps,
  RunEvent,
  Usage,
} from "@msa/core";

import { createFakeClock } from "../../packages/core/test/support/fake-clock.js";
import type { QuestionSpec } from "../../eval/support/regression.js";
import { cassetteDirOf, replayRig } from "../../eval/support/replay.js";
import { repoRoot } from "../../eval/support/paths.js";

import { planAnswerFor, reportAnswerFor, recordedIdentities } from "./plan.js";

/**
 * One question of the regression set, run as a whole: plan, one round, report.
 *
 * The retrieval is the *recorded* one — `replayRig`, the same rig the eval uses,
 * so the pages are the corpus, read by the real extractor and chunker. What this
 * module adds is the two ends a replay never has: a model (scripted, ADR-0015)
 * and a scheduler.
 *
 * **Two clocks, on purpose, and each answers a different question (ADR-0014).**
 * The virtual one is a fake: every model call is charged two seconds, every page
 * fetch eight hundred milliseconds, and a backoff costs its own delay. Its total
 * is the run's *external interaction count* in seconds — the number a 180-second
 * SLA is actually about, and a number no real machine can reproduce. The wall one
 * is a stopwatch around the same code, and it answers a question the fake clock
 * cannot: whether anything real is blocking inside the pipeline. Ten questions of
 * a fake clock would still finish in milliseconds if a fetch slept a real second.
 */

/** What a model call is charged in virtual time. One provider round trip, generously. */
export const MODEL_CALL_MS = 2_000;

/** What one page fetch is charged in virtual time. */
export const PAGE_FETCH_MS = 800;

/**
 * The budget a recorded run is given, in dollars: a third of the ticket's ceiling
 * (30 ¢), so a run that starts overspending hits the budget guard rather than the
 * assertion — the guard says *why*, the ceiling only says it was too much.
 */
export const RUN_BUDGET_USD = 0.3;

export interface Sample {
  readonly id: string;
  readonly question: string;
  readonly status: PipelineOutcome["status"];
  readonly hasReport: boolean;
  readonly rounds: number;
  readonly degraded: readonly string[];
  /** What the whole run cost, folded from `step.ended` (ADR-0007). */
  readonly microUsd: number;
  /** The same money, split by which step spent it: the plan's call and the report's. */
  readonly spentBy: { readonly plan: number; readonly retrieve: number; readonly synthesize: number };
  /** Recorded passages the report could cite, and how many it actually cites. */
  readonly recordable: number;
  readonly citations: number;
  /** What the gate published — not the draft the model wrote. */
  readonly report: Report | null;
  readonly modelCalls: number;
  readonly pages: number;
  /** Model answers the run refused for their shape: must stay zero (ADR-0007). */
  readonly schemaFailures: number;
  readonly virtualMs: number;
  readonly wallMs: number;
}

/**
 * How many distinct recorded passages the published report actually cites.
 *
 * The gate already resolved every citation to a `url#offset`, so the comparison is
 * one step: the reference list entry the claim's number names, turned back into the
 * identity the cassette recorded. The recording stays the source of truth, so a
 * report that cites a page the run never read still fails instead of agreeing with
 * itself.
 */
function citationsIn(report: Report, recorded: ReadonlySet<string>): number {
  const cited = new Set<string>();

  for (const section of report.sections) {
    for (const claim of section.claims) {
      for (const n of claim.citations) {
        const identity = identityOf(report, n);

        if (identity !== null && recorded.has(identity)) {
          cited.add(identity);
        }
      }
    }
  }

  return cited.size;
}

/** The `url#offset` a reference-list entry names — the identity the cassette recorded. */
function identityOfCitation(entry: Citation): string {
  return citationOf({ url: entry.url, offset: entry.offset });
}

/** The identity a report's reference number names, or `null` for a number nobody listed. */
function identityOf(report: Report, n: number): string | null {
  const entry = report.citations.find((citation) => citation.n === n);

  return entry === undefined ? null : identityOfCitation(entry);
}

/**
 * How many recorded passages this run could have cited: those the recording names
 * that the report's reference list also names.
 *
 * Not the whole recording — a run that reads eight passages out of forty could not
 * cite the other thirty-two, and a ratio against them would read as a report
 * failing at something it was never given.
 */
function recordableIn(report: Report, recorded: ReadonlySet<string>): number {
  const available = new Set<string>();

  for (const entry of report.citations) {
    const identity = identityOfCitation(entry);

    if (recorded.has(identity)) {
      available.add(identity);
    }
  }

  return available.size;
}

/**
 * Model answers the run refused for their shape, by the detail the error carried.
 *
 * Exported because the live suite makes the same check: a repair that succeeded is
 * fine, a repair that failed is the run giving up, and both suites have to read the
 * same event the same way.
 */
export function schemaFailuresOf(events: readonly RunEvent[]): readonly string[] {
  return events
    .filter((event) => (event.payload as { code?: unknown }).code === "E_LLM_SCHEMA")
    .map((event) => {
      const payload = event.payload as { detail?: unknown };

      return typeof payload.detail === "string" ? payload.detail : "a model answer was refused for its shape";
    });
}

function spentByOf(events: readonly RunEvent[]): { plan: number; retrieve: number; synthesize: number } {
  const spent = { plan: 0, retrieve: 0, synthesize: 0 };

  for (const event of events) {
    if (event.payload.type !== "step.ended" || event.payload.usage === undefined) {
      continue;
    }

    const microUsd = event.payload.usage.microUsd;

    if (event.payload.stepId.startsWith("synthesize")) {
      spent.synthesize += microUsd;
    } else if (event.payload.stepId.startsWith("plan")) {
      spent.plan += microUsd;
    } else {
      spent.retrieve += microUsd;
    }
  }

  return spent;
}

/** The clock the pipeline sees is the fake one, charged by the wrappers in `runOne`. */

export interface RunOutcome {
  readonly sample: Sample;
  readonly outcome: PipelineOutcome;
  readonly events: readonly RunEvent[];
}

/**
 * One question, end to end, with both clocks taken.
 *
 * The script is two turns — the plan and the report — and the report's citations
 * come from the *recording* (`expected.json`), not from what the run produced, so
 * a report that cites the wrong page has to fail rather than agree with itself.
 */
export async function runOne(spec: QuestionSpec, root = repoRoot()): Promise<RunOutcome> {
  const dir = cassetteDirOf(root, spec.id);
  const store = openCassetteStore(dir);
  const loaded = store.load();
  const expected = store.loadExpected();

  if (!loaded.ok) {
    throw new Error(`${spec.id}: ${loaded.error.code}: ${loaded.error.message}`);
  }
  if (!expected.ok) {
    throw new Error(`${spec.id}: ${expected.error.code}: ${expected.error.message}`);
  }

  const recorded = new Set(recordedIdentities(expected.value.evidence));
  const rig = replayRig(loaded.value);

  const clock = createFakeClock(loaded.value.recordedAt);
  const startedAt = clock.now();
  const wallStarted = performance.now();

  let pages = 0;
  let modelCalls = 0;

  const retrieval: RetrieveDeps = {
    ...rig.deps,
    clock,
    fetcher: {
      fetch: async (target, signal) => {
        pages += 1;
        clock.advance(PAGE_FETCH_MS);

        return rig.deps.fetcher.fetch(target, signal);
      },
    },
  };

  const scriptDir = mkdtempSync(join(tmpdir(), `msa-report-${spec.id}-`));
  const scriptPath = join(scriptDir, "script.json");
  writeFileSync(
    scriptPath,
    `${JSON.stringify([planAnswerFor(spec), reportAnswerFor(spec)], null, 2)}\n`,
    "utf8",
  );

  const scripted = createScriptedLlmPort({ path: scriptPath });
  const llm: LlmPort = {
    complete: async (input) => {
      modelCalls += 1;
      clock.advance(MODEL_CALL_MS);

      return scripted.complete(input);
    },
  };

  const runs = createMemoryRunStore();
  const outputs = createMemoryStepOutputStore();
  const created = createRun(
    { store: runs, now: () => clock.now(), newRunId: () => spec.id },
    { question: spec.question, budgetUsd: RUN_BUDGET_USD, maxRounds: 1 },
  );
  if (!created.ok) {
    throw new Error(`${spec.id}: createRun: ${created.error.code}: ${created.error.message}`);
  }

  const steps = createPipelineSteps({
    runs,
    outputs,
    retrieval,
    llm,
    clock,
    config: { ...CONFIG_DEFAULTS, model: "gpt-4o-mini", llm: "scripted", llmScript: scriptPath },
  });
  if (!steps.ok) {
    throw new Error(`${spec.id}: createPipelineSteps: ${steps.error.code}: ${steps.error.message}`);
  }

  const slots = createSemaphore(1);
  if (!slots.ok) {
    throw new Error(`${spec.id}: createSemaphore: ${slots.error.code}: ${slots.error.message}`);
  }

  const ran = await runPipeline(spec.id, { runs, clock, steps: steps.value, llmSlots: slots.value });
  const wallMs = performance.now() - wallStarted;

  if (!ran.ok) {
    throw new Error(`${spec.id}: runPipeline: ${ran.error.code}: ${ran.error.message}`);
  }

  const listed = runs.listEvents(spec.id);
  const events = listed.ok ? listed.value : [];
  // The gate's artifact, not the draft: what the suite judges is what a reader is
  // handed, and a draft is only what the model said (ADR-0021).
  const stored = outputs.get(spec.id, "support-gate");
  const published = stored.ok ? publishedReportFrom(stored.value) : null;
  const report = published === null || !published.ok ? null : published.value;
  if (published !== null && !published.ok) {
    // A run whose report this build cannot read is not a run without a report; the
    // suite has to fail on the version rather than on everything a null implies.
    throw new Error(`${spec.id}: the published report is unreadable: ${published.error.code}`);
  }
  const total: Usage = usageOf(events);

  return {
    outcome: ran.value,
    events,
    sample: {
      id: spec.id,
      question: spec.question,
      status: ran.value.status,
      hasReport: ran.value.hasReport,
      rounds: ran.value.rounds,
      degraded: ran.value.degraded,
      microUsd: total.microUsd,
      spentBy: spentByOf(events),
      recordable: report === null ? 0 : recordableIn(report, recorded),
      citations: report === null ? 0 : citationsIn(report, recorded),
      report,
      modelCalls,
      pages,
      schemaFailures: schemaFailuresOf(events).length,
      virtualMs: clock.now() - startedAt,
      wallMs,
    },
  };
}
