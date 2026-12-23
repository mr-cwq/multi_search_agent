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
 */
export const STEP_TRANSITIONS: Readonly<Record<StepStatus, readonly StepStatus[]>> = {
  pending: ["running", "skipped"],
  running: ["succeeded", "failed"],
  succeeded: [],
  failed: ["pending"],
  skipped: [],
};

export function canTransition(kind: "run", from: RunStatus, to: RunStatus): boolean;
export function canTransition(kind: "step", from: StepStatus, to: StepStatus): boolean;
export function canTransition(kind: "run" | "step", from: string, to: string): boolean {
  const table: Readonly<Record<string, readonly string[]>> =
    kind === "run" ? RUN_TRANSITIONS : STEP_TRANSITIONS;
  const allowed = table[from];

  return allowed !== undefined && allowed.includes(to);
}

