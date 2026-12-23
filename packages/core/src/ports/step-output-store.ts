import type { AppError } from "../domain/errors.js";
import type { Result } from "../domain/result.js";
import type { StepOutput, StepOutputDraft } from "../domain/step-output.js";

/**
 * The persistence port for what a Step computed. Its contract is what
 * `test/support/step-output-store-contract.ts` asserts, and it must hold for
 * every adapter — the memory one today, SQLite next.
 *
 * The side table exists because the event log and the outputs answer different
 * questions (ADR-0010): the log says what happened and stays small enough to
 * push frame by frame, the outputs say what was computed and are read whole.
 * The two meet at `outputHash`, which the log's `step.ended` also carries.
 *
 * The rules an adapter owes its callers:
 *
 * - **One step, one output.** `(runId, stepId)` is the key. Writing it twice
 *   with the same content is a no-op that answers with what is stored; writing
 *   it twice with different content is `E_STORE_CONFLICT`, never a silent
 *   overwrite — a step that ran twice must not appear to have produced one
 *   thing twice.
 * - **Same content means the same digest**, whatever order the payload's keys
 *   were built in, so "is this a replay?" has one answer.
 * - **The payload is opaque.** No adapter reads into it, migrates it or drops
 *   what it does not recognise: `schemaVersion` is stored as written and a
 *   reader decides (`currentPayload`) whether it can interpret that version.
 * - **Reads are frozen.** What a caller reads back cannot be used to edit the
 *   store; the same rule the run log and the evidence store follow.
 * - **Failures are values.** `E_STORE_NOT_FOUND` for an absent output,
 *   `E_STORE_CONFLICT` for a write that contradicts what is stored,
 *   `E_STORE_BUSY` when the write lock could not be had in time,
 *   `E_INPUT_INVALID_VALUE` for an output that cannot be stored at all.
 */
export interface StepOutputStore {
  /**
   * Writes one output. The digest is computed from the draft's content, so a
   * caller cannot record a digest that does not match what it wrote.
   */
  put(draft: StepOutputDraft): Result<StepOutput, AppError>;

  /** The output of one step, payload included. */
  get(runId: string, stepId: string): Result<StepOutput, AppError>;

  /**
   * Runs `work` as one unit: everything it wrote is kept when it returns ok and
   * discarded when it returns an error or throws. `work` must be synchronous —
   * an awaiting body would let other writes interleave with the unit.
   */
  transaction<T>(work: () => Result<T, AppError>): Result<T, AppError>;
}
