import type { MetricsSnapshot } from "../domain/metrics.js";

/**
 * What a Run can say about itself when it stops.
 *
 * The port exists because the scheduler must not know how numbers are kept: it
 * knows that the process running the Run is the only witness to some of them
 * (how long it was busy), and that the answer, if there is one, goes into the log
 * before the terminal status does (ADR-0023). A run with no ledger behind it
 * answers `null` rather than an empty snapshot: "nothing was kept" and "nothing
 * happened" are different facts, and only one of them is worth writing down.
 */
export interface RunLedgerPort {
  /**
   * The ledger as of now, with the run's own elapsed time recorded on the way.
   * `elapsedSeconds` is measured by the caller against the same clock the log is
   * written with, so the number and the timestamps agree.
   */
  snapshot(elapsedSeconds: number): MetricsSnapshot | null;
}
