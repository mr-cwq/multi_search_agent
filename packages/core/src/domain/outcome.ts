import type { RunDegradedPayload, RunEvent } from "./run-event.js";
import type { Step, StepKind } from "./run.js";
import type { RunStatus } from "./status.js";

/**
 * The one judgement of how a run ended (ADR-0012).
 *
 * Four lines, one place, no branches in the scheduler that could disagree:
 * a report with nothing given up is `succeeded`, a report with something given
 * up is `degraded`, no report at all is `failed`, and a run that was told to
 * stop is `cancelled` whatever else it managed.
 *
 * It takes the projection and the log rather than a pile of booleans, because
 * the two facts it needs are already in them: whether a report step finished
 * (a `synthesize` step that stands at `succeeded`) and whether anything was
 * given up (any `run.degraded` in the log). `degraded` is a *success*: the
 * deliverable exists and its metadata says what was narrowed.
 */

/** The kind that produces the run's product; a step of this kind succeeded means a report. */
export const REPORT_STEP_KIND: StepKind = "synthesize";

export function hasReport(steps: readonly Step[]): boolean {
  return steps.some((step) => step.kind === REPORT_STEP_KIND && step.status === "succeeded");
}

/** Every degrade the log recorded, in order — what the report's metadata has to disclose. */
export function degradesOf(events: readonly RunEvent[]): readonly RunDegradedPayload[] {
  return events.flatMap((event) => (event.payload.type === "run.degraded" ? [event.payload] : []));
}

export function outcomeOf(
  run: { readonly status: RunStatus },
  steps: readonly Step[],
  events: readonly RunEvent[],
): RunStatus {
  // A cancellation outranks everything: once it is in the log the run was stopped,
  // and what it had produced by then is history rather than a deliverable.
  if (run.status === "cancelled") {
    return "cancelled";
  }

  if (!hasReport(steps)) {
    return "failed";
  }

  return events.some((event) => event.payload.type === "run.degraded") ? "degraded" : "succeeded";
}

/** Where a terminal status stops: the exit code table of ADR-0012. */
export function exitCodeOfStatus(status: RunStatus): number {
  switch (status) {
    case "succeeded":
    case "degraded": {
      return 0;
    }
    case "cancelled": {
      return 4;
    }
    case "failed": {
      return 1;
    }
    default: {
      // queued and running are not end states; asking for their exit code is a
      // caller bug, and answering 0 would look like success.
      return 1;
    }
  }
}
