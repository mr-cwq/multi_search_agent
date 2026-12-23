import { describe, expect, it } from "vitest";

import { latencyOf, latencyReport, measurePageFetch, P95_LIMIT_MS, percentile, SAMPLES } from "./support/latency.js";

/**
 * The latency floor of S1: one page from a local site, p95 under four seconds.
 *
 * What this catches is a tail problem — a buffer that is re-read, a socket that
 * is re-negotiated, a decompressor that only sometimes copies. What it does not
 * catch is the internet, so a pass here says nothing about a slow origin; that is
 * `gate:s1:live`'s job, and it is a different question.
 */

describe("one page, fetched twenty times, in series", () => {
  it("computes the nearest-rank percentile rather than interpolating", () => {
    const samples = Array.from({ length: 20 }, (_, index) => index + 1);

    // 20 samples: the 19th smallest is p95, and the 10th is the median's neighbour.
    expect(percentile(samples, 0.95)).toBe(19);
    expect(percentile(samples, 0.5)).toBe(10);
    expect(percentile([], 0.95)).toBe(0);
    expect(percentile([7], 0.95)).toBe(7);
  });

  it("keeps the raw samples, so a regression can be read rather than summarised", () => {
    const measured = latencyOf([5, 1, 3]);

    expect(measured.samples).toEqual([5, 1, 3]);
    expect(measured.median).toBe(3);
    expect(measured.p95).toBe(5);
  });

  it(
    "holds p95 under the ticket's four seconds",
    async () => {
      const measured = await measurePageFetch();
      const line = latencyReport(measured);

      // The line goes into the gate log whatever the verdict: a number that only
      // appears when it fails is a number nobody watches.
      process.stdout.write(`${line}\n`);

      expect(measured.samples.length).toBe(SAMPLES);
      expect(measured.p95).toBeLessThanOrEqual(P95_LIMIT_MS);
      // A local page that took a second would already be a regression, not noise.
      expect(measured.median).toBeLessThan(1000);
    },
    120_000,
  );
});
