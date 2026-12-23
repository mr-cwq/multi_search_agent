import { appError } from "../domain/errors.js";
import type { AppError, AppErrorCode } from "../domain/errors.js";
import type { Plan } from "../domain/plan.js";
import type { PricedUsage, PricingTable, TokenCounts } from "../domain/pricing.js";
import { priceUsage } from "../domain/pricing.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { Step } from "../domain/run.js";
import type { RunDegradedPayload, StepOutcome } from "../domain/run-event.js";
import { STEP_OUTPUT_SCHEMA_VERSION } from "../domain/step-output.js";
import {
  inputHashOf,
  stepCreatedEventId,
  stepEndedEventId,
  stepIdOf,
  stepRunningEventId,
} from "../domain/step-key.js";
import type { Clock } from "../ports/clock.js";
import type { RunStore } from "../ports/run-store.js";
import type { StepOutputStore } from "../ports/step-output-store.js";
import { planResearch } from "./plan-research.js";
import type { PlanResearchDeps } from "./plan-research.js";
import type { PlanCallResult } from "./pipeline-steps.js";

/**
 * The plan, as a Step (ADR-0006, ADR-0010, ADR-0011).
 *
 * Same four beats as a retrieval round — created, running, work, ended — because
 * a resume reads the log the same way whatever the step was. What is specific
 * here is the fallback: `planResearch` answers with the rewriter's queries when no
 * plan survives, and that answer is a **degrade**, not a failure. The step still
 * stores an artifact (the queries the run will search) so the first round has an
 * upstream hash to point at, and it hands the scheduler the `run.degraded` it may
 * not append itself.
 *
 * The plan artifact holds no page text: the queries, the angle, the outline, and
 * what the planning turns cost.
 */

/** The side-table payload: enough to re-derive every round, and to explain the plan. */
export interface PlanRecord {
  readonly question: string;
  readonly source: "plan" | "rewriter";
  /** `null` when the rewriter stood in: there was no plan to read an angle from. */
  readonly plan: Plan | null;
  readonly queries: readonly string[];
  readonly dimension: string | null;
  readonly outline: readonly string[];
  readonly spent: readonly TokenCounts[];
}

export interface PlanStepInput {
  readonly runId: string;
  readonly question: string;
  readonly signal?: AbortSignal | undefined;
}

export interface PlanStepDeps {
  readonly runs: RunStore;
  readonly outputs: StepOutputStore;
  readonly research: PlanResearchDeps;
  readonly clock: Clock;
  /** SHA-256 in production; the step's identity and its artifact digest both use it. */
  readonly hash: (text: string) => string;
  /** The price list and the model that answered, so the attempt can be charged. */
  readonly pricing?: { readonly table: PricingTable; readonly model: string } | undefined;
  readonly signal?: AbortSignal | undefined;
}

function sumSpent(spent: readonly TokenCounts[]): TokenCounts {
  return spent.reduce<TokenCounts>(
    (total, turn) => ({
      inputTokens: total.inputTokens + turn.inputTokens,
      outputTokens: total.outputTokens + turn.outputTokens,
    }),
    { inputTokens: 0, outputTokens: 0 },
  );
}

/** Reads a stored plan back off the side table without trusting its shape. */
function recordOf(payload: unknown): PlanRecord | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }

  const record = payload as Record<string, unknown>;
  const strings = (value: unknown): string[] | null =>
    Array.isArray(value) && value.every((entry) => typeof entry === "string") ? [...value] : null;

  const queries = strings(record["queries"]);
  const outline = strings(record["outline"]);
  const spents: readonly TokenCounts[] = Array.isArray(record["spent"]) ? record["spent"] : [];
  const source = record["source"] === "plan" ? "plan" : "rewriter";
  const dimension = typeof record["dimension"] === "string" ? record["dimension"] : null;
  const question = typeof record["question"] === "string" ? record["question"] : "";
  const plan = record["plan"] === null || typeof record["plan"] === "object" ? (record["plan"] as Plan | null) : null;

  if (queries === null || outline === null) {
    return null;
  }

  return { question, source, plan, queries, dimension, outline, spent: spents };
}


export async function runPlanStep(
  input: PlanStepInput,
  deps: PlanStepDeps,
): Promise<Result<PlanCallResult, AppError>> {
  const stepId = stepIdOf("plan", null);
  if (!stepId.ok) {
    return stepId;
  }

  const inputHash = inputHashOf({ kind: "plan", round: null, upstreamHash: null, params: { question: input.question } }, deps.hash);
  if (!inputHash.ok) {
    return inputHash;
  }

  const snapshot = deps.runs.getRun(input.runId);
  if (!snapshot.ok) {
    return snapshot;
  }

  const existing = snapshot.value.steps.find((step) => step.id === stepId.value);

  if (existing !== undefined) {
    if (existing.inputHash !== inputHash.value) {
      return err(
        appError("E_STORE_CONFLICT", `${input.runId} already planned a different question; a plan is not rewritten`, {
          stepId: stepId.value,
          reason: "step_input_changed",
        }),
      );
    }

    if (existing.status === "succeeded") {
      const stored = deps.outputs.get(input.runId, stepId.value);
      const record = stored.ok ? recordOf(stored.value.payload) : null;
      if (!stored.ok || record === null) {
        return err(
          appError("E_STORE_NOT_FOUND", `${input.runId} ${stepId.value} succeeded but its plan is missing`, {
            stepId: stepId.value,
            reason: "output_missing",
          }),
        );
      }

      return ok({
        stepId: stepId.value,
        outcome: "succeeded",
        code: null,
        attempts: existing.attempts,
        // The degrade is already in the log: a resumed plan does not re-announce it.
        degrade: null,
        queries: record.queries,
        outline: record.outline,
        source: record.source,
        outputHash: stored.value.outputHash,
      });
    }

    if (existing.status !== "pending") {
      return err(
        appError(
          "E_STORE_CONFLICT",
          existing.status === "running"
            ? `${input.runId} ${stepId.value} is already running; an attempt is in flight`
            : `${input.runId} ${stepId.value} ended ${existing.status}; the next attempt begins with step.retried`,
          { stepId: stepId.value, reason: existing.status === "running" ? "step_in_flight" : "step_not_retried" },
        ),
      );
    }
  }

  const now = deps.clock.now();
  const attempts = existing === undefined ? 1 : Math.max(existing.attempts, 1);
  const step: Step = {
    id: stepId.value,
    runId: input.runId,
    kind: "plan",
    inputHash: inputHash.value,
    status: "pending",
    attempts,
    createdAt: existing?.createdAt ?? now,
  };

  if (existing === undefined) {
    const created = deps.runs.appendEvent(input.runId, {
      eventId: stepCreatedEventId(input.runId, step.id),
      at: now,
      payload: { type: "step.created", step },
    });
    if (!created.ok) {
      return created;
    }
  }

  const running = deps.runs.appendEvent(input.runId, {
    eventId: stepRunningEventId(input.runId, step.id, attempts),
    at: now,
    payload: { type: "step.status", stepId: step.id, status: "running", attempts },
  });
  if (!running.ok) {
    return running;
  }

  // The call is the step's only chance to spend money, so the cancel has to reach
  // it: without this the abort would only be noticed after the model answered.
  const signal = input.signal ?? deps.signal;
  const planned = await planResearch(input.question, {
    ...deps.research,
    ...(signal === undefined ? {} : { signal }),
  });
  if (!planned.ok) {
    return end(deps, input.runId, step, {
      outcome: "failed",
      code: planned.error.code,
      detail: planned.error.message,
      record: null,
      degrade: null,
      pricing: null,
    });
  }

  const outcome = planned.value;
  const record: PlanRecord = {
    question: input.question,
    source: outcome.source,
    plan: outcome.plan,
    queries: [...outcome.queries],
    dimension: outcome.dimension,
    outline: [...outcome.outline],
    spent: [...outcome.spent],
  };

  const stored = deps.outputs.put({
    runId: input.runId,
    stepId: step.id,
    kind: "plan",
    inputHash: inputHash.value,
    schemaVersion: STEP_OUTPUT_SCHEMA_VERSION,
    payload: record,
    createdAt: now,
  });

  if (!stored.ok) {
    // No event claims an artifact that could not be written.
    return end(deps, input.runId, step, {
      outcome: "failed",
      code: stored.error.code,
      detail: stored.error.message,
      record: null,
      degrade: null,
      pricing: null,
    });
  }

  return end(deps, input.runId, step, {
    outcome: "succeeded",
    code: null,
    detail: null,
    record: {
      queries: record.queries,
      outline: record.outline,
      source: record.source,
      outputHash: stored.value.outputHash,
    },
    degrade: outcome.degrade,
    pricing: deps.pricing === undefined ? null : priceUsage(deps.pricing.table, deps.pricing.model, sumSpent(record.spent)),
  });
}

interface Ending {
  readonly outcome: StepOutcome;
  readonly code: AppErrorCode | null;
  readonly detail: string | null;
  readonly record: { readonly queries: readonly string[]; readonly outline: readonly string[]; readonly source: "plan" | "rewriter"; readonly outputHash: string } | null;
  readonly degrade: RunDegradedPayload | null;
  readonly pricing: Result<PricedUsage, AppError> | null;
}

function end(deps: PlanStepDeps, runId: string, step: Step, ending: Ending): Result<PlanCallResult, AppError> {
  // A price the table cannot compute is a configuration fault, not a plan result:
  // charging nothing would understate the run. The attempt is closed as failed
  // rather than left `running`, and the report says which model lacked a price.
  const pricingError = ending.pricing !== null && !ending.pricing.ok ? ending.pricing.error : null;
  const priced = ending.pricing !== null && ending.pricing.ok ? ending.pricing.value : null;
  const outcome: StepOutcome = pricingError === null ? ending.outcome : "failed";
  const code = pricingError?.code ?? ending.code;
  const detail = pricingError?.message ?? ending.detail;

  const ended = deps.runs.appendEvent(runId, {
    eventId: stepEndedEventId(runId, step.id, step.attempts),
    at: deps.clock.now(),
    payload: {
      type: "step.ended",
      stepId: step.id,
      outcome,
      attempts: step.attempts,
      ...(code === null ? {} : { code }),
      ...(ending.record === null ? {} : { outputHash: ending.record.outputHash }),
      ...(priced === null ? {} : { usage: priced.usage, pricingVersion: priced.pricingVersion }),
      ...(detail === null ? {} : { detail }),
    },
  });

  if (!ended.ok) {
    return ended;
  }

  return ok({
    stepId: step.id,
    outcome,
    code,
    attempts: step.attempts,
    // A step that did not produce its artifact did not degrade anything: there is
    // nothing for the scheduler to disclose.
    degrade: ending.record === null ? null : ending.degrade,
    queries: ending.record?.queries ?? [],
    outline: ending.record?.outline ?? [],
    source: ending.record?.source ?? "rewriter",
    outputHash: ending.record?.outputHash ?? null,
  });
}
