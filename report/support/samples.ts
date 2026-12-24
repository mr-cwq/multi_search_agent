import type { Report } from "@msa/core";

import type { Sample } from "./one.js";

/**
 * What one sample says, turned into the lines a gate leaves in its log.
 *
 * Two kinds of number live here, because the suite makes two kinds of promise. The
 * clocks — p95 by nearest rank against two ceilings — are ADR-0014's, and a red on
 * them says which one moved. The support counters are S3's: how many claims the gate
 * kept, how many it refused, and what share of the citations it offered resolved,
 * pooled across the ten so the set has one ratio as well as ten.
 *
 * Pure functions over a sample, so the arithmetic can be checked without running a
 * question (see `report/verdict.test.ts`), and so a red on the ten is known to be
 * about the ten. p95 by nearest rank, the same rule `eval/latency.test.ts` uses: ten
 * samples make the tenth smallest, i.e. the slowest. A nearest-rank p95 of a
 * ten-sample batch is the maximum, and that is intentional — the ceiling is three
 * orders of magnitude above a healthy run, so the case is a tripwire for "something
 * started blocking", not a distribution.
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

/**
 * What one report says about its own support, read rather than recomputed.
 *
 * The three counters are the gate's, from `report.stats`: the suite's job is to hold
 * the gate to its own numbers on ten questions, so a number the suite derived itself
 * would be a second opinion, not a check.
 *
 * `weight` is the deference owed to the ratio when ten of them become one. It is the
 * citations the report records — every number a kept claim names, plus every line a
 * refused claim offered — because a report over forty citations is more of the set's
 * answer than one over two. It weighs the ratio; it does not re-derive it.
 */
export interface Verdict {
  /** Claims the gate kept: what the report asserts. */
  readonly claims: number;
  /** Claims the gate refused: what it did not, and what the ticket calls zero. */
  readonly refused: number;
  /** Offered citations that resolved, over offered citations — the gate's own number. */
  readonly ratio: number;
  /** The citations this report records, the weight `ratio` carries in the pool. */
  readonly weight: number;
}

export function verdictOf(sample: Sample): Verdict {
  const { report } = sample;

  if (report === null) {
    return { claims: 0, refused: 0, ratio: 0, weight: 0 };
  }

  return {
    claims: report.stats.claimsTotal,
    refused: report.stats.unsupportedTotal,
    ratio: report.stats.citationResolveRatio,
    weight: weightOf(report),
  };
}

/** The citations a report records: kept claims' numbers, and refused claims' offers. */
function weightOf(report: Report): number {
  let offered = 0;

  for (const section of report.sections) {
    for (const claim of section.claims) {
      offered += claim.citations.length;
    }
  }

  for (const refused of report.unsupported) {
    offered += refused.cites.length;
  }

  return offered;
}

/** How the set's ratios become one: a pool weighted by the citations each report records. */
export function pooledRatioOf(samples: readonly Sample[]): number {
  let weight = 0;
  let held = 0;

  for (const sample of samples) {
    const verdict = verdictOf(sample);
    weight += verdict.weight;
    held += verdict.ratio * verdict.weight;
  }

  // A set that recorded nothing is a set with nothing to resolve, and the gate reads
  // an empty draft the same way: `1`, not `0`. Zero here would read as total failure.
  return weight === 0 ? 1 : held / weight;
}

/** A ratio as the log prints it: one decimal at most, so `1` is `100%` and not `1.0`. */
export function percentOf(ratio: number): string {
  return `${String(Math.round(ratio * 1000) / 10)}%`;
}

/** Every sample, pass or fail: a red that does not print its numbers cannot be diagnosed. */
export function sampleLine(sample: Sample): string {
  const verdict = verdictOf(sample);

  return [
    sample.id,
    sample.status,
    `${String(verdict.claims)} claim(s)`,
    `${String(verdict.refused)} refused`,
    `${percentOf(verdict.ratio)} resolved`,
    `${String(Math.round(sample.virtualMs / 100) / 10)}s virtual`,
    `${String(Math.round(sample.wallMs))}ms wall`,
    `${String(sample.microUsd)}µ$`,
    `${String(sample.rounds)} round(s)`,
    `${String(sample.citations)}/${String(sample.recordable)} citations`,
  ].join(" · ");
}

/**
 * One line per claim the gate refused, saying which question, which sentence, under
 * which heading, and why.
 *
 * This is what AC ③ asks a red to leave behind: the log alone has to be enough to
 * find the claim, and the reason code has to be the gate's own vocabulary rather
 * than a sentence the suite made up.
 */
export function refusalLinesOf(sample: Sample): readonly string[] {
  const { report } = sample;

  if (report === null) {
    return [];
  }

  return report.unsupported.map(
    (refused) =>
      `${sample.id} · "${refused.text}" (under "${refused.section}") · ${refused.reason} · offered [${refused.cites.join(", ")}]`,
  );
}

/** The ten as one line: reports, claims, refusals, and the pooled ratio the ticket names. */
export function setLine(samples: readonly Sample[]): string {
  let claims = 0;
  let refused = 0;
  let reports = 0;

  for (const sample of samples) {
    const verdict = verdictOf(sample);
    claims += verdict.claims;
    refused += verdict.refused;

    if (sample.report !== null) {
      reports += 1;
    }
  }

  return [
    "the set",
    `${String(reports)} report(s)`,
    `${String(claims)} claim(s)`,
    `${String(refused)} refused`,
    `${percentOf(pooledRatioOf(samples))} resolved`,
  ].join(" · ");
}
