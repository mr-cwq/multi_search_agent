import { appError } from "../domain/errors.js";

/**
 * The metrics port and its one output format. Every metric goes through this
 * registry so the exposition is decided in one place: adding a family later
 * changes what is registered, never how the output is written.
 */

/** What a scrape gets back; the version and charset are part of the contract, not a detail. */
export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

const NAMESPACE = "msa_";
const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export interface Labels {
  readonly [name: string]: string;
}

export type MetricKind = "counter" | "gauge";

/** Monotonic total: only ever goes up, and a negative step is a bug, not a measurement. */
export interface Counter {
  inc(labels?: Labels, by?: number): void;
}

/** A value at the moment of the scrape. */
export interface Gauge {
  set(value: number, labels?: Labels): void;
}

interface Sample {
  readonly labels: Labels;
  value: number;
}

interface Family {
  readonly name: string;
  readonly help: string;
  readonly kind: MetricKind;
  readonly labelNames: readonly string[];
  readonly samples: Map<string, Sample>;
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

function compareNames(left: string, right: string): number {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

export class MetricsRegistry {
  readonly #families = new Map<string, Family>();

  counter(name: string, help: string, labelNames: readonly string[] = []): Counter {
    return new CounterMetric(this.#register("counter", name, help, labelNames));
  }

  gauge(name: string, help: string, labelNames: readonly string[] = []): Gauge {
    return new GaugeMetric(this.#register("gauge", name, help, labelNames));
  }

  /** The whole exposition, families and samples in a stable order so a diff is a real change. */
  render(): string {
    const lines: string[] = [];
    const families = [...this.#families.values()]
      .filter((family) => family.samples.size > 0)
      .sort((left, right) => compareNames(left.name, right.name));

    for (const family of families) {
      lines.push(`# HELP ${family.name} ${escapeHelp(family.help)}`);
      lines.push(`# TYPE ${family.name} ${family.kind}`);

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

  #register(
    kind: MetricKind,
    name: string,
    help: string,
    labelNames: readonly string[],
  ): Family {
    if (!METRIC_NAME.test(name)) {
      reject(`"${name}" is not a valid metric name`);
    }
    if (!name.startsWith(NAMESPACE)) {
      reject(`metric ${name} must start with ${NAMESPACE}: one namespace per process`);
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
      samples: new Map<string, Sample>(),
    };

    this.#families.set(name, family);

    return family;
  }
}
