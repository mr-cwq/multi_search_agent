import { ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import type { AppError } from "../../domain/errors.js";
import { pricingOf } from "../../domain/pricing.js";
import type { PricingTable } from "../../domain/pricing.js";
import type { Config } from "../../contracts/config.js";
import type { Clock } from "../../ports/clock.js";
import type { LlmPort } from "../../ports/llm.js";
import type { RunStore } from "../../ports/run-store.js";
import type { StepOutputStore } from "../../ports/step-output-store.js";
import { runPlanStep } from "../../application/plan-step.js";
import type { PipelineSteps } from "../../application/pipeline-steps.js";
import { runRetrieveStep } from "../../application/retrieve-step.js";
import type { RetrieveDeps } from "../../application/retrieve.js";
import { runSynthesizeStep } from "../../application/synthesize-step.js";
import { runVerifyStep } from "../../application/verify-step.js";
import { sha256Hex } from "../ids/hash.js";

/**
 * The four runners a live run uses, wired once so the CLI cannot assemble a
 * pipeline only it understands.
 *
 * All four are real now: a live port, real sockets, real money, and a report
 * whose evidence came out of the round artifacts — judged, before it is delivered,
 * by the same gate a test drives. What this file contributes is not logic but
 * *assembly* — which price list, which hash, which clock, which evidence store —
 * so a difference between the pipeline in a test and the pipeline on a command
 * line is a difference in `PipelineStepsWiring`, not a hidden branch.
 */

export interface PipelineStepsWiring {
  readonly runs: RunStore;
  readonly outputs: StepOutputStore;
  readonly retrieval: RetrieveDeps;
  readonly llm: LlmPort;
  readonly clock: Clock;
  readonly config: Config;
  readonly signal?: AbortSignal | undefined;
}

export function createPipelineSteps(wiring: PipelineStepsWiring): Result<PipelineSteps, AppError> {
  const pricing = pricingOf(wiring.config.pricing);
  if (!pricing.ok) {
    return pricing;
  }

  const table: PricingTable = pricing.value;
  const research = { llm: wiring.llm, rewriter: wiring.retrieval.rewriter };
  const priced = { table, model: wiring.config.model };

  return ok({
    plan: (input) =>
      runPlanStep(
        { runId: input.runId, question: input.question, ...(input.signal === undefined ? {} : { signal: input.signal }) },
        {
          runs: wiring.runs,
          outputs: wiring.outputs,
          research,
          clock: wiring.clock,
          hash: sha256Hex,
          pricing: priced,
          ...(wiring.signal === undefined ? {} : { signal: wiring.signal }),
        },
      ),

    retrieve: (input) =>
      runRetrieveStep(
        {
          runId: input.runId,
          round: input.round,
          queries: input.queries,
          upstreamHash: input.upstreamHash,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        },
        {
          runs: wiring.runs,
          outputs: wiring.outputs,
          retrieval: wiring.retrieval,
          clock: wiring.clock,
          hash: sha256Hex,
          ...(wiring.signal === undefined ? {} : { signal: wiring.signal }),
        },
      ).then((ran) =>
        ran.ok
          ? ok({
              stepId: ran.value.step.id,
              outcome: ran.value.outcome,
              code: ran.value.code,
              attempts: ran.value.step.attempts,
              // A round that produced no passage is `skipped`, and why it produced
              // none is in its `step.ended.detail` — not a degrade: the run gave
              // nothing up, it simply read less.
              degrade: null,
              evidence: ran.value.evidence.map((passage) => ({ documentId: passage.documentId })),
            })
          : ran,
      ),

    synthesize: (input) =>
      runSynthesizeStep(
        {
          runId: input.runId,
          round: input.round,
          pass: input.pass,
          outline: input.outline,
          upstreamHash: input.upstreamHash,
          affordable: input.affordable,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        },
        {
          runs: wiring.runs,
          outputs: wiring.outputs,
          llm: wiring.llm,
          clock: wiring.clock,
          hash: sha256Hex,
          pricing: priced,
          ...(wiring.signal === undefined ? {} : { signal: wiring.signal }),
        },
      ).then((ran) =>
        ran.ok
          ? ok({
              stepId: ran.value.stepId,
              outcome: ran.value.outcome,
              code: ran.value.code,
              attempts: ran.value.attempts,
              degrade: ran.value.degrade,
              hasReport: ran.value.hasReport,
              outputHash: ran.value.outputHash,
            })
          : ran,
      ),

    // The gate is synchronous — a pure judgement over two local stores — and the
    // pipeline port is a promise because every other step is one. Wrapping it here
    // is the only place that shape is borrowed.
    verify: (input) =>
      Promise.resolve(
        runVerifyStep(
          {
            runId: input.runId,
            upstreamHash: input.upstreamHash,
            pass: input.pass,
            round: input.round,
          },
          {
            runs: wiring.runs,
            outputs: wiring.outputs,
            evidence: wiring.retrieval.store,
            clock: wiring.clock,
            hash: sha256Hex,
          },
        ),
      ).then((ran) =>
        ran.ok
          ? ok({
              stepId: ran.value.stepId,
              outcome: ran.value.outcome,
              code: ran.value.code,
              attempts: ran.value.attempts,
              degrade: ran.value.degrade,
              hasReport: ran.value.hasReport,
              stats: ran.value.stats,
            })
          : ran,
      ),
  });
}

/** The one model slot: a second concurrent call buys no speed and blurs the bill. */
export const MODEL_SLOTS = 1;
