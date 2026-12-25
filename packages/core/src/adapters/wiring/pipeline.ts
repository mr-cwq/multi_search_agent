import { ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import type { AppError } from "../../domain/errors.js";
import { pricingOf } from "../../domain/pricing.js";
import type { PricingTable } from "../../domain/pricing.js";
import type { StepOutcome } from "../../domain/run-event.js";
import type { Config } from "../../contracts/config.js";
import type { Clock } from "../../ports/clock.js";
import type { LlmPort } from "../../ports/llm.js";
import type { RunStore } from "../../ports/run-store.js";
import type { StepOutputStore } from "../../ports/step-output-store.js";
import { runPlanStep } from "../../application/plan-step.js";
import type { PipelineSteps } from "../../application/pipeline-steps.js";
import type { PoliteFetcher } from "../../application/polite-fetch.js";
import { runRetrieveStep } from "../../application/retrieve-step.js";
import type { RetrieveDeps } from "../../application/retrieve.js";
import { runSynthesizeStep } from "../../application/synthesize-step.js";
import { runVerifyStep } from "../../application/verify-step.js";
import type { StepSpanInfo, Telemetry } from "../../ports/telemetry.js";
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
  /**
   * Where a step, a model call and a page fetch go when tracing is on. Absent in
   * a build with no endpoint — the wrappers then cost a function call each.
   */
  readonly telemetry?: Telemetry | undefined;
}

/**
 * A step runner under its span. The span names the step *logically* — `plan`,
 * `retrieve@1`, `synthesize@2`, `support-gate@1` — because the event's step id is
 * minted by the runner while it works, and a span cannot wait for its own name.
 */
function tracedStep<T extends { readonly outcome: StepOutcome }>(
  telemetry: Telemetry | undefined,
  info: StepSpanInfo,
  fn: () => Promise<Result<T, AppError>>,
): Promise<Result<T, AppError>> {
  if (telemetry === undefined) {
    return fn();
  }

  return telemetry.withStep(info, fn, (ran) =>
    ran.ok ? { outcome: ran.value.outcome } : { outcome: "failed", code: ran.error.code },
  );
}

/** The model, with one span per call. The step it belongs to is the active one. */
function tracedLlm(llm: LlmPort, telemetry: Telemetry | undefined, model: string): LlmPort {
  if (telemetry === undefined) {
    return llm;
  }

  return {
    complete: (request) =>
      telemetry.withLlmCall({ model }, () => llm.complete(request), (ran) =>
        ran.ok ? { outcome: "succeeded" } : { outcome: "failed", code: ran.error.code },
      ),
  };
}

/** The politeness gate, with one span per page it fetches. */
function tracedFetcher(
  fetcher: Pick<PoliteFetcher, "fetch">,
  telemetry: Telemetry | undefined,
): Pick<PoliteFetcher, "fetch"> {
  if (telemetry === undefined) {
    return fetcher;
  }

  return {
    fetch: (target, signal, page) =>
      telemetry.withFetch({ target: target.url }, () => fetcher.fetch(target, signal, page), (ran) =>
        ran.ok ? { outcome: "succeeded" } : { outcome: "failed", code: ran.error.code },
      ),
  };
}

export function createPipelineSteps(wiring: PipelineStepsWiring): Result<PipelineSteps, AppError> {
  const pricing = pricingOf(wiring.config.pricing);
  if (!pricing.ok) {
    return pricing;
  }

  const table: PricingTable = pricing.value;
  const telemetry = wiring.telemetry;
  const llm = tracedLlm(wiring.llm, telemetry, wiring.config.model);
  const research = { llm, rewriter: wiring.retrieval.rewriter };
  const retrieval: RetrieveDeps = {
    ...wiring.retrieval,
    fetcher: tracedFetcher(wiring.retrieval.fetcher, telemetry),
  };
  const priced = { table, model: wiring.config.model };

  return ok({
    plan: (input) =>
      tracedStep(telemetry, { runId: input.runId, stepId: "plan", kind: "plan" }, () =>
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
      ),

    retrieve: (input) =>
      tracedStep(
        telemetry,
        { runId: input.runId, stepId: `retrieve@${String(input.round)}`, kind: "retrieve" },
        () =>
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
              retrieval,
              clock: wiring.clock,
              hash: sha256Hex,
              ...(wiring.signal === undefined ? {} : { signal: wiring.signal }),
            },
          ),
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
              // The wait a source asked for, when it asked: carried to the
              // scheduler, which is the only layer that decides whether to take it.
              ...(ran.value.retryAfterMs === null ? {} : { retryAfterMs: ran.value.retryAfterMs }),
            })
          : ran,
      ),

    synthesize: (input) =>
      tracedStep(
        telemetry,
        { runId: input.runId, stepId: `synthesize@${String(input.pass)}`, kind: "synthesize" },
        () =>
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
              llm,
              clock: wiring.clock,
              hash: sha256Hex,
              pricing: priced,
              ...(wiring.signal === undefined ? {} : { signal: wiring.signal }),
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
              outputHash: ran.value.outputHash,
            })
          : ran,
      ),

    // The gate is synchronous — a pure judgement over two local stores — and the
    // pipeline port is a promise because every other step is one. Wrapping it here
    // is the only place that shape is borrowed.
    verify: (input) =>
      tracedStep(
        telemetry,
        { runId: input.runId, stepId: `support-gate@${String(input.pass)}`, kind: "support-gate" },
        () =>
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
