import type { AppError } from "../domain/errors.js";
import type { Result } from "../domain/result.js";
import type { Run } from "../domain/run.js";
import type { RunEvent, RunEventDraft, RunSnapshot } from "../domain/run-event.js";

/**
 * The persistence port for Runs. Its contract is what the contract suite in
 * `test/run-store-contract.ts` asserts, and it is the thing that must hold for
 * every adapter — the memory one now, SQLite next.
 *
 * The rules an adapter owes its callers:
 *
 * - **The log is the record.** `createRun` writes the `run.created` event (seq 1)
 *   and every later fact arrives through `appendEvent`. `getRun` answers with the
 *   projection of those events, so a status can never be written behind the log's
 *   back.
 * - **Appends are numbered, not timestamped.** `seq` is dense and 1-based per run,
 *   so "what did this run do, in order" has one answer even when two writes land
 *   in the same millisecond.
 * - **Appends are idempotent, not last-write-wins.** Replaying an `eventId`
 *   returns the event already stored; replaying it with a different payload is a
 *   conflict. A retried step cannot append twice.
 * - **The log is append-only.** Nothing here rewrites or removes an event, and
 *   what a caller reads back is frozen: mutating it must fail rather than edit
 *   the store.
 * - **Illegal state is refused.** `succeeded → running` is an error, not a
 *   silently accepted write.
 * - **Failures are values.** Every method reports through `Result`, and the codes
 *   say which kind of "no" it was: `E_STORE_NOT_FOUND` for an unknown run,
 *   `E_STORE_CONFLICT` for a write that contradicts what is stored.
 */
export interface RunStore {
  /** Creates a queued run and its `run.created` event. Creating the same id twice is a conflict. */
  createRun(run: Run): Result<RunSnapshot, AppError>;

  /** Appends one fact to a run's log and returns the numbered, frozen event. */
  appendEvent(runId: string, draft: RunEventDraft): Result<RunEvent, AppError>;

  /** The materialised run: the projection of its log as of the last event. */
  getRun(runId: string): Result<RunSnapshot, AppError>;

  /** The whole log of one run, in `seq` order. */
  listEvents(runId: string): Result<readonly RunEvent[], AppError>;

  /**
   * The most recent runs, newest first, at most `limit` of them.
   *
   * A count, not a window: a store with three runs answers `listRuns(10)` with
   * three. `limit` below 1 is refused rather than read as "no limit" — an empty
   * answer and an unbounded answer are the two things a caller asking for a list
   * of runs must never be handed by accident.
   */
  listRuns(limit: number): Result<readonly RunSnapshot[], AppError>;

  /**
   * Runs `work` as one unit: everything it wrote is kept when it returns ok and
   * discarded when it returns an error or throws. `work` must be synchronous —
   * an awaiting body would let other writes interleave with the unit.
   */
  transaction<T>(work: () => Result<T, AppError>): Result<T, AppError>;
}
