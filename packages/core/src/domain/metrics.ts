/**
 * A Run's own numbers, in the shape the log carries them, plus the naming rules
 * a family name has to obey.
 *
 * The two live together because they are one contract. A snapshot is only
 * readable if every family in it obeys the rules the registry enforced at
 * registration, so the rules cannot be a detail of the exposition: the fold that
 * accepts a `run.metrics` event applies the same constants, and a name that
 * would have been refused at startup is refused again at the door of the log.
 *
 * Counts are recorded where they are produced and reported once. A number with a
 * dimension — how long the run took — cannot be re-derived from a log that only
 * says when things happened, so the process that ran it is the only witness; a
 * count without one can always be re-read from the events, which is why this
 * snapshot is the only place metrics enter the log at all (ADR-0023).
 */

import type { MetricKind } from "./metric-inventory.js";

/** One namespace per process, so a scrape from two services cannot collide. */
export const METRIC_NAMESPACE = "msa_";

/** What makes `rate()` on a counter mean "per second"; the registry refuses a counter without it. */
export const COUNTER_SUFFIX = "_total";

const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;

/** Whether a string could be a metric name at all, namespace aside. */
export function isMetricName(name: string): boolean {
  return METRIC_NAME.test(name);
}

/** Whether a string is a family name this process would register. */
export function isFamilyName(name: string): boolean {
  return isMetricName(name) && name.startsWith(METRIC_NAMESPACE);
}

/** Whether a string is a counter name: a family name that ends in `_total`. */
export function isCounterName(name: string): boolean {
  return isFamilyName(name) && name.endsWith(COUNTER_SUFFIX);
}

export type MetricLabels = Readonly<Record<string, string>>;

/** A counter at the moment the snapshot was taken: a total, and what it is a total of. */
export interface CounterSample {
  readonly family: string;
  readonly labels: MetricLabels;
  readonly value: number;
}

/**
 * One histogram series, with its bounds beside the counts.
 *
 * The bounds travel with the counts on purpose: a row of numbers with no bounds
 * is not a measurement, it is a cipher, and the reader of a log does not have the
 * registry that would have explained it. `bucketCounts[i]` is cumulative — how
 * many observations were at or below `bounds[i]` — so the `+Inf` bucket the
 * exposition carries is the `count` here rather than a twelfth number.
 */
export interface HistogramSample {
  readonly family: string;
  readonly labels: MetricLabels;
  readonly bounds: readonly number[];
  readonly bucketCounts: readonly number[];
  readonly sum: number;
  readonly count: number;
}

/** Everything one registry has seen, in the order a reader can trust: family, then labels. */
export interface MetricsSnapshot {
  readonly counters: readonly CounterSample[];
  readonly histograms: readonly HistogramSample[];
}

/**
 * What a family *is*, as opposed to what its samples say (ADR-0028).
 *
 * `type` is the `# TYPE` line in another notation, and it can be `untyped` because
 * that is a legal answer in the text vocabulary: a family the exposition carries
 * without a `# TYPE` is not a family the reader may throw away. This build's registry
 * always knows a registered family's kind, so `untyped` is a value the shape admits
 * rather than one it produces today — dropping the possibility instead would mean the
 * JSON and the text could not be compared by type at all.
 */
export interface MetricFamilyInfo {
  readonly name: string;
  readonly type: MetricKind | "untyped";
  readonly help: string;
}

/**
 * The exposition as JSON: ADR-0028's second shape.
 *
 * Same fold, same families, same samples as the text `render()` writes — the two are
 * read off one registry, which is what makes "the families agree" a fact rather than a
 * coincidence two pieces of code maintain.
 */
export interface MetricsReport {
  readonly build: { readonly version: string; readonly node: string };
  readonly families: readonly MetricFamilyInfo[];
  readonly counters: readonly CounterSample[];
  readonly histograms: readonly HistogramSample[];
}
