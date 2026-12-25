import type { AppError } from "../domain/errors.js";
import { ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { RunEvent } from "../domain/run-event.js";

import type { RunStore } from "../ports/run-store.js";

/**
 * A run's whole log, oldest first, as the rows `msa export` writes (S4-08).
 *
 * The run is resolved before its events are read, and deliberately: an id nobody
 * created would otherwise export an empty file, which is the one answer worse than
 * an error — it looks like a run that did nothing rather than a run that is not
 * there. Resolving first is also what lets the command promise "no half a file":
 * the store's `E_STORE_NOT_FOUND` comes back before anything is written.
 */
export function exportedEvents(store: RunStore, runId: string): Result<readonly RunEvent[], AppError> {
  const snapshot = store.getRun(runId);
  if (!snapshot.ok) {
    return snapshot;
  }

  const events = store.listEvents(runId);
  if (!events.ok) {
    return events;
  }

  // `seq` is the order the log was written in; sorting makes that the order of the
  // file even if a store ever answered out of order.
  return ok([...events.value].sort((left, right) => left.seq - right.seq));
}
