import { appError } from "../domain/errors.js";
import type { AppError, AppErrorCode } from "../domain/errors.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { RunEvent } from "../domain/run-event.js";
import { stepEndedEventId, stepReopenedEventId, stepRetriedEventId } from "../domain/step-key.js";
import { isTerminalStatus } from "../domain/status.js";
import type { RunStatus } from "../domain/status.js";
import type { Clock } from "../ports/clock.js";
import type { RunStore } from "../ports/run-store.js";
import type { StepOutputStore } from "../ports/step-output-store.js";

import { retryClassOf } from "./retry.js";

/**
 * Continue a run from the log it already has.
 *
 * Resuming is not restarting. The pipeline is fixed (ADR-0006), so the same
 * sequence runs again, and what makes it free is that each Step runner
 * short-circuits when its work is already in the log *and* its product is in the
 * output table. This module is the part a runner cannot do for itself: it is the
 * only reader that knows whether the process which held an in-flight attempt is
 * gone, so it is the only one allowed to call that attempt over (ADR-0007).
 *
 * Its three verdicts, in the order they are decided:
 *
 * 1. a finished run is a fact, and is answered with — never rewritten;
 * 2. a log that moved inside `staleAfterMs` may still have a process behind it,
 *    so `E_STORE_BUSY` rather than two writers;
 * 3. otherwise each step is repaired into a state the pipeline can carry on
 *    from: an in-flight attempt is closed and retried, a failed one is retried,
 *    a finished one whose product is missing is reopened, a finished one whose
 *    product is there is left alone and produces no event at all.
 */

/**
 * How long a run's log may stand still before it is taken to have no process
 * behind it. Three times the heartbeat interval: a process that misses two beats
 * and lands the third is still alive, and a resume that guessed early would be
 * the second writer this threshold exists to prevent.
 */
export const DEFAULT_STALE_AFTER_MS = 30_000;

export interface ResumeDeps {
  readonly runs: RunStore;
  readonly outputs: StepOutputStore;
  readonly clock: Clock;
  /** Overridable for the same reason a retry policy is: a test's clock is fake. */
  readonly staleAfterMs?: number;
}

export type ResumeVerdict =
  /** Nothing to do: the run already ended, and its status is the answer. */
  | { readonly kind: "finished"; readonly runId: string; readonly status: RunStatus }
  /** Repaired, not yet run: the caller drives the pipeline from here. */
  | {
      readonly kind: "resume";
      readonly runId: string;
      /** Steps whose in-flight attempt was closed and retried. */
      readonly reclaimed: readonly string[];
      /** Steps reopened because the log had their output and the table did not. */
      readonly reopened: readonly string[];
    };

export interface ResumeInput {
  readonly runId: string;
}

export function resumeRun(deps: ResumeDeps, input: ResumeInput): Result<ResumeVerdict, AppError> {
  const snapshot = deps.runs.getRun(input.runId);
  if (!snapshot.ok) {
    return snapshot;
  }

  const { run, steps } = snapshot.value;
  if (isTerminalStatus(run.status)) {
    // Answering with the status, not `E_STORE_CONFLICT`: a script that resumes a
    // run twice gets the run's own verdict the second time, from the same table
    // the first resume exit-coded with (ADR-0012).
    return ok({ kind: "finished", runId: run.id, status: run.status });
  }

  const events = deps.runs.listEvents(run.id);
  if (!events.ok) {
    return events;
  }

  // A queued run has never had an owner, so there is nothing to be alive: a
  // process that created it and stopped is not a process holding it.
  if (run.status === "running") {
    const alive = livenessOf(deps, run.id, run.createdAt, events.value);
    if (!alive.ok) {
      return alive;
    }
  }

  const reclaimed: string[] = [];
  const reopened: string[] = [];

  for (const step of steps) {
    if (step.status === "running") {
      // The attempt's process is gone, so it owes a verdict and never gave one.
      // `E_INTERNAL` because it is our own failure: nothing the provider or the
      // web said ended this attempt, the process holding it stopped.
      const closed = deps.runs.appendEvent(run.id, {
        eventId: stepEndedEventId(run.id, step.id, step.attempts),
        at: deps.clock.now(),
        payload: {
          type: "step.ended",
          stepId: step.id,
          outcome: "failed",
          code: "E_INTERNAL",
          attempts: step.attempts,
          detail: "the attempt's process stopped before it answered; the resumer closed it",
        },
      });
      if (!closed.ok) {
        return closed;
      }

      reclaimed.push(step.id);
    }

    if (step.status === "running" || step.status === "failed") {
      // A dead attempt is not the model's wrong answer, so it is not semantic:
      // the closest class for "nothing came back" is transport, and the delay is
      // zero because the wait already happened — the process was gone for it.
      const cause = step.status === "running" ? "E_INTERNAL" : failureCodeOf(events.value, step.id);
      const retried = deps.runs.appendEvent(run.id, {
        eventId: stepRetriedEventId(run.id, step.id, step.attempts + 1),
        at: deps.clock.now(),
        payload: {
          type: "step.retried",
          stepId: step.id,
          attempt: step.attempts + 1,
          retryClass: retryClassOf(cause) ?? "transport",
          delayMs: 0,
          cause,
        },
      });
      if (!retried.ok) {
        return retried;
      }

      continue;
    }

    // A step that never started has no product to check: the pipeline will run it,
    // and a reopen would need an attempt whose product went missing — which is
    // precisely what a pending step does not have.
    if (step.status === "pending") {
      continue;
    }

    // A finished step is only finished if its product is still there. The event
    // is not evidence enough: an output row that went missing would otherwise be
    // reported as a completed step with nothing in it (ADR-0017).
    const stored = deps.outputs.get(run.id, step.id);
    if (stored.ok) {
      continue;
    }
    if (stored.error.code !== "E_STORE_NOT_FOUND") {
      return stored;
    }

    const open = deps.runs.appendEvent(run.id, {
      eventId: stepReopenedEventId(run.id, step.id, step.attempts + 1),
      at: deps.clock.now(),
      payload: {
        type: "step.reopened",
        stepId: step.id,
        attempt: step.attempts + 1,
        cause: "output_missing",
      },
    });
    if (!open.ok) {
      return open;
    }

    reopened.push(step.id);
  }

  return ok({ kind: "resume", runId: run.id, reclaimed, reopened });
}

/**
 * Whether the run may be resumed, by the only fact that can say: how long its log
 * has stood still.
 *
 * Every event is a sign of life, and a heartbeat exists to be one during the long
 * stretches where a step has nothing to say — a fetch waiting on a slow host. So
 * the newest event of any kind is the timestamp, and `run.heartbeat` is a fact of
 * that shape rather than a special case.
 */
function livenessOf(
  deps: ResumeDeps,
  runId: string,
  createdAt: number,
  events: readonly RunEvent[],
): Result<null, AppError> {
  const staleAfterMs = deps.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const lastFactAt = events.reduce((newest, event) => Math.max(newest, event.at), createdAt);
  const quietMs = deps.clock.now() - lastFactAt;

  if (quietMs < staleAfterMs) {
    return err(
      appError(
        "E_STORE_BUSY",
        `run ${runId} moved ${String(quietMs)}ms ago; a process may still own it (stale after ${String(staleAfterMs)}ms)`,
        {
          runId,
          reason: "run_alive",
          quietMs: String(quietMs),
          staleAfterMs: String(staleAfterMs),
        },
      ),
    );
  }

  return ok(null);
}

/** The code the step's last attempt ended with: the reason the retry is owed. */
function failureCodeOf(events: readonly RunEvent[], stepId: string): AppErrorCode {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const payload = events[index]?.payload;
    if (payload?.type === "step.ended" && payload.stepId === stepId) {
      return payload.code ?? "E_INTERNAL";
    }
  }

  return "E_INTERNAL";
}
