import type { AppError, AppErrorCode } from "../domain/errors.js";
import type { StepOutcome, RunDegradedPayload } from "../domain/run-event.js";
import type { Result } from "../domain/result.js";

/**
 * The three things a run does, as the scheduler sees them.
 *
 * A step runner is the seam the scheduler is tested at: the pipeline knows the
 * *order* (plan, then rounds, then the report), the budget and the retries, and
 * a runner knows how one step happens — its events, its artifact, its cost. That
 * split is what lets the whole pipeline run in a test without a socket, a model
 * or a wait: a fake runner answers with an outcome and the scheduler's decisions
 * are the only thing left to observe.
 *
 * Every result carries what the scheduler needs to decide the next move and
 * nothing it would have to re-read a log to find:
 *
 * - `outcome` and `code` — did this step work, and if not, why (retry class).
 * - `attempts` — which attempt just ended, so `step.retried` can name the next.
 * - `degrade` — the one event the runner is not allowed to append itself, because
 *   `run.degraded` is a fact about the run and the scheduler is the run.
 */

export interface StepCall {
  readonly stepId: string;
  readonly outcome: StepOutcome;
  /** Present exactly when the outcome is `failed`. */
  readonly code: AppErrorCode | null;
  readonly attempts: number;
  /** What the step gave up, for the scheduler to record. `null` when nothing. */
  readonly degrade: RunDegradedPayload | null;
}

export interface PlanCallResult extends StepCall {
  /** What the first round should search. Empty when the step failed. */
  readonly queries: readonly string[];
  /** The report's sections, as the plan asked for them. Empty without a plan. */
  readonly outline: readonly string[];
  readonly source: "plan" | "rewriter";
  /** The digest of the plan artifact: the first round's upstream link. */
  readonly outputHash: string | null;
}

export interface RetrieveCallResult extends StepCall {
  /** The passages this round kept, as items a corroboration count can be taken of. */
  readonly evidence: readonly { readonly documentId: string }[];
}

export interface SynthesizeCallResult extends StepCall {
  /** Whether a report artifact was produced. `false` is what makes a run `failed`. */
  readonly hasReport: boolean;
}

export interface PlanCallInput {
  readonly runId: string;
  readonly question: string;
  readonly signal?: AbortSignal | undefined;
}

export interface RetrieveCallInput {
  readonly runId: string;
  readonly round: number;
  /** The plan's queries, or the ones a budget decision left of them. */
  readonly queries: readonly string[];
  /** The plan artifact's digest. */
  readonly upstreamHash: string;
  readonly signal?: AbortSignal | undefined;
}

export interface SynthesizeCallInput {
  readonly runId: string;
  /** How many rounds ran: the report's metadata says so (ADR-0013). */
  readonly round: number;
  readonly outline: readonly string[];
  readonly upstreamHash: string;
  /**
   * Whether the reserve can pay for a model call. The scheduler decides it
   * (`decideBudget`), because the ledger is the scheduler's; `false` means the
   * product is the checklist draft, not a failure (ADR-0013).
   */
  readonly affordable: boolean;
  readonly signal?: AbortSignal | undefined;
}

export interface PipelineSteps {
  plan(input: PlanCallInput): Promise<Result<PlanCallResult, AppError>>;
  retrieve(input: RetrieveCallInput): Promise<Result<RetrieveCallResult, AppError>>;
  synthesize(input: SynthesizeCallInput): Promise<Result<SynthesizeCallResult, AppError>>;
}
