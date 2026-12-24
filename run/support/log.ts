import type { RunEvent } from "../../packages/core/src/domain/run-event.js";

/**
 * Reading the log the way an operator reads it: a handful of projections, so a
 * case says "these steps ended, in this order" rather than reproducing the event
 * shape a fixture happened to have.
 */

export interface Retried {
  readonly stepId: string;
  readonly retryClass: string;
  readonly delayMs: number;
  readonly cause: string;
}

export interface Ended {
  readonly stepId: string;
  readonly outcome: string;
  readonly attempts: number;
  readonly code: string | null;
}

export function endedEvents(events: readonly RunEvent[]): Ended[] {
  return events.flatMap((event) => {
    const payload = event.payload;
    if (payload.type !== "step.ended") {
      return [];
    }

    return [
      {
        stepId: payload.stepId,
        outcome: payload.outcome,
        attempts: payload.attempts,
        code: payload.code ?? null,
      },
    ];
  });
}

/** `plan:succeeded`, `retrieve-r1:succeeded` — the log in one line per step. */
export function endedSteps(events: readonly RunEvent[]): string[] {
  return endedEvents(events).map((ended) => `${ended.stepId}:${ended.outcome}`);
}

export function retriedEvents(events: readonly RunEvent[]): Retried[] {
  return events.flatMap((event) => {
    const payload = event.payload;
    if (payload.type !== "step.retried") {
      return [];
    }

    return [
      {
        stepId: payload.stepId,
        retryClass: payload.retryClass,
        delayMs: payload.delayMs,
        cause: payload.cause,
      },
    ];
  });
}

/** The reasons a run disclosed, in the order it disclosed them. */
export function degradedReasons(events: readonly RunEvent[]): string[] {
  return events.flatMap((event) => {
    const payload = event.payload;

    return payload.type === "run.degraded" ? [payload.reason] : [];
  });
}
