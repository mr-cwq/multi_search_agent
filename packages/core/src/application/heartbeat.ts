import { ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { RunEvent } from "../domain/run-event.js";
import type { AppError } from "../domain/errors.js";
import type { Clock } from "../ports/clock.js";
import type { RunStore } from "../ports/run-store.js";

/**
 * "I am still here": the fact a resuming process needs and a working one owes.
 *
 * Resume decides whether an in-flight attempt has an owner by asking how long the
 * log has stood still (ADR-0017). A step that waits on a slow host can leave the
 * log still for longer than that threshold, and the honest fix is not a shorter
 * threshold — it is the owner saying so. So a process that drives a run writes
 * one of these while it waits, and nothing else reads them: they are not progress,
 * they are a lease.
 */

/**
 * Five seconds: often enough that one missed beat never crosses the resume
 * threshold, rare enough that a run of a few minutes writes tens, not thousands.
 */
export const HEARTBEAT_EVERY_MS = 5_000;

export interface HeartbeatDeps {
  readonly runs: RunStore;
  readonly clock: Clock;
}

/**
 * One beat, or `null` when the run is already over — a heartbeat after the
 * verdict would claim life the run does not have.
 *
 * The id counts the beats already in the log, so two processes that both believe
 * they own the run cannot append two different beats under one id, and a process
 * that has already written beat 3 cannot write it again after a restart.
 */
export function beatRun(deps: HeartbeatDeps, runId: string): Result<RunEvent | null, AppError> {
  const snapshot = deps.runs.getRun(runId);
  if (!snapshot.ok) {
    return snapshot;
  }

  const events = deps.runs.listEvents(runId);
  if (!events.ok) {
    return events;
  }

  const status = snapshot.value.run.status;
  if (status !== "running" && status !== "queued") {
    return ok(null);
  }

  const beats = events.value.filter((event) => event.payload.type === "run.heartbeat").length;
  const at = deps.clock.now();
  const written = deps.runs.appendEvent(runId, {
    eventId: `${runId}:heartbeat:${String(beats + 1)}`,
    at,
    payload: { type: "run.heartbeat", at },
  });

  return written.ok ? ok(written.value) : written;
}
