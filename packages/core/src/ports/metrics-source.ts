import type { AppError } from "../domain/errors.js";
import type { Result } from "../domain/result.js";
import type { RunEvent, RunSnapshot } from "../domain/run-event.js";

/**
 * What turning logs into metrics needs from the store: every run, and each run's
 * log. Nothing else.
 *
 * Narrow on purpose. The metrics read side must work against a store that can
 * only be read — no writes, no transactions — so an operator can point it at a
 * database file whose run process is gone (ADR-0023: counts are re-derived from
 * the log, so a read-only reader is enough).
 */
export interface MetricsSource {
  /** The most recent runs, newest first, at most `limit` of them. */
  listRuns(limit: number): Result<readonly RunSnapshot[], AppError>;

  /** The whole log of one run, in `seq` order. */
  listEvents(runId: string): Result<readonly RunEvent[], AppError>;
}
