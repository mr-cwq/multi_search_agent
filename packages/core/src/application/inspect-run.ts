import type { AppError } from "../domain/errors.js";
import { ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { Run, Step } from "../domain/run.js";
import type { RunEvent } from "../domain/run-event.js";

import type { RunStore } from "../ports/run-store.js";

/**
 * Everything one run knows about itself. Deliberately the run, its steps and
 * its events as they are — no formatting, no summary prose: the CLI decides how
 * to print it, the API decides how to serialize it.
 */
export interface RunView {
  readonly run: Run;
  readonly steps: readonly Step[];
  readonly events: readonly RunEvent[];
}

/** Reads a run back, with the timeline that produced it. Unknown ids are a `Result` error. */
export function inspectRun(store: RunStore, runId: string): Result<RunView, AppError> {
  const snapshot = store.getRun(runId);
  if (!snapshot.ok) {
    return snapshot;
  }

  const events = store.listEvents(runId);
  if (!events.ok) {
    return events;
  }

  return ok({ run: snapshot.value.run, steps: snapshot.value.steps, events: events.value });
}
