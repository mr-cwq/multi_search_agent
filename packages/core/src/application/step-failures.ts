import type { AppErrorCode } from "../domain/errors.js";
import type { Step, StepKind } from "../domain/run.js";
import type { RunEvent } from "../domain/run-event.js";

/**
 * One failed step, as an operator needs it: which step, how many attempts it took,
 * when the first of them failed, and why (S4-08).
 *
 * The first failure is the one that matters. A step that failed on attempt 1 and
 * again on attempt 3 failed first at attempt 1, and that is the moment to look for
 * in the log — the later ones are the retries, not the event.
 */
export interface StepFailure {
  readonly stepId: string;
  readonly kind: StepKind;
  readonly attempts: number;
  /** When the first attempt of this step ended as failed, in epoch milliseconds. */
  readonly at: number;
  /** The code the first failure ended with, when the log recorded one. */
  readonly code?: AppErrorCode | undefined;
  /** What the step said it could not do, verbatim: masking is the printer's job. */
  readonly detail?: string | undefined;
}

/**
 * The failures of a run's steps, in the order the steps were created.
 *
 * A step is failed when the projection says so; the sentence about *when* and *why*
 * is read from the log rather than from the projection, because the projection
 * keeps the latest attempt's numbers and the operator needs the first one's.
 */
export function failuresOf(steps: readonly Step[], events: readonly RunEvent[]): readonly StepFailure[] {
  return steps.filter((step) => step.status === "failed").map((step) => failureOf(step, events));
}

function failureOf(step: Step, events: readonly RunEvent[]): StepFailure {
  for (const event of events) {
    const payload = event.payload;
    if (payload.type === "step.ended" && payload.stepId === step.id && payload.outcome === "failed") {
      return {
        stepId: step.id,
        kind: step.kind,
        // The projection's count is the log's count: both fold the same events.
        attempts: step.attempts > 0 ? step.attempts : payload.attempts,
        at: event.at,
        code: payload.code,
        detail: payload.detail,
      };
    }
  }

  // A step can be marked failed without an attempt ending (a store failure, a
  // cancel before the runner wrote anything): the status row is the only timestamp
  // left, and the step's creation is the last resort.
  const marked = events.find(
    (event) => event.payload.type === "step.status" && event.payload.stepId === step.id && event.payload.status === "failed",
  );

  return {
    stepId: step.id,
    kind: step.kind,
    attempts: step.attempts,
    at: marked?.at ?? step.createdAt,
  };
}
