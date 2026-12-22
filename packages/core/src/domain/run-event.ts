import { appError } from "./errors.js";
import type { AppError } from "./errors.js";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";
import type { Run, Step } from "./run.js";
import { canTransition } from "./status.js";
import type { RunStatus, StepStatus } from "./status.js";

/**
 * A Run Event is one immutable fact about a Run. The log is the only source of
 * truth; the Run you read back is a projection of it, never a separate record
 * that could drift.
 */
export const RUN_EVENT_TYPES = ["run.created", "run.status", "step.created", "step.status"] as const;

export type RunEventType = (typeof RUN_EVENT_TYPES)[number];

export type RunEventPayload =
  | { readonly type: "run.created"; readonly run: Run }
  | { readonly type: "run.status"; readonly status: RunStatus }
  | { readonly type: "step.created"; readonly step: Step }
  | {
      readonly type: "step.status";
      readonly stepId: string;
      readonly status: StepStatus;
      readonly attempts: number;
    };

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

  return ok({ run: current.run, steps: [...current.steps, step], lastSeq: event.seq });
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

  return ok({
    run: current.run,
    steps: current.steps.map((candidate) => (candidate.id === stepId ? moved : candidate)),
    lastSeq: event.seq,
  });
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

      return ok({ run: payload.run, steps: [], lastSeq: event.seq });
    }

    case "run.status": {
      if (current === null) {
        return err(notFound(event.runId));
      }

      if (!canTransition("run", current.run.status, payload.status)) {
        return err(illegalRunEdge(event, current.run.status, payload.status));
      }

      return ok({
        run: { ...current.run, status: payload.status },
        steps: current.steps,
        lastSeq: event.seq,
      });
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
  }
}
