export const RUN_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "degraded",
  "failed",
  "cancelled",
] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];

export const STEP_STATUSES = ["pending", "running", "succeeded", "failed", "skipped"] as const;

export type StepStatus = (typeof STEP_STATUSES)[number];

/**
 * One table per machine. Illegal edges are the empty arrays, so the only way
 * to move a status is to go through `canTransition` — there is no second
 * switch statement to drift out of sync.
 */
export const RUN_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  queued: ["running", "cancelled"],
  running: ["succeeded", "degraded", "failed", "cancelled"],
  succeeded: [],
  degraded: [],
  failed: [],
  cancelled: [],
};

/**
 * `failed: ["pending"]` is the one exception in this file, and it is ADR-0007's:
 * `failed` is the end of an *attempt*, not of the step, so a step that failed
 * may wait for another attempt. Nothing else rewinds: `succeeded` and `skipped`
 * stay terminal, and no status may go back to running from a finished one.
 *
 * `running → skipped` exists because a round can only learn that it produced
 * nothing by running: a first round is entered expecting to fetch, and every one
 * of its candidates may be skipped instead (ADR-0012 makes that `skipped`, not
 * `failed`). The `pending → skipped` edge that was there first covers the round a
 * budget decision declined to start at all.
 */
export const STEP_TRANSITIONS: Readonly<Record<StepStatus, readonly StepStatus[]>> = {
  pending: ["running", "skipped"],
  running: ["succeeded", "failed", "skipped"],
  succeeded: [],
  failed: ["pending"],
  skipped: [],
};

/**
 * The statuses `step.reopened` may open again — deliberately *not* edges in
 * `STEP_TRANSITIONS`.
 *
 * A reopen is not a state a step moves through; it is the repair of a product
 * the log claims and the output table does not have (ADR-0017). Keeping it out
 * of the table is what keeps `step.status` from ever rewinding a finished step:
 * the only event that can go back to `pending` from a finished status is the one
 * whose participant states why, and a `step.status` cannot say it.
 */
export const STEP_REOPENABLE: readonly StepStatus[] = ["succeeded", "skipped"];

export function canTransition(kind: "run", from: RunStatus, to: RunStatus): boolean;
export function canTransition(kind: "step", from: StepStatus, to: StepStatus): boolean;
export function canTransition(kind: "run" | "step", from: string, to: string): boolean {
  const table: Readonly<Record<string, readonly string[]>> =
    kind === "run" ? RUN_TRANSITIONS : STEP_TRANSITIONS;
  const allowed = table[from];

  return allowed !== undefined && allowed.includes(to);
}

/**
 * The statuses a run never leaves. Derived from the transition table rather than
 * listed again, so "terminal" cannot mean something different in two files.
 */
export function isTerminalStatus(status: RunStatus): boolean {
  return RUN_TRANSITIONS[status].length === 0;
}

