import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import { ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import { isTerminalStatus } from "../domain/status.js";
import type { RunStatus } from "../domain/status.js";
import type { Clock } from "../ports/clock.js";
import type { RunStore } from "../ports/run-store.js";

export interface CancelRunDeps {
  readonly runs: RunStore;
  readonly clock: Clock;
}

export interface CancelRunInput {
  readonly runId: string;
  /** Where the cancel came from, kept in the error's details for the log. */
  readonly reason?: string;
}

/**
 * Stop a run: write the terminal status, and nothing else.
 *
 * **The write comes first, and that order is the point.** A process that aborts
 * its work before it records the verdict leaves a `running` row behind when the
 * abort wins the race against its own cleanup — a run that looks alive forever.
 * So the log learns `cancelled` here, synchronously, and only then does the
 * caller abort the signal that stops the work.
 *
 * **Cancelling is idempotent and never overwrites a verdict.** A second Ctrl-C
 * (or a cancel that arrives after the report landed) reads what the log already
 * says and returns it. When the terminal write itself loses a race — the run
 * finished while the operator was reaching for Ctrl-C — the store's conflict is
 * the answer, not a failure: the caller exits by the status that is already
 * there, which is what `Result<RunStatus>` carries.
 */
export function cancelRun(deps: CancelRunDeps, input: CancelRunInput): Result<RunStatus, AppError> {
  const snapshot = deps.runs.getRun(input.runId);
  if (!snapshot.ok) {
    return snapshot;
  }

  const current = snapshot.value.run.status;
  if (isTerminalStatus(current)) {
    return ok(current);
  }

  const written = deps.runs.appendEvent(input.runId, {
    eventId: `${input.runId}:run:cancelled`,
    at: deps.clock.now(),
    payload: { type: "run.status", status: "cancelled" },
  });

  if (written.ok) {
    return ok("cancelled");
  }

  // The conflict means someone else got there first — a second signal, or the
  // run finishing under us. Either way the log has the answer and we do not.
  const settled = deps.runs.getRun(input.runId);
  if (settled.ok && isTerminalStatus(settled.value.run.status)) {
    return ok(settled.value.run.status);
  }

  return written;
}

/** The error a cancelled run carries, so callers say the same thing about it. */
export function cancellationOf(runId: string, reason: string): AppError {
  return appError("E_CANCELLED", `run ${runId} was cancelled`, { runId, reason });
}
