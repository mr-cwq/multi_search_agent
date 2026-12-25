import type { AppError, AppErrorCode } from "../domain/errors.js";
import type { ReportStats } from "../domain/claim.js";
import type { StepOutcome, RunDegradedPayload } from "../domain/run-event.js";
import type { Result } from "../domain/result.js";

/**
 * The four things a run does, as the scheduler sees them.
 *
 * A step runner is the seam the scheduler is tested at: the pipeline knows the
 * *order* (plan, then rounds, then the draft, then the gate), the budget and the
 * retries, and a runner knows how one step happens — its events, its artifact,
 * its cost. That split is what lets the whole pipeline run in a test without a
 * socket, a model or a wait: a fake runner answers with an outcome and the
 * scheduler's decisions are the only thing left to observe.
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
  /**
   * How long the provider asked to be left alone, when the failure carried a
   * `Retry-After`.
   *
   * The adapter parsed the header and the runner carried it up; the scheduler is
   * the only layer that decides whether waiting that long is worth an attempt.
   * Absent on every step that does not dial a provider that sends one, which is
   * why it is optional rather than null everywhere.
   */
  readonly retryAfterMs?: number | undefined;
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
  /**
   * Whether the step wrote a draft. Not "whether the run has a report": a draft is
   * what the model said, and only the gate decides what the system will stand
   * behind (ADR-0021). The scheduler reads this to know if there is anything to
   * verify, not to decide the run.
   */
  readonly hasReport: boolean;
  /**
   * The digest of the draft artifact, which is what the gate's identity is derived
   * from. `null` when nothing was written: there is then nothing to judge.
   */
  readonly outputHash: string | null;
}

export interface VerifyCallResult extends StepCall {
  /** Whether a report was published. `false` is what makes a run `failed`. */
  readonly hasReport: boolean;
  /**
   * What the gate counted, or `null` when it could not judge. The scheduler reads
   * it to decide whether the report it just published is thinner than
   * `RECOVERY_REFUSAL_PERCENT` allows, which is the only reason it would read again.
   */
  readonly stats: ReportStats | null;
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
  /**
   * Which pass at the report this is: 1 for the first draft, 2 for the revision a
   * run writes after the gate refused too much of the first (ADR-0022).
   */
  readonly pass: number;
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

export interface VerifyCallInput {
  readonly runId: string;
  /**
   * The digest of the draft this judgement is derived from — the synthesize
   * artifact's `outputHash`, which the scheduler takes from the step that just
   * answered. The gate's identity is the draft plus its own version, and the draft
   * is named by a digest rather than by a step id: a resumed run must judge the
   * same bytes, not whichever draft happens to sit under `synthesize` later.
   */
  readonly upstreamHash: string;
  /**
   * Which pass at the report is being judged, and the round it covers: a revision
   * is judged under its own step, so the first report is never rewritten.
   */
  readonly pass: number;
  readonly round: number;
  // No signal: the other three steps spend a socket or a model call, so a cancel
  // has to be able to reach them. The gate reads two artifacts from local stores
  // and writes one, so there is nothing to interrupt — whether to ask at all is
  // the scheduler's decision, and it makes it before calling.
}

export interface PipelineSteps {
  plan(input: PlanCallInput): Promise<Result<PlanCallResult, AppError>>;
  retrieve(input: RetrieveCallInput): Promise<Result<RetrieveCallResult, AppError>>;
  synthesize(input: SynthesizeCallInput): Promise<Result<SynthesizeCallResult, AppError>>;
  /**
   * The last thing a run does, and the only step whose success means "there is a
   * deliverable": it reads the draft back, checks every citation against the
   * evidence store and publishes what survives (ADR-0021).
   */
  verify(input: VerifyCallInput): Promise<Result<VerifyCallResult, AppError>>;
}
