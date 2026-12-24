import type { MetricsSnapshot } from "../../domain/metrics.js";
import type { Histogram, MetricsRegistry } from "../../observability/metrics.js";
import type { RunLedgerPort } from "../../ports/run-ledger.js";

/**
 * The ledger a live run reports: one registry per Run, plus the one number only
 * the process can observe.
 *
 * The registry is per run on purpose. A process-wide registry would answer "what
 * has this process ever seen", which is not what a `run.metrics` event claims; a
 * Run's ledger has to be the Run's, or a snapshot ids every sample twice.
 *
 * The duration buckets are coarser than the registry's default ladder because a
 * Run is measured in seconds and minutes, not in milliseconds: a bucket at 50 ms
 * would be empty in every honest run, and an always-empty bucket teaches a reader
 * to ignore the histogram.
 */

/** From one second to half an hour: a run that reads the web lives in this range. */
export const RUN_DURATION_BUCKETS = [1, 5, 15, 30, 60, 120, 300, 600, 1800] as const;

export const RUN_METRIC_NAMES = {
  duration: "msa_run_duration_seconds",
} as const;

export interface RunLedgerOptions {
  readonly registry: MetricsRegistry;
  /** Bounds for the duration family; defaults to {@link RUN_DURATION_BUCKETS}. */
  readonly durationBuckets?: readonly number[];
}

export function createRunLedger(options: RunLedgerOptions): RunLedgerPort {
  const duration: Histogram = options.registry.histogram(
    RUN_METRIC_NAMES.duration,
    "How long a run took, from created to terminal",
    [],
    options.durationBuckets ?? RUN_DURATION_BUCKETS,
  );

  return {
    snapshot: (elapsedSeconds: number): MetricsSnapshot => {
      // Recorded, then read: observing after the snapshot would leave the ledger
      // without the one number it exists to carry.
      duration.observe(Math.max(elapsedSeconds, 0));

      return options.registry.snapshot();
    },
  };
}
