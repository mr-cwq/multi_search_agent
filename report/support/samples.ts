import type { Sample } from "./one.js";

/**
 * Two numbers, two measures, one file — because the gate's promise is that a red
 * says which one moved (ADR-0014).
 *
 * p95 by nearest rank, the same rule `eval/latency.test.ts` uses: ten samples make
 * the tenth smallest, i.e. the slowest. A nearest-rank p95 of a ten-sample batch is
 * the maximum, and that is intentional — the ceiling is three orders of magnitude
 * above a healthy run, so the case is a tripwire for "something started blocking",
 * not a distribution.
 */

/** The p95 of a batch by nearest rank. `0` for an empty batch, which no case should pass. */
export function p95Of(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }

  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.ceil(0.95 * sorted.length);

  return sorted[Math.max(rank - 1, 0)] ?? 0;
}

/** The ceilings: a real network's SLA in virtual time, and a tripwire on the wall clock. */
export const CEILINGS = {
  /** What one run may cost its external interactions, in virtual milliseconds. */
  virtualMs: 180_000,
  /** How long the same run may take on this machine before something is really blocking. */
  wallMs: 20_000,
  /** One run's money, in micro dollars, by the repository's price list. */
  microUsd: 300_000,
} as const;

/** Every sample, pass or fail: a red that does not print its numbers cannot be diagnosed. */
export function sampleLine(sample: Sample): string {
  return [
    sample.id,
    sample.status,
    `${String(Math.round(sample.virtualMs / 100) / 10)}s virtual`,
    `${String(Math.round(sample.wallMs))}ms wall`,
    `${String(sample.microUsd)}µ$`,
    `${String(sample.rounds)} round(s)`,
    `${String(sample.citations)}/${String(sample.recordable)} citations`,
  ].join(" · ");
}
