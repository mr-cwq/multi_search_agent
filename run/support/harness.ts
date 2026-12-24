import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMemoryEvidenceStore } from "../../packages/core/src/adapters/memory/evidence-store.js";
import { createMemoryRunStore } from "../../packages/core/src/adapters/memory/run-store.js";
import { createMemoryStepOutputStore } from "../../packages/core/src/adapters/memory/step-output-store.js";
import { createScriptedLlmPort } from "../../packages/core/src/adapters/llm/scripted.js";
import { createPipelineSteps } from "../../packages/core/src/adapters/wiring/pipeline.js";
import { createRun } from "../../packages/core/src/application/create-run.js";
import { runPipeline } from "../../packages/core/src/application/pipeline.js";
import type { PipelineDeps, PipelineOutcome } from "../../packages/core/src/application/pipeline.js";
import { createSemaphore } from "../../packages/core/src/application/semaphore.js";
import type { Semaphore } from "../../packages/core/src/application/semaphore.js";
import { CONFIG_DEFAULTS } from "../../packages/core/src/contracts/config.js";
import type { CorroborationRequirement } from "../../packages/core/src/domain/corroboration.js";
import type { Result } from "../../packages/core/src/domain/result.js";
import { err } from "../../packages/core/src/domain/result.js";
import type { AppError } from "../../packages/core/src/domain/errors.js";
import { latestPublishedReport } from "../../packages/core/src/application/published-report.js";
import type { Report } from "../../packages/core/src/domain/report.js";
import type { LlmPort } from "../../packages/core/src/ports/llm.js";
import type { RunEvent } from "../../packages/core/src/domain/run-event.js";
import type { RunStore } from "../../packages/core/src/ports/run-store.js";
import type { StepOutputStore } from "../../packages/core/src/ports/step-output-store.js";
import type { EvidenceStore } from "../../packages/core/src/ports/evidence-store.js";

import { createFakeClock } from "../../packages/core/test/support/fake-clock.js";
import type { FakeClock } from "../../packages/core/test/support/fake-clock.js";
import type { OfflineWorld } from "./offline.js";
import type { Park } from "./park.js";

/**
 * One run, assembled the way `run start` assembles one: the real scheduler, the
 * real three step runners, the real SQLite-shaped stores (in memory), a scripted
 * model, and a world with no sockets in it.
 *
 * What this harness is *not* is a mock of the scheduler. Every `step.*` event in
 * the log below was written by the code that writes it in production, so a case
 * that reads the log is reading the product rather than the arrangement.
 */

/** One prepared model answer, in the shape the scripted adapter reads off disk. */
export interface ScriptTurn {
  readonly text: string;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
}

export interface HarnessOptions {
  readonly world: OfflineWorld;
  /** The answers the model will give, in order. Extra turns are refused by the adapter. */
  readonly script: readonly ScriptTurn[];
  /** Which host answers this run's searches. Two runs on one gate use two hosts. */
  readonly host?: string;
  readonly question?: string;
  readonly budgetUsd?: number;
  readonly maxRounds?: number;
  /**
   * How much reading counts as corroborated. The fixture world serves one page, so
   * a case about what happens *after* the reading has to say how little reading it
   * is willing to call enough — otherwise the loop is guaranteed to spend every
   * round it is allowed and nothing downstream of it ever runs with a round left.
   */
  readonly corroboration?: CorroborationRequirement;
  /** Shares the process's model slots with another run, which is how the cap is a cap. */
  readonly slots?: Semaphore;
  /** Holds every model call open until released: the only way to see two calls overlap. */
  readonly parkModel?: Park;
  /**
   * Refuses the model call at this index (0-based) instead of answering it, which
   * is how a transport failure is put into the run without a network: the port is
   * a contract, so a port that says "timed out" is the same thing the adapter says.
   */
  readonly modelFaults?: readonly (AppError | null)[];
  readonly signal?: AbortSignal | undefined;
}

export interface Harness {
  readonly runId: string;
  readonly runs: RunStore;
  readonly outputs: StepOutputStore;
  readonly evidence: EvidenceStore;
  readonly clock: FakeClock;
  readonly slots: Semaphore;
  readonly deps: PipelineDeps;
  /** Where the script lives, so a case can read the cursor it left behind. */
  readonly scriptPath: string;
  /** How many turns the model has handed out: the count that must not grow on a resume. */
  scriptCursor(): number;
  events(): readonly RunEvent[];
  /** Runs the pipeline once, as `run start` does. */
  start(): Promise<Result<PipelineOutcome, AppError>>;
  /**
   * The report the run published — the gate's artifact, not the draft. A run that
   * never passed the gate has none, which is exactly the distinction this returns
   * rather than papers over (ADR-0021).
   */
  report(): Report | null;
}

const MODEL = "gpt-4o-mini";

/**
 * A plan the contract accepts: at least three queries, one of the vocabulary's
 * dimensions, at least two sections. Written as a literal because a plan that
 * only *looks* plausible is a run that fails at step one and proves nothing.
 */
export function planAnswer(
  queries: readonly string[] = ["fts5 ranking", "fts5 column weights", "fts5 external content"],
): string {
  return JSON.stringify({
    queries,
    dimension: "how it works",
    outline: ["How the rank is computed", "What the weights change"],
  });
}

/**
 * A report the contract accepts: one section, one claim resting on the first line
 * of the evidence block.
 *
 * The line is `1`, not a URL: a claim cites block lines now, and the first passage
 * of the first page the run read is always the block's first line.
 */
export function reportAnswer(): string {
  return JSON.stringify({
    title: "How FTS5 ranks",
    sections: [
      {
        title: "How the rank is computed",
        claims: [{ text: "FTS5 ranks by bm25 and a column weight changes which match dominates.", cites: [1] }],
      },
    ],
  });
}

export function createHarness(options: HarnessOptions): Harness {
  const runs = createMemoryRunStore();
  const outputs = createMemoryStepOutputStore();
  const evidence = createMemoryEvidenceStore();
  const clock = createFakeClock();
  const dir = mkdtempSync(join(tmpdir(), "msa-run-"));
  const scriptPath = join(dir, "script.json");
  writeFileSync(scriptPath, `${JSON.stringify(options.script, null, 2)}\n`, "utf8");

  const created = createRun(
    { store: runs, now: () => clock.now(), newRunId: () => "run_suite" },
    {
      question: options.question ?? "how does fts5 rank documents",
      budgetUsd: options.budgetUsd ?? 0.3,
      ...(options.maxRounds === undefined ? {} : { maxRounds: options.maxRounds }),
    },
  );
  if (!created.ok) {
    throw new Error(`createRun: ${created.error.code}: ${created.error.message}`);
  }
  const runId = created.value.run.id;

  const scripted = createScriptedLlmPort({ path: scriptPath });
  const faults = options.modelFaults ?? [];
  let calls = 0;
  const llm: LlmPort = {
    complete: async (input) => {
      const index = calls;
      calls += 1;

      const fault = faults[index] ?? null;
      if (fault !== null) {
        return err(fault);
      }

      if (options.parkModel !== undefined) {
        await options.parkModel.enter();
      }

      return scripted.complete(input);
    },
  };

  const steps = createPipelineSteps({
    runs,
    outputs,
    retrieval: options.world.retrievalFor(evidence, clock, options.host),
    llm,
    clock,
    config: { ...CONFIG_DEFAULTS, model: MODEL, llm: "scripted", llmScript: scriptPath },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (!steps.ok) {
    throw new Error(`createPipelineSteps: ${steps.error.code}: ${steps.error.message}`);
  }

  const ownSlots = createSemaphore(1);
  if (!ownSlots.ok) {
    throw new Error(`createSemaphore: ${ownSlots.error.code}: ${ownSlots.error.message}`);
  }
  const slots = options.slots ?? ownSlots.value;

  const deps: PipelineDeps = {
    runs,
    clock,
    steps: steps.value,
    llmSlots: slots,
    ...(options.corroboration === undefined ? {} : { corroboration: options.corroboration }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };

  return {
    runId,
    runs,
    outputs,
    evidence,
    clock,
    slots,
    deps,
    scriptPath,

    scriptCursor: () => {
      const script = JSON.parse(readFileSync(scriptPath, "utf8")) as { cursor?: unknown };

      return typeof script.cursor === "number" ? script.cursor : 0;
    },

    events: () => {
      const listed = runs.listEvents(runId);

      return listed.ok ? listed.value : [];
    },

    start: () => runPipeline(runId, deps),

    report: () => {
      // The newest judgement: a run that recovered published a second time.
      const published = latestPublishedReport(runs, outputs, runId);

      return published.ok ? published.value : null;
    },
  };
}

/** The outcome of a run that was expected to finish, for cases that only care what it became. */
export async function startedOk(harness: Harness): Promise<PipelineOutcome> {
  const ran = await harness.start();
  if (!ran.ok) {
    // An `AppError` is a value, and a bare `throw` of one reaches the reporter as
    // "Unknown Error: undefined" — which hides the code the case is about.
    throw new Error(`${ran.error.code}: ${ran.error.message}`);
  }

  return ran.value;
}
