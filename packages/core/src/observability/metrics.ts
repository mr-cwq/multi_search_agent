import { appError } from "../domain/errors.js";
import type { MetricKind } from "../domain/metric-inventory.js";
import { COUNTER_SUFFIX, METRIC_NAMESPACE, isMetricName } from "../domain/metrics.js";
import type {
  CounterSample,
  HistogramSample,
  MetricsReport,
  MetricsSnapshot,
} from "../domain/metrics.js";

export type { MetricKind } from "../domain/metric-inventory.js";

/**
 * The metrics port and its one output format. Every metric goes through this
 * registry so the exposition is decided in one place: adding a family later
 * changes what is registered, never how the output is written.
 *
 * Three kinds, and the kind is a promise about the numbers, not a label:
 *
 * - **counter** goes up only, and its name ends in `_total` because that is what
 *   makes `rate()` on two scrapes mean "per second".
 * - **gauge** is a value at the moment of the scrape.
 * - **histogram** counts observations into fixed buckets decided at registration.
 *   The buckets are a parameter and never data: a bound that arrives at runtime
 *   makes the series change shape between scrapes.
 */

/** What a scrape gets back; the version and charset are part of the contract, not a detail. */
export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/** The bucket bounds a latency family starts with: 50 ms to five minutes, in seconds. */
export const DEFAULT_HISTOGRAM_BUCKETS = [
  0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300,
] as const;

/** Label names are the registry's own rule; family names are the domain's (see below). */
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export interface Labels {
  readonly [name: string]: string;
}

/** Monotonic total: only ever goes up, and a negative step is a bug, not a measurement. */
export interface Counter {
  inc(labels?: Labels, by?: number): void;
}

/** A value at the moment of the scrape. */
export interface Gauge {
  set(value: number, labels?: Labels): void;
}

/** Observations sorted into the family's buckets, with the sum and the count beside them. */
export interface Histogram {
  observe(value: number, labels?: Labels): void;
}

interface Sample {
  readonly labels: Labels;
  value: number;
}

interface HistogramSeries {
  readonly labels: Labels;
  /** `counts[i]` is how many observations were at or below `buckets[i]`. */
  readonly counts: number[];
  sum: number;
  count: number;
}

interface Family {
  readonly name: string;
  readonly help: string;
  readonly kind: MetricKind;
  readonly labelNames: readonly string[];
  /** Only a histogram family has bounds; the other two kinds carry an empty list. */
  readonly buckets: readonly number[];
  readonly samples: Map<string, Sample>;
  readonly series: Map<string, HistogramSeries>;
}

/**
 * A registration mistake is a startup failure, not something to paper over:
 * silently replacing a family would make the scrape lie about which metric it
 * is, so this throws instead.
 */
function reject(message: string): never {
  throw appError("E_INTERNAL", message);
}

function escapeHelp(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

function escapeLabelValue(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/** Prometheus spells its own non-finite values; `String(Infinity)` would not parse. */
function renderValue(value: number): string {
  if (Number.isNaN(value)) {
    return "NaN";
  }
  if (value === Number.POSITIVE_INFINITY) {
    return "+Inf";
  }
  if (value === Number.NEGATIVE_INFINITY) {
    return "-Inf";
  }

  return String(value);
}

function checkLabels(family: Family, labels: Labels): Labels {
  const normalised: Record<string, string> = {};

  for (const name of family.labelNames) {
    const value = labels[name];
    if (value === undefined) {
      reject(`metric ${family.name} requires the label ${name}`);
    }
    normalised[name] = value;
  }

  for (const name of Object.keys(labels)) {
    if (!family.labelNames.includes(name)) {
      reject(`metric ${family.name} has no label ${name}`);
    }
  }

  return normalised;
}

function labelKey(labels: Labels, labelNames: readonly string[]): string {
  return labelNames.map((name) => `${name}="${labels[name] ?? ""}"`).join(",");
}

function renderLabels(labels: Labels, labelNames: readonly string[]): string {
  if (labelNames.length === 0) {
    return "";
  }

  const pairs = labelNames.map((name) => `${name}="${escapeLabelValue(labels[name] ?? "")}"`);

  return `{${pairs.join(",")}}`;
}

class CounterMetric implements Counter {
  readonly #family: Family;

  constructor(family: Family) {
    this.#family = family;
  }

  inc(labels: Labels = {}, by = 1): void {
    if (!Number.isFinite(by) || by < 0) {
      reject(`counter ${this.#family.name} can only go up; refusing to add ${String(by)}`);
    }

    const normalised = checkLabels(this.#family, labels);
    const key = labelKey(normalised, this.#family.labelNames);
    const current = this.#family.samples.get(key);

    this.#family.samples.set(key, {
      labels: normalised,
      value: (current?.value ?? 0) + by,
    });
  }
}

class GaugeMetric implements Gauge {
  readonly #family: Family;

  constructor(family: Family) {
    this.#family = family;
  }

  set(value: number, labels: Labels = {}): void {
    const normalised = checkLabels(this.#family, labels);
    this.#family.samples.set(labelKey(normalised, this.#family.labelNames), {
      labels: normalised,
      value,
    });
  }
}

class HistogramMetric implements Histogram {
  readonly #family: Family;

  constructor(family: Family) {
    this.#family = family;
  }

  observe(value: number, labels: Labels = {}): void {
    if (!Number.isFinite(value)) {
      reject(`histogram ${this.#family.name} can only observe finite numbers, not ${String(value)}`);
    }

    const normalised = checkLabels(this.#family, labels);
    const key = labelKey(normalised, this.#family.labelNames);
    const current = this.#family.series.get(key);

    const series: HistogramSeries = current ?? {
      labels: normalised,
      counts: new Array<number>(this.#family.buckets.length).fill(0),
      sum: 0,
      count: 0,
    };

    // Cumulative buckets: an observation at or below a bound lands in that bucket
    // and every wider one, which is the shape `histogram_quantile` expects. Storing
    // per-bucket counts would let the exposition say something else with the same
    // numbers.
    this.#family.buckets.forEach((bound, index) => {
      if (value <= bound) {
        series.counts[index] = (series.counts[index] ?? 0) + 1;
      }
    });

    series.sum += value;
    series.count += 1;

    this.#family.series.set(key, series);
  }
}

function compareNames(left: string, right: string): number {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

/** A family is emitted only once something has been recorded in it. */
function hasSamples(family: Family): boolean {
  return family.samples.size > 0 || family.series.size > 0;
}

function renderHistogram(family: Family): string[] {
  const lines: string[] = [];
  const labelNames = [...family.labelNames, "le"];

  for (const key of [...family.series.keys()].sort(compareNames)) {
    const series = family.series.get(key);
    if (series === undefined) {
      continue;
    }

    family.buckets.forEach((bound, index) => {
      const labels = renderLabels({ ...series.labels, le: renderValue(bound) }, labelNames);
      lines.push(`${family.name}_bucket${labels} ${String(series.counts[index] ?? 0)}`);
    });

    // The `+Inf` bucket always equals the count, and is what makes the buckets a
    // partition of the observations rather than a partial summary.
    lines.push(`${family.name}_bucket${renderLabels({ ...series.labels, le: "+Inf" }, labelNames)} ${String(series.count)}`);
    lines.push(`${family.name}_sum${renderLabels(series.labels, family.labelNames)} ${renderValue(series.sum)}`);
    lines.push(`${family.name}_count${renderLabels(series.labels, family.labelNames)} ${String(series.count)}`);
  }

  return lines;
}

export class MetricsRegistry {
  readonly #families = new Map<string, Family>();

  counter(name: string, help: string, labelNames: readonly string[] = []): Counter {
    return new CounterMetric(this.#register("counter", name, help, labelNames));
  }

  gauge(name: string, help: string, labelNames: readonly string[] = []): Gauge {
    return new GaugeMetric(this.#register("gauge", name, help, labelNames));
  }

  /** Bounds default to {@link DEFAULT_HISTOGRAM_BUCKETS}; a family that needs its own says so at registration. */
  histogram(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
    buckets: readonly number[] = DEFAULT_HISTOGRAM_BUCKETS,
  ): Histogram {
    return new HistogramMetric(this.#register("histogram", name, help, labelNames, [...buckets]));
  }

  /** The whole exposition, families and samples in a stable order so a diff is a real change. */
  render(): string {
    const lines: string[] = [];
    const families = [...this.#families.values()]
      .filter(hasSamples)
      .sort((left, right) => compareNames(left.name, right.name));

    for (const family of families) {
      lines.push(`# HELP ${family.name} ${escapeHelp(family.help)}`);
      lines.push(`# TYPE ${family.name} ${family.kind}`);

      if (family.kind === "histogram") {
        lines.push(...renderHistogram(family));
        continue;
      }

      for (const key of [...family.samples.keys()].sort(compareNames)) {
        const sample = family.samples.get(key);
        if (sample !== undefined) {
          lines.push(
            `${family.name}${renderLabels(sample.labels, family.labelNames)} ${renderValue(sample.value)}`,
          );
        }
      }
    }

    return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
  }

  /**
   * The same numbers as {@link render}, in the shape a JSON reader wants (ADR-0028).
   *
   * One method, not two folds: `families`, `counters` and `histograms` are read off the
   * same filtered list `render` writes its `# TYPE` lines from, so "the two read faces
   * say the same thing" is a property of this file rather than of a test that would
   * have to catch them drifting. The `build` block is the caller's, because only the
   * process knows which binary it is running.
   */
  report(build: MetricsReport["build"]): MetricsReport {
    const snapshot = this.snapshot();
    const families = [...this.#families.values()]
      .filter(hasSamples)
      .sort((left, right) => compareNames(left.name, right.name))
      .map((family) => ({ name: family.name, type: family.kind, help: family.help }));

    return { build, families, counters: snapshot.counters, histograms: snapshot.histograms };
  }

  /**
   * The same numbers as {@link render}, in the shape the log can carry.
   *
   * It exists for one reader: the Run that reports its own ledger before it ends
   * (ADR-0023). A snapshot and a scrape therefore cannot disagree — they read one
   * registry — and a family nobody recorded is absent rather than zero, because a
   * measurement nobody took is not a measurement of zero.
   */
  snapshot(): MetricsSnapshot {
    const families = [...this.#families.values()]
      .filter(hasSamples)
      .sort((left, right) => compareNames(left.name, right.name));
    const counters: CounterSample[] = [];
    const histograms: HistogramSample[] = [];

    for (const family of families) {
      if (family.kind === "histogram") {
        for (const key of [...family.series.keys()].sort(compareNames)) {
          const series = family.series.get(key);
          if (series !== undefined) {
            histograms.push({
              family: family.name,
              labels: { ...series.labels },
              bounds: [...family.buckets],
              bucketCounts: [...series.counts],
              sum: series.sum,
              count: series.count,
            });
          }
        }

        continue;
      }

      // A gauge is "what is true as this is read", not part of a ledger: how many
      // pages are in the store right now is the store's answer, and freezing it
      // into the run's history would be a second one.
      if (family.kind === "gauge") {
        continue;
      }

      for (const key of [...family.samples.keys()].sort(compareNames)) {
        const sample = family.samples.get(key);
        if (sample !== undefined) {
          counters.push({ family: family.name, labels: { ...sample.labels }, value: sample.value });
        }
      }
    }

    return { counters, histograms };
  }

  /**
   * Folds a snapshot somebody else took — a Run's own ledger, read back out of
   * its log — into this registry.
   *
   * This is the other half of ADR-0023: the process that ran the Run observed the
   * numbers with a dimension, and a scrape in another process can only report them
   * by adding them in. Counters add; histograms add bucket by bucket, with the sum
   * and count beside them, so a merged histogram still satisfies "the `+Inf` bucket
   * is the count".
   *
   * A family this registry does not know is skipped rather than widened. A log is
   * append-only, so a scrape placed in front of an older database may meet a family
   * a previous build wrote and this one does not publish; the scrape reports what
   * this build declares, and silently learning a family from data would break the
   * one-list-of-families rule the inventory exists to keep. The reverse — a known
   * family with a different shape — is a contradiction between the writer and this
   * build, so it throws: merging it would make the numbers mean two things.
   */
  merge(snapshot: MetricsSnapshot): void {
    for (const sample of snapshot.counters) {
      const family = this.#families.get(sample.family);
      if (family === undefined) {
        continue;
      }
      if (family.kind !== "counter") {
        reject(`${sample.family} was written as a counter but is registered as a ${family.kind}`);
      }

      const labels = checkLabels(family, sample.labels);
      const key = labelKey(labels, family.labelNames);
      const current = family.samples.get(key);

      family.samples.set(key, { labels, value: (current?.value ?? 0) + sample.value });
    }

    for (const sample of snapshot.histograms) {
      const family = this.#families.get(sample.family);
      if (family === undefined) {
        continue;
      }
      if (family.kind !== "histogram") {
        reject(`${sample.family} was written as a histogram but is registered as a ${family.kind}`);
      }
      if (sample.bounds.length !== family.buckets.length) {
        reject(
          `${sample.family} was written with ${String(sample.bounds.length)} buckets but is registered with ${String(family.buckets.length)}`,
        );
      }
      if (sample.bucketCounts.length !== sample.bounds.length) {
        reject(
          `${sample.family} was written with ${String(sample.bucketCounts.length)} counts for ${String(sample.bounds.length)} buckets`,
        );
      }
      sample.bounds.forEach((bound, index) => {
        if (bound !== family.buckets[index]) {
          reject(
            `${sample.family} was written with a bucket bound of ${String(bound)} where this build registered ${String(family.buckets[index])}`,
          );
        }
      });

      const labels = checkLabels(family, sample.labels);
      const key = labelKey(labels, family.labelNames);
      const series: HistogramSeries = family.series.get(key) ?? {
        labels,
        counts: new Array<number>(family.buckets.length).fill(0),
        sum: 0,
        count: 0,
      };

      sample.bucketCounts.forEach((observed, index) => {
        series.counts[index] = (series.counts[index] ?? 0) + observed;
      });
      series.sum += sample.sum;
      series.count += sample.count;

      family.series.set(key, series);
    }
  }

  #register(
    kind: MetricKind,
    name: string,
    help: string,
    labelNames: readonly string[],
    buckets: readonly number[] = [],
  ): Family {
    if (!isMetricName(name)) {
      reject(`"${name}" is not a valid metric name`);
    }
    if (!name.startsWith(METRIC_NAMESPACE)) {
      reject(`metric ${name} must start with ${METRIC_NAMESPACE}: one namespace per process`);
    }
    if (kind === "counter" && !name.endsWith(COUNTER_SUFFIX)) {
      reject(`counter ${name} must end in ${COUNTER_SUFFIX}: that suffix is what makes rate() mean per second`);
    }
    if (kind === "histogram") {
      if (labelNames.includes("le")) {
        reject(`histogram ${name} may not declare "le"; the bucket bound owns that label`);
      }
      if (buckets.length === 0) {
        reject(`histogram ${name} needs at least one bucket; an unbounded one says nothing`);
      }
      for (const [index, bound] of buckets.entries()) {
        if (!Number.isFinite(bound) || bound <= 0) {
          reject(`histogram ${name} has a bucket bound that is not a positive number: ${String(bound)}`);
        }
        const previous = buckets[index - 1];
        if (previous !== undefined && bound <= previous) {
          reject(
            `histogram ${name} buckets must strictly increase: ${String(previous)} then ${String(bound)}`,
          );
        }
      }
    } else if (buckets.length > 0) {
      reject(`metric ${name} is a ${kind}; only a histogram takes bucket bounds`);
    }
    if (this.#families.has(name)) {
      reject(`metric ${name} is already registered`);
    }
    if (help.trim() === "") {
      reject(`metric ${name} needs a help line`);
    }
    if (new Set(labelNames).size !== labelNames.length) {
      reject(`metric ${name} declares the same label twice`);
    }
    for (const labelName of labelNames) {
      if (!LABEL_NAME.test(labelName) || labelName.startsWith("__")) {
        reject(`metric ${name} has an invalid label name "${labelName}"`);
      }
    }

    const family: Family = {
      name,
      help,
      kind,
      labelNames: [...labelNames],
      buckets,
      samples: new Map<string, Sample>(),
      series: new Map<string, HistogramSeries>(),
    };

    this.#families.set(name, family);

    return family;
  }
}
