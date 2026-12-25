import type { FastifyInstance } from "fastify";

import { APP_VERSION, METRICS_JSON_PATH, collectMetrics, httpStatusFor } from "@msa/core";
import type { RunStore } from "@msa/core";

/**
 * The metrics fold as JSON, under the web face's prefix (ADR-0028).
 *
 * `/metrics` stays exactly what it was — Prometheus text, for a scrape — and this is
 * the read face the family table asks for, not a second exposition. Both are derived from
 * `collectMetrics` on every request, so a number here and a number there come from one
 * fold over one log rather than from a copy kept in this process.
 *
 * The address is core's constant, not a string written here: the page imports the same
 * one.
 *
 * The build block travels as data because the page has no other way to know which
 * binary it is looking at: it is the same pair `registerBuildInfo` labels its gauge
 * with.
 */

export interface MetricsJsonOptions {
  readonly store: RunStore;
}

export function registerMetricsJsonRoutes(
  server: FastifyInstance,
  options: MetricsJsonOptions,
): void {
  // GET, and only GET: a read face that accepted a body would be a second writer of
  // a number nobody asked it to remember.
  server.get(METRICS_JSON_PATH, (_request, reply) => {
    const build = { version: APP_VERSION, node: process.version };
    const collected = collectMetrics({ source: options.store, build });

    if (!collected.ok) {
      return reply.code(httpStatusFor(collected.error.code)).send({
        code: collected.error.code,
        message: collected.error.message,
      });
    }

    // Never cached: this is a reading, and a cached reading is a claim about a moment
    // that has already passed. It is not in the immutable family the hashed assets are.
    return reply.header("cache-control", "no-store").send(collected.value.report(build));
  });
}
