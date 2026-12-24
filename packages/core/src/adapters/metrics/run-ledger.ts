import { appError } from "../../domain/errors.js";
import { METRIC_FAMILIES, METRIC_NAMES, RUN_DURATION_BUCKETS } from "../../domain/metric-inventory.js";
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
 * The duration bounds live in the metric inventory with the family they shape,
 * not here: the read side has to register the same family with the same bounds,
 * or a snapshot that arrives from a Run cannot be merged into it.
 */

export { RUN_DURATION_BUCKETS };

export const RUN_METRIC_NAMES = {
  duration: METRIC_NAMES.runDuration,
} as const;

export interface RunLedgerOptions {
  readonly registry: MetricsRegistry;
  /** Bounds for the duration family; defaults to {@link RUN_DURATION_BUCKETS}. */
  readonly durationBuckets?: readonly number[];
}

export function createRunLedger(options: RunLedgerOptions): RunLedgerPort {
  // The family's text and bounds come from the inventory, not from a second
  // literal here: the read side registers the same name, and two descriptions of
  // one metric drift apart the first time either is edited.
  const spec = METRIC_FAMILIES.find((family) => family.name === RUN_METRIC_NAMES.duration);
  if (spec === undefined) {
    throw appError("E_INTERNAL", `${RUN_METRIC_NAMES.duration} is missing from the metric inventory`);
  }

  const duration: Histogram = options.registry.histogram(
    spec.name,
    spec.help,
    spec.labelNames,
    options.durationBuckets ?? spec.buckets,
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
