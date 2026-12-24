import { contributeRun } from "../../application/metrics-report.js";
import { appError } from "../../domain/errors.js";
import type { AppError } from "../../domain/errors.js";
import { METRIC_FAMILIES, METRIC_NAMES } from "../../domain/metric-inventory.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import { registerBuildInfo } from "../../observability/build-info.js";
import type { BuildInfo } from "../../observability/build-info.js";
import { MetricsRegistry } from "../../observability/metrics.js";
import type { Counter } from "../../observability/metrics.js";
import type { MetricsSource } from "../../ports/metrics-source.js";

/**
 * The read side of the metrics: every family the build declares, filled from the
 * logs in a store, plus the build that is answering.
 *
 * Nothing here is accumulated over time. A scrape is answered by reading the
 * store as it is now and folding every Run's log into a fresh registry, which is
 * what makes the answer the same for a process that just started and one that has
 * been up for a week — and what lets `msa metrics` print the same bytes as an
 * HTTP body without a server (ADR-0023).
 *
 * The cost of that choice is paid on each scrape: it is O(runs + events). At this
 * scale — one operator, one database file — that is cheaper than the alternative,
 * a cache that could disagree with the log. The day it is not, the fix is a
 * materialised view, and the tests that pin "the scrape equals the fold" are what
 * will notice.
 */

/**
 * What registration hands back: the counters, by the name the inventory gave
 * them. Only counters come back because only counters are ever incremented — a
 * histogram's observations and a gauge's value are written by the process that
 * ran the run, and this side only has to have registered the families so a
 * snapshot can be merged into them.
 */
export interface MetricHandles {
  readonly counters: ReadonlyMap<string, Counter>;
}

/**
 * Registers every family in the inventory on one registry.
 *
 * `msa_build_info` is the exception: it is registered by {@link registerBuildInfo},
 * because its labels come from the process rather than from a log, and a gauge
 * with no sample would be a family a scrape never mentions. Registering the same
 * family twice throws, so exactly one of the two may do it.
 */
export function registerMetricFamilies(registry: MetricsRegistry): MetricHandles {
  const counters = new Map<string, Counter>();

  for (const family of METRIC_FAMILIES) {
    if (family.name === METRIC_NAMES.buildInfo) {
      continue;
    }

    switch (family.kind) {
      case "counter":
        counters.set(family.name, registry.counter(family.name, family.help, family.labelNames));
        break;
      case "histogram":
        registry.histogram(family.name, family.help, family.labelNames, family.buckets);
        break;
      case "gauge":
        registry.gauge(family.name, family.help, family.labelNames);
        break;
    }
  }

  return { counters };
}

export interface CollectMetricsOptions {
  readonly source: MetricsSource;
  readonly build: BuildInfo;
}

/**
 * Every run in the store, folded into one registry.
 *
 * `listRuns` answers "the newest N", not "all", and deliberately refuses `0` so an
 * empty answer can never be mistaken for "no limit". Asking for
 * `Number.MAX_SAFE_INTEGER` is the honest way to say "every run this store has":
 * a count larger than any store can hold, rather than a second port method whose
 * only caller would be this one.
 */
export function collectMetrics(options: CollectMetricsOptions): Result<MetricsRegistry, AppError> {
  const registry = new MetricsRegistry();
  const handles = registerMetricFamilies(registry);

  const runs = options.source.listRuns(Number.MAX_SAFE_INTEGER);
  if (!runs.ok) {
    return err(runs.error);
  }

  for (const run of runs.value) {
    const events = options.source.listEvents(run.run.id);
    if (!events.ok) {
      return err(events.error);
    }

    const contribution = contributeRun(run, events.value);
    if (!contribution.ok) {
      return err(contribution.error);
    }

    for (const sample of contribution.value.counters) {
      const counter = handles.counters.get(sample.family);
      if (counter === undefined) {
        // The inventory registers what the fold produces, and a guard test holds
        // the two lists together; a name that escapes both is a wiring bug.
        return err(
          appError(
            "E_INTERNAL",
            `run ${run.run.id} contributed ${sample.family}, which this build does not register`,
            { runId: run.run.id, family: sample.family },
          ),
        );
      }

      counter.inc(sample.labels, sample.value);
    }

    if (contribution.value.snapshot !== null) {
      registry.merge(contribution.value.snapshot);
    }
  }

  registerBuildInfo(registry, options.build);

  return ok(registry);
}
