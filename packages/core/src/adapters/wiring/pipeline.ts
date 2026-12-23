import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import type { AppError } from "../../domain/errors.js";
import { appError } from "../../domain/errors.js";
import { pricingOf } from "../../domain/pricing.js";
import type { PricingTable } from "../../domain/pricing.js";
import { inputHashOf, stepCreatedEventId, stepEndedEventId, stepIdOf, stepRunningEventId } from "../../domain/step-key.js";
import type { Config } from "../../contracts/config.js";
import type { Clock } from "../../ports/clock.js";
import type { LlmPort } from "../../ports/llm.js";
import type { RunStore } from "../../ports/run-store.js";
import type { StepOutputStore } from "../../ports/step-output-store.js";
import { runPlanStep } from "../../application/plan-step.js";
import type {
  PipelineSteps,
  SynthesizeCallInput,
  SynthesizeCallResult,
} from "../../application/pipeline-steps.js";
import { runRetrieveStep } from "../../application/retrieve-step.js";
import type { RetrieveDeps } from "../../application/retrieve.js";
import { sha256Hex } from "../ids/hash.js";

/**
 * The three runners a live run uses, wired once so the CLI cannot assemble a
 * pipeline only it understands.
 *
 * The plan and the rounds are real: a live port, real sockets, real money. The
 * report is not, yet — synthesizing the draft report is `#37 [S2-08]`, and this
 * build says so rather than pretending. A run that reaches it ends `failed` with
 * `E_INTERNAL` and a message naming the ticket, which is the honest shape of an
 * unfinished seam: the log shows the plan, the rounds and their artifacts, and
 * the missing step is one line of output rather than a traceback.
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

export const UNWIRED_SYNTHESIS =
  "the draft report is not wired in this build: it lands in #37 [S2-08], so this run has nothing to synthesize";

function reportUnwired(
  input: SynthesizeCallInput,
  wiring: PipelineStepsWiring,
): Promise<Result<SynthesizeCallResult, AppError>> {
  const stepId = stepIdOf("synthesize", null);
  if (!stepId.ok) {
    return Promise.resolve(stepId);
  }

  // The same identity formula the wired runners use, so a step's hash does not
  // depend on whether this build can run it (ADR-0007).
  const inputHash = inputHashOf(
    { kind: "synthesize", round: null, upstreamHash: input.upstreamHash },
    sha256Hex,
  );
  if (!inputHash.ok) {
    return Promise.resolve(inputHash);
  }

  const now = wiring.clock.now();
  const snapshot = wiring.runs.getRun(input.runId);
  if (!snapshot.ok) {
    return Promise.resolve(snapshot);
  }

  if (!snapshot.value.steps.some((step) => step.id === stepId.value)) {
    const created = wiring.runs.appendEvent(input.runId, {
      eventId: stepCreatedEventId(input.runId, stepId.value),
      at: now,
      payload: {
        type: "step.created",
        step: {
          id: stepId.value,
          runId: input.runId,
          kind: "synthesize",
          inputHash: inputHash.value,
          status: "pending",
          attempts: 1,
          createdAt: now,
        },
      },
    });
    if (!created.ok) {
      return Promise.resolve(created);
    }
  }

  const running = wiring.runs.appendEvent(input.runId, {
    eventId: stepRunningEventId(input.runId, stepId.value, 1),
    at: now,
    payload: { type: "step.status", stepId: stepId.value, status: "running", attempts: 1 },
  });
  if (!running.ok) {
    return Promise.resolve(running);
  }

  // The attempt ends `failed` so the log says what happened: a report step that was
  // asked for, and a build that cannot produce it yet.
  const ended = wiring.runs.appendEvent(input.runId, {
    eventId: stepEndedEventId(input.runId, stepId.value, 1),
    at: wiring.clock.now(),
    payload: {
      type: "step.ended",
      stepId: stepId.value,
      outcome: "failed",
      attempts: 1,
      code: "E_INTERNAL",
      detail: UNWIRED_SYNTHESIS,
    },
  });
  if (!ended.ok) {
    return Promise.resolve(ended);
  }

  return Promise.resolve(err(appError("E_INTERNAL", UNWIRED_SYNTHESIS, { reason: "synthesis_not_wired" })));
}

export function createPipelineSteps(wiring: PipelineStepsWiring): Result<PipelineSteps, AppError> {
  const pricing = pricingOf(wiring.config.pricing);
  if (!pricing.ok) {
    return pricing;
  }

  const table: PricingTable = pricing.value;
  const research = { llm: wiring.llm, rewriter: wiring.retrieval.rewriter };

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
          pricing: { table, model: wiring.config.model },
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
              degrade: null,
              evidence: ran.value.evidence.map((passage) => ({ documentId: passage.documentId })),
            })
          : ran,
      ),

    synthesize: (input) => reportUnwired(input, wiring),
  });
}

/** The one model slot: a second concurrent call buys no speed and blurs the bill. */
export const MODEL_SLOTS = 1;
