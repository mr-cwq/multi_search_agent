import type { Gauge, MetricsRegistry } from "./metrics.js";

export interface BuildInfo {
  readonly version: string;
  readonly node: string;
}

/**
 * The one family every process publishes from its first scrape: which build is
 * answering. Registering it twice is a wiring bug, so the second call throws
 * (see `MetricsRegistry`) rather than overwriting the labels.
 */
export function registerBuildInfo(registry: MetricsRegistry, info: BuildInfo): Gauge {
  const buildInfo = registry.gauge("msa_build_info", "Build information for the running service.", [
    "version",
    "node",
  ]);

  buildInfo.set(1, { version: info.version, node: info.node });

  return buildInfo;
}
