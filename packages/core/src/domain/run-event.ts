import { appError } from "./errors.js";
import type { AppError, AppErrorCode, AppErrorDetails } from "./errors.js";
import type { ReportStats } from "./claim.js";
import { isCounterName, isFamilyName } from "./metrics.js";
import type { CounterSample, HistogramSample } from "./metrics.js";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";
import type { Run, Step } from "./run.js";
import { canTransition, STEP_REOPENABLE } from "./status.js";
import type { RunStatus, StepStatus } from "./status.js";
import type { Usage } from "./usage.js";

/**
 * A Run Event is one immutable fact about a Run. The log is the only source of
 * truth; the Run you read back is a projection of it, never a separate record
 * that could drift.
 *
 * The vocabulary is deliberately small and split by what a fact is *about*: a
 * status change says where something stands, `step.ended` says how one attempt
 * went and what it cost, `step.retried` says an attempt was given up (it failed),
 * `step.reopened` says an attempt stands but its product is gone, and
 * `run.degraded` / `run.heartbeat` say what happened to the run while it lived.
 * Nothing is recorded twice — a cost the events already carry is never also a
 * field on the projection.
 */
export const RUN_EVENT_TYPES = [
  "run.created",
  "run.status",
  "step.created",
  "step.status",
  "step.ended",
  "step.retried",
  "step.reopened",
  "run.degraded",
  "run.heartbeat",
  "run.metrics",
] as const;

export type RunEventType = (typeof RUN_EVENT_TYPES)[number];

/** How an attempt can finish. `failed` is an attempt's end, not the step's. */
export const STEP_OUTCOMES = ["succeeded", "failed", "skipped"] as const;

export type StepOutcome = (typeof STEP_OUTCOMES)[number];

/**
 * Which failures are worth another attempt. A policy failure (a page that is
 * too large, a host that blocks us) and a spent budget are decisions, not
 * accidents: retrying them would spend money to be told the same thing twice.
 */
export const RETRY_CLASSES = ["transport", "semantic"] as const;

export type RetryClass = (typeof RETRY_CLASSES)[number];

export interface RunCreatedPayload {
  readonly type: "run.created";
  readonly run: Run;
}

export interface RunStatusPayload {
  readonly type: "run.status";
  readonly status: RunStatus;
}

export interface StepCreatedPayload {
  readonly type: "step.created";
  readonly step: Step;
}

export interface StepStatusPayload {
  readonly type: "step.status";
  readonly stepId: string;
  readonly status: StepStatus;
  readonly attempts: number;
}

export interface StepEndedPayload {
  readonly type: "step.ended";
  readonly stepId: string;
  readonly outcome: StepOutcome;
  /**
   * Present exactly when the attempt failed: the reason it did. The `| undefined`
   * is not decoration — `exactOptionalPropertyTypes` distinguishes "no key" from
   * "key set to undefined", and the contract has to be able to say both.
   */
  readonly code?: AppErrorCode | undefined;
  readonly attempts: number;
  /** What the call cost, when the attempt cost anything. */
  readonly usage?: Usage | undefined;
  /** Points into `step_outputs`; the payload itself never rides in the log. */
  readonly outputHash?: string | undefined;
  /** Which price list the micro dollars were computed from. */
  readonly pricingVersion?: string | undefined;
  /**
   * The sentence a reader needs and a fold does not: what the step did *not* do.
   * A round whose every candidate was skipped is `skipped`, which is a terminal
   * state like any other, so the reason it produced nothing has to live here or
   * live nowhere (ADR-0012).
   */
  readonly detail?: string | undefined;
  /**
   * What the support gate counted, carried whole rather than folded into the
   * artifact. A dashboard wants claim and refusal counts without fetching an
   * output, and the artifact keeps the same numbers so the two cannot disagree
   * about one judgement (ADR-0021).
   */
  readonly stats?: ReportStats | undefined;
}

export interface StepRetriedPayload {
  readonly type: "step.retried";
  readonly stepId: string;
  /** The attempt that is about to run: always one more than the one that failed. */
  readonly attempt: number;
  readonly retryClass: RetryClass;
  readonly delayMs: number;
  /** The failure that caused the retry, as the code the attempt ended with. */
  readonly cause: string;
}

/**
 * A finished step whose product is not in the output table, opened again.
 *
 * Distinct from `step.retried` because it is a different fact: a retry says an
 * attempt failed, a reopen says an attempt succeeded and what it produced is
 * gone (ADR-0017). Folding them would make "how often did the store lose an
 * output" unanswerable, and that is the number this event exists to report.
 */
/**
 * Why a finished step is open again. A closed list for the same reason the retry
 * classes are: the cause is counted, and a label fed from free text grows a series
 * per spelling. One value today — the log claimed a product the table does not
 * have (ADR-0017) — and a second one would be a reviewed change, not a typo.
 */
export const STEP_REOPEN_CAUSES = ["output_missing"] as const;

export type StepReopenCause = (typeof STEP_REOPEN_CAUSES)[number];

export interface StepReopenedPayload {
  readonly type: "step.reopened";
  readonly stepId: string;
  /** The attempt about to run: always one more than the one whose product is missing. */
  readonly attempt: number;
  /** Why the step is open again. A code, not a sentence, so it can be counted. */
  readonly cause: StepReopenCause;
}

/**
 * The closed list of ways a run may shrink what it promised. Every one of these
 * is a decision written in an ADR, not a free-text apology: an operator can
 * count them, and a report can explain the run's shape from them alone.
 */
export const DEGRADE_REASONS = [
  /** The budget did not stretch to another round (ADR-0009). */
  "budget_no_new_round",
  /** The budget halved the queries this round may send (ADR-0009). */
  "budget_query_halved",
  /** Planning failed, so the deterministic rewriter stood in (ADR-0011). */
  "plan_degraded",
  /** A round failed; the run continues on the evidence it already has. */
  "round_failed",
  /** The evidence passed the report budget and was cut (ADR-0013). */
  "evidence_truncated",
  /** Not even the reserve could pay for synthesis, so the draft is a list (ADR-0013). */
  "no_budget_for_synthesis",
  /** The report cost more than its reserve; the difference is in the ledger (ADR-0013). */
  "budget_overrun",
  /**
   * The gate refused more than 30% of the draft and the run could not, or did not
   * again, recover it: the report is thinner than the run's reading (ADR-0022).
   */
  "unsupported_unrecovered",
] as const;

export type DegradeReason = (typeof DEGRADE_REASONS)[number];

export interface RunDegradedPayload {
  readonly type: "run.degraded";
  readonly reason: DegradeReason;
  readonly atRound: number;
  /** The human sentence: what exactly was given up. Never used for control flow. */
  readonly detail: string;
}

export interface RunHeartbeatPayload {
  readonly type: "run.heartbeat";
  /** Mirrors the event's own `at`: one clock per fact. */
  readonly at: number;
}

/**
 * The Run's own ledger, written once, immediately before it says how it ended.
 *
 * This is the tenth event type and the only one written for the metrics' sake:
 * a count can always be re-derived from the events, but a duration cannot — the
 * log knows when things happened, not how long the process was busy — so the one
 * process that ran the Run reports what it saw instead of letting a reader guess
 * (ADR-0023). Idempotent by construction: at most one per Run, and the second is
 * a conflict rather than a second opinion.
 */
export interface RunMetricsPayload {
  readonly type: "run.metrics";
  readonly counters: readonly CounterSample[];
  readonly histograms: readonly HistogramSample[];
}

export type RunEventPayload =
  | RunCreatedPayload
  | RunStatusPayload
  | StepCreatedPayload
  | StepStatusPayload
  | StepEndedPayload
  | StepRetriedPayload
  | StepReopenedPayload
  | RunDegradedPayload
  | RunHeartbeatPayload
  | RunMetricsPayload;

/** What a caller hands the store. `seq` and `runId` are the store's to assign. */
export interface RunEventDraft {
  /** Idempotency key: replaying a draft must not append a second event. */
  readonly eventId: string;
  readonly at: number;
  readonly payload: RunEventPayload;
}

export interface RunEvent extends RunEventDraft {
  readonly runId: string;
  /** Dense, 1-based, per run: the created event is 1. */
  readonly seq: number;
}

/** The state a run's log folds into. `steps` is just the steps of that run. */
export interface RunSnapshot {
  readonly run: Run;
  readonly steps: readonly Step[];
  /**
   * Whether the log already carries the Run's own ledger. A marker rather than a
   * payload: what a `run.metrics` said is a fact in the log, and copying it into
   * the projection would be a second answer to the same question.
   */
  readonly metricsReported: boolean;
  readonly lastSeq: number;
}

function notFound(runId: string): AppError {
  return appError("E_STORE_NOT_FOUND", `run ${runId} has no events`, { runId });
}

function conflict(runId: string, eventId: string, message: string): AppError {
  return appError("E_STORE_CONFLICT", message, { runId, eventId });
}

function illegalRunEdge(event: RunEvent, from: RunStatus, to: RunStatus): AppError {
  return conflict(
    event.runId,
    event.eventId,
    `run ${event.runId} cannot go from ${from} to ${to}`,
  );
}

function illegalStepEdge(event: RunEvent, stepId: string, from: StepStatus, to: StepStatus): AppError {
  return conflict(
    event.runId,
    event.eventId,
    `step ${stepId} cannot go from ${from} to ${to}`,
  );
}

function invalidValue(message: string, details: AppErrorDetails): AppError {
  return appError("E_INPUT_INVALID_VALUE", message, details);
}

/**
 * The snapshot after one fact: the cursor always moves, and whatever the event
 * does not change is carried forward. One place, so a new marker cannot be
 * dropped by eight copies of the same object literal.
 */
function advanced(
  current: RunSnapshot,
  event: RunEvent,
  change: { readonly run?: Run; readonly steps?: readonly Step[]; readonly metricsReported?: boolean } = {},
): RunSnapshot {
  return {
    run: change.run ?? current.run,
    steps: change.steps ?? current.steps,
    metricsReported: change.metricsReported ?? current.metricsReported,
    lastSeq: event.seq,
  };
}

function addStep(current: RunSnapshot, event: RunEvent, step: Step): Result<RunSnapshot, AppError> {
  if (step.runId !== current.run.id) {
    return err(
      appError("E_INPUT_INVALID_VALUE", `step ${step.id} belongs to ${step.runId}, not ${current.run.id}`, {
        runId: current.run.id,
        stepId: step.id,
      }),
    );
  }

  if (current.steps.some((existing) => existing.id === step.id)) {
    return err(conflict(event.runId, event.eventId, `step ${step.id} already exists in run ${current.run.id}`));
  }

  return ok(advanced(current, event, { steps: [...current.steps, step] }));
}

function moveStep(
  current: RunSnapshot,
  event: RunEvent,
  stepId: string,
  status: StepStatus,
  attempts: number,
): Result<RunSnapshot, AppError> {
  const step = current.steps.find((candidate) => candidate.id === stepId);
  if (step === undefined) {
    return err(
      appError("E_STORE_NOT_FOUND", `step ${stepId} is not part of run ${current.run.id}`, {
        runId: current.run.id,
        stepId,
      }),
    );
  }

  if (!canTransition("step", step.status, status)) {
    return err(illegalStepEdge(event, stepId, step.status, status));
  }

  const moved: Step = { ...step, status, attempts };

  return ok(
    advanced(current, event, {
      steps: current.steps.map((candidate) => (candidate.id === stepId ? moved : candidate)),
    }),
  );
}

/**
 * The single definition of "what the log means". Both the memory and the
 * SQLite store fold through this function, so a status edge cannot be legal in
 * one adapter and illegal in the other.
 */
export function projectEvent(
  current: RunSnapshot | null,
  event: RunEvent,
): Result<RunSnapshot, AppError> {
  const { payload } = event;

  switch (payload.type) {
    case "run.created": {
      if (current !== null) {
        return err(
          conflict(event.runId, event.eventId, `run ${event.runId} already has a created event`),
        );
      }

      return ok({ run: payload.run, steps: [], metricsReported: false, lastSeq: event.seq });
    }

    case "run.status": {
      if (current === null) {
        return err(notFound(event.runId));
      }

      if (!canTransition("run", current.run.status, payload.status)) {
        return err(illegalRunEdge(event, current.run.status, payload.status));
      }

      return ok(advanced(current, event, { run: { ...current.run, status: payload.status } }));
    }

    case "step.created": {
      if (current === null) {
        return err(notFound(event.runId));
      }

      return addStep(current, event, payload.step);
    }

    case "step.status": {
      if (current === null) {
        return err(notFound(event.runId));
      }

      return moveStep(current, event, payload.stepId, payload.status, payload.attempts);
    }

    case "step.ended": {
      if (current === null) {
        return err(notFound(event.runId));
      }

      return endStep(current, event, payload);
    }

    case "step.retried": {
      if (current === null) {
        return err(notFound(event.runId));
      }

      return retryStep(current, event, payload);
    }

    case "step.reopened": {
      if (current === null) {
        return err(notFound(event.runId));
      }

      return reopenStep(current, event, payload);
    }

    case "run.degraded": {
      if (current === null) {
        return err(notFound(event.runId));
      }

      return degradeRun(current, event, payload);
    }

    case "run.heartbeat": {
      if (current === null) {
        return err(notFound(event.runId));
      }

      return noteHeartbeat(current, event, payload);
    }

    case "run.metrics": {
      if (current === null) {
        return err(notFound(event.runId));
      }

      return recordMetrics(current, event, payload);
    }

    default: {
      // Unreachable through the typed port, but reachable if a log from a newer
      // build is ever folded (a rollback deploy, a resume that rebuilds state
      // from `listEvents`). The `never` keeps the compiler in charge: a new
      // payload type without a case here does not build.
      const unhandled: never = payload;

      return err(
        invalidValue(`run ${event.runId} has an event this build cannot read`, {
          runId: event.runId,
          payload: JSON.stringify(unhandled),
        }),
      );
    }
  }
}

/** The end of one attempt: its outcome is where the step now stands. */
function endStep(
  current: RunSnapshot,
  event: RunEvent,
  payload: StepEndedPayload,
): Result<RunSnapshot, AppError> {
  // A failure without a reason, or a success carrying one, is a log that cannot
  // be read back into an answer: refuse it instead of storing it.
  if (payload.code !== undefined && payload.outcome !== "failed") {
    return err(
      invalidValue(
        `step ${payload.stepId} ended ${payload.outcome} but carries the code ${payload.code}`,
        { runId: event.runId, stepId: payload.stepId },
      ),
    );
  }

  if (payload.code === undefined && payload.outcome === "failed") {
    return err(
      invalidValue(`step ${payload.stepId} ended failed without saying why`, {
        runId: event.runId,
        stepId: payload.stepId,
      }),
    );
  }

  if (!Number.isInteger(payload.attempts) || payload.attempts < 1) {
    return err(
      invalidValue(
        `step ${payload.stepId} ended on attempt ${String(payload.attempts)}, which nobody ran`,
        { runId: event.runId, stepId: payload.stepId },
      ),
    );
  }

  if (payload.stats !== undefined && !plausibleStats(payload.stats)) {
    return err(
      invalidValue(
        `step ${payload.stepId} ended carrying statistics that do not add up`,
        { runId: event.runId, stepId: payload.stepId, stats: JSON.stringify(payload.stats) },
      ),
    );
  }

  // The end is the move: exactly one of `step.status` and `step.ended` may
  // finish an attempt, and the transition table is what enforces that.
  return moveStep(current, event, payload.stepId, payload.outcome, payload.attempts);
}

/**
 * Whether a `step.ended`'s statistics can be read back into the numbers they
 * claim to be: whole counts, a ratio that is one, and a breakdown that adds up
 * to the total it breaks down. The last rule is the one worth enforcing — two
 * numbers that disagree about one judgement are worse than none.
 */
function plausibleStats(stats: ReportStats): boolean {
  const counts = [stats.claimsTotal, stats.unsupportedTotal, ...Object.values(stats.byReason)];
  if (!counts.every((count) => Number.isInteger(count) && count >= 0)) {
    return false;
  }

  const summed = Object.values(stats.byReason).reduce((total, count) => total + count, 0);

  return (
    summed === stats.unsupportedTotal &&
    Number.isFinite(stats.citationResolveRatio) &&
    stats.citationResolveRatio >= 0 &&
    stats.citationResolveRatio <= 1
  );
}

/** Giving up on an attempt: the only event that may rewind a step. */
function retryStep(
  current: RunSnapshot,
  event: RunEvent,
  payload: StepRetriedPayload,
): Result<RunSnapshot, AppError> {
  if (!RETRY_CLASSES.includes(payload.retryClass)) {
    const retried = RETRY_CLASSES.join("/");

    return err(
      invalidValue(
        `step ${payload.stepId} asks for a ${String(payload.retryClass)} retry, only ${retried} are retried`,
        { runId: event.runId, stepId: payload.stepId },
      ),
    );
  }

  if (!Number.isInteger(payload.delayMs) || payload.delayMs < 0) {
    return err(
      invalidValue(
        `step ${payload.stepId} asks to wait ${String(payload.delayMs)}ms before retrying`,
        { runId: event.runId, stepId: payload.stepId },
      ),
    );
  }

  if (payload.cause.trim() === "") {
    return err(
      invalidValue(`step ${payload.stepId} retried for no stated reason`, {
        runId: event.runId,
        stepId: payload.stepId,
      }),
    );
  }

  const step = current.steps.find((candidate) => candidate.id === payload.stepId);
  if (step === undefined) {
    return err(
      appError("E_STORE_NOT_FOUND", `step ${payload.stepId} is not part of run ${current.run.id}`, {
        runId: current.run.id,
        stepId: payload.stepId,
      }),
    );
  }

  // A retry continues a story: it may only ever be the attempt after the one
  // that failed, so the log cannot quietly lose an attempt.
  if (payload.attempt !== step.attempts + 1) {
    const next = step.attempts + 1;

    return err(
      invalidValue(
        `step ${payload.stepId} has run ${String(step.attempts)} attempt(s), so a retry is attempt ${String(next)}, not ${String(payload.attempt)}`,
        { runId: current.run.id, stepId: payload.stepId },
      ),
    );
  }

  return moveStep(current, event, payload.stepId, "pending", payload.attempt);
}

/**
 * The other event that may open a step again, and only for the reason in its
 * name: the attempt ended, the log says it produced something, and the output
 * table does not have it (ADR-0017).
 *
 * The domain cannot look at the side table, so what this fold enforces is
 * everything it *can*: a running run, a finished step, the next attempt number,
 * and a stated cause. The reader that writes this event is the one that has
 * checked the table — the same division as `step.retried`, where the retry
 * policy decides and the fold only records.
 */
function reopenStep(
  current: RunSnapshot,
  event: RunEvent,
  payload: StepReopenedPayload,
): Result<RunSnapshot, AppError> {
  if (!STEP_REOPEN_CAUSES.includes(payload.cause)) {
    const causes = STEP_REOPEN_CAUSES.join("/");

    return err(
      invalidValue(
        `step ${payload.stepId} reopened for ${String(payload.cause)}, only ${causes} is a reason`,
        { runId: event.runId, stepId: payload.stepId },
      ),
    );
  }

  const step = current.steps.find((candidate) => candidate.id === payload.stepId);
  if (step === undefined) {
    return err(
      appError("E_STORE_NOT_FOUND", `step ${payload.stepId} is not part of run ${current.run.id}`, {
        runId: current.run.id,
        stepId: payload.stepId,
      }),
    );
  }

  if (!STEP_REOPENABLE.includes(step.status)) {
    const openable = STEP_REOPENABLE.join("/");

    return err(
      conflict(
        event.runId,
        event.eventId,
        `step ${payload.stepId} is ${step.status}; only a ${openable} step whose output went missing can be reopened`,
      ),
    );
  }

  if (current.run.status !== "running") {
    return err(
      conflict(
        event.runId,
        event.eventId,
        `run ${current.run.id} is ${current.run.status}; only a running run can reopen a step`,
      ),
    );
  }

  if (payload.attempt !== step.attempts + 1) {
    const next = step.attempts + 1;

    return err(
      invalidValue(
        `step ${payload.stepId} has run ${String(step.attempts)} attempt(s), so a reopen is attempt ${String(next)}, not ${String(payload.attempt)}`,
        { runId: current.run.id, stepId: payload.stepId },
      ),
    );
  }

  // Not `moveStep`: `succeeded`/`skipped` are terminal in the table on purpose,
  // and `STEP_REOPENABLE` above is the one predicate that may go back. Two
  // questions, two answers — a `step.status` still cannot rewind a step.
  const reopened: Step = { ...step, status: "pending", attempts: payload.attempt };

  return ok(
    advanced(current, event, {
      steps: current.steps.map((candidate) => (candidate.id === payload.stepId ? reopened : candidate)),
    }),
  );
}
/**
 * What the run gave up, recorded while it is still working.
 */
function degradeRun(
  current: RunSnapshot,
  event: RunEvent,
  payload: RunDegradedPayload,
): Result<RunSnapshot, AppError> {
  if (!DEGRADE_REASONS.includes(payload.reason)) {
    return err(
      invalidValue(
        `run ${event.runId} degraded for an unknown reason "${String(payload.reason)}"`,
        { runId: event.runId },
      ),
    );
  }

  if (!Number.isInteger(payload.atRound) || payload.atRound < 0) {
    return err(
      invalidValue(
        `run ${event.runId} degraded at round ${String(payload.atRound)}, which is not a round`,
        { runId: event.runId },
      ),
    );
  }

  // A degrade is a decision taken while working. After the run has stopped
  // there is nothing left to shrink, and the note would only muddy the log.
  if (current.run.status !== "running") {
    return err(
      conflict(
        event.runId,
        event.eventId,
        `run ${event.runId} is ${current.run.status}; only a running run can degrade`,
      ),
    );
  }

  return ok(noteFact(current, event));
}

/** "I am still here": the only claim a heartbeat makes. */
function noteHeartbeat(
  current: RunSnapshot,
  event: RunEvent,
  payload: RunHeartbeatPayload,
): Result<RunSnapshot, AppError> {
  // Two timestamps that disagree would mean the liveness judgement has two
  // answers; the heartbeat's whole job is to give it exactly one.
  if (payload.at !== event.at) {
    return err(
      invalidValue(
        `heartbeat of run ${event.runId} says ${String(payload.at)} but was logged at ${String(event.at)}`,
        { runId: event.runId },
      ),
    );
  }

  return ok(noteFact(current, event));
}

/** A fact that moves nothing but the log's own cursor. */
function noteFact(current: RunSnapshot, event: RunEvent): RunSnapshot {
  return advanced(current, event);
}

/**
 * The Run's ledger: at most one, only while the Run is being worked on, and only
 * with family names the registry would have accepted at registration.
 *
 * The three refusals are three different mistakes. Two ledgers is a process that
 * could not tell it had already reported (a conflict: the log holds one answer
 * and the second would be a second opinion). A ledger on a run that is queued or
 * finished is a snapshot of a run that was not running (also a conflict). A name
 * or a bucket count that does not add up is a bug that reached the log, which is
 * what `E_INTERNAL` says everywhere else in this repository.
 */
function recordMetrics(
  current: RunSnapshot,
  event: RunEvent,
  payload: RunMetricsPayload,
): Result<RunSnapshot, AppError> {
  if (current.metricsReported) {
    return err(
      conflict(event.runId, event.eventId, `run ${event.runId} has already reported its ledger`),
    );
  }

  if (current.run.status !== "running") {
    return err(
      conflict(
        event.runId,
        event.eventId,
        `run ${event.runId} is ${current.run.status}; only a running run reports a ledger`,
      ),
    );
  }

  for (const sample of payload.counters) {
    // The same two rules `#register` applies, from the same constants: a total
    // named otherwise is a query waiting to be written wrong.
    if (!isCounterName(sample.family)) {
      return err(
        appError(
          "E_INTERNAL",
          `run ${event.runId} reported ${sample.family}, which is not a counter family the registry would register`,
          { runId: event.runId, family: sample.family },
        ),
      );
    }

    if (!Number.isFinite(sample.value) || sample.value < 0) {
      return err(
        invalidValue(
          `run ${event.runId} reported ${sample.family} as ${String(sample.value)}, which is not a total`,
          { runId: event.runId, family: sample.family },
        ),
      );
    }
  }

  for (const sample of payload.histograms) {
    if (!isFamilyName(sample.family)) {
      return err(
        appError(
          "E_INTERNAL",
          `run ${event.runId} reported ${sample.family}, which is not a family name the registry would register`,
          { runId: event.runId, family: sample.family },
        ),
      );
    }

    if (!plausibleHistogram(sample)) {
      return err(
        invalidValue(
          `run ${event.runId} reported ${sample.family} with buckets that do not add up`,
          { runId: event.runId, family: sample.family },
        ),
      );
    }
  }

  return ok(advanced(current, event, { metricsReported: true }));
}

/**
 * Whether a histogram series can be read back into the shape it claims: one
 * bound per bucket, bounds rising, counts cumulative and never above the count,
 * and the last bucket reaching the `+Inf` the exposition would have printed.
 */
function plausibleHistogram(sample: HistogramSample): boolean {
  const { bounds, bucketCounts, sum, count } = sample;

  if (bounds.length === 0 || bounds.length !== bucketCounts.length) {
    return false;
  }
  if (!Number.isInteger(count) || count < 0 || !Number.isFinite(sum) || sum < 0) {
    return false;
  }

  for (const [index, bound] of bounds.entries()) {
    if (!Number.isFinite(bound) || bound <= 0) {
      return false;
    }

    const previous = bounds[index - 1];
    if (previous !== undefined && bound <= previous) {
      return false;
    }

    const currentCount = bucketCounts[index];
    if (currentCount === undefined || !Number.isInteger(currentCount) || currentCount < 0) {
      return false;
    }

    const before = bucketCounts[index - 1];
    if (before !== undefined && currentCount < before) {
      return false;
    }

    if (currentCount > count) {
      return false;
    }
  }

  // The `+Inf` bucket is the count: a series whose widest bucket is short of it
  // has observations that landed nowhere.
  return bucketCounts[bucketCounts.length - 1] === count;
}


