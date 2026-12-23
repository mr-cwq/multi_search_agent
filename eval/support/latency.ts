import { createUndiciFetchPort, fetchPage } from "@msa/core";
import type { FetchTarget } from "@msa/core";

import { startFixtureSite } from "../../packages/core/test/support/fixture-site.js";
import { hopResolver } from "../../packages/core/test/support/loopback.js";
import { RETRIEVAL_ROUTES } from "../../packages/core/test/support/retrieval-pages.js";

/**
 * One page, fetched twenty times, in series, and the 95th percentile of what it
 * cost.
 *
 * A local site rather than a real one, because the number that matters in a gate
 * is the one the *pipeline* adds: the internet's own latency would arrive as a
 * thousands-of-milliseconds noise floor and a regression in our code would fit
 * inside it. Twenty samples and p95 rather than a mean, because the failures this
 * catches are tail failures — a decompressor that only sometimes re-reads a
 * buffer, a socket that is kept and then re-negotiated.
 *
 * Serial on purpose: twenty concurrent fetches would measure the scheduler, and
 * the per-host politeness gate would serialise them anyway.
 */

export const SAMPLES = 20;
/** The ticket's ceiling: 4 s for one page from a local site. */
export const P95_LIMIT_MS = 4000;

export interface LatencySample {
  readonly samples: readonly number[];
  readonly p95: number;
  readonly median: number;
}

/** p95 by the nearest-rank definition, so 20 samples make the 19th smallest. */
export function percentile(samples: readonly number[], fraction: number): number {
  if (samples.length === 0) {
    return 0;
  }

  const sorted = [...samples].sort((left, right) => left - right);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(fraction * sorted.length)));

  return sorted[rank - 1] ?? 0;
}

export function latencyOf(samples: readonly number[]): LatencySample {
  return { samples: [...samples], p95: percentile(samples, 0.95), median: percentile(samples, 0.5) };
}

/** The fixture site's page, fetched `SAMPLES` times one after another. */
export async function measurePageFetch(): Promise<LatencySample> {
  const site = await startFixtureSite();

  try {
    const port = createUndiciFetchPort({ resolve: hopResolver(site) });
    const target: FetchTarget = {
      url: `http://127.0.0.1:${String(site.port)}${RETRIEVAL_ROUTES.primary}`,
      scheme: "http",
      host: "127.0.0.1",
      port: site.port,
      addresses: ["127.0.0.1"],
    };
    const durations: number[] = [];

    for (let index = 0; index < SAMPLES; index += 1) {
      const startedAt = performance.now();
      const fetched = await fetchPage(port, target);

      if (!fetched.ok) {
        throw new Error(`sample ${String(index)} failed: ${fetched.error.code}: ${fetched.error.message}`);
      }

      durations.push(performance.now() - startedAt);
    }

    return latencyOf(durations);
  } finally {
    await site.close();
  }
}

export function latencyReport(sample: LatencySample): string {
  const rounded = sample.samples.map((value) => Math.round(value));

  return `one page, ${String(sample.samples.length)} samples, serial: p95 ${String(Math.round(sample.p95))} ms, median ${String(Math.round(sample.median))} ms, limit ${String(P95_LIMIT_MS)} ms (raw: ${rounded.join(" ")})`;
}
