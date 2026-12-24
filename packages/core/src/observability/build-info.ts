import { appError } from "../domain/errors.js";
import { METRIC_FAMILIES, METRIC_NAMES } from "../domain/metric-inventory.js";
import type { MetricFamily } from "../domain/metric-inventory.js";

import type { Gauge, MetricsRegistry } from "./metrics.js";

export interface BuildInfo {
  readonly version: string;
  readonly node: string;
}

const BUILD_INFO: MetricFamily | undefined = METRIC_FAMILIES.find(
  (family) => family.name === METRIC_NAMES.buildInfo,
);

/**
 * The one family every process publishes from its first scrape: which build is
 * answering. Registering it twice is a wiring bug, so the second call throws
 * (see `MetricsRegistry`) rather than overwriting the labels.
 *
 * The family's text and labels come from the inventory instead of being written
 * again here: two spellings of one fact is how a scrape starts claiming a family
 * that the rest of the build does not know about.
 */
export function registerBuildInfo(registry: MetricsRegistry, info: BuildInfo): Gauge {
  if (BUILD_INFO === undefined) {
    // Unreachable while the inventory lists it, and a wiring bug if it ever stops:
    // a process that cannot say which build it is should not serve a scrape.
    throw appError("E_INTERNAL", `${METRIC_NAMES.buildInfo} is missing from the metric inventory`);
  }

  const buildInfo = registry.gauge(BUILD_INFO.name, BUILD_INFO.help, BUILD_INFO.labelNames);

  buildInfo.set(1, { version: info.version, node: info.node });

  return buildInfo;
}
