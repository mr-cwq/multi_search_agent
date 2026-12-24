import { describe, expect, it } from "vitest";

import { byReasonOf, reportOf } from "@msa/core";
import type { Citation, DraftMetadata, Report, ReportStats, UnsupportedClaim } from "@msa/core";

import type { Sample } from "./support/one.js";
import { pooledRatioOf, refusalLinesOf, sampleLine, setLine, verdictOf } from "./support/samples.js";

/**
 * How the suite reads a sample's support numbers.
 *
 * The report suite's product claim is one sentence — *ten questions, and not one
 * claim the evidence did not hold* — and this file is the reading of that sentence:
 * the counters a line carries, the words a refusal is reported with, and the way ten
 * ratios become the set's ratio. Pure functions over a sample, so the arithmetic can
 * be checked without running a question, and a red on the ten can be trusted to be
 * about the ten rather than about the arithmetic.
 */

const METADATA: DraftMetadata = {
  rounds: 1,
  sources: ["https://example.test/a", "https://example.test/b"],
  degraded: [],
  usage: { inputTokens: 10, outputTokens: 20, microUsd: 873 },
  costUsd: "0.000873",
  pricingVersion: "2026-12-01",
  model: "gpt-4o-mini",
};

function citation(n: number): Citation {
  return {
    n,
    evidenceId: `ev_${String(n)}`,
    documentId: `doc_${String(n)}`,
    url: `https://example.test/${String(n)}`,
    offset: n * 100,
    quote: `quote ${String(n)}`,
    reachable: null,
  };
}

function statsOf(claims: number, unsupported: readonly UnsupportedClaim[], ratio: number): ReportStats {
  return {
    claimsTotal: claims,
    unsupportedTotal: unsupported.length,
    citationOffered: claims,
    citationResolved: Math.round(claims * ratio),
    citationResolveRatio: ratio,
    // The fixture's reason counts come from the list it is describing, so a third
    // fixture cannot quietly disagree with its own refusals.
    byReason: byReasonOf(unsupported),
  };
}

/** A report the gate published whole: three citation numbers, two claims, nothing refused. */
function wholeReport(): Report {
  return reportOf(
    "How fts5 ranks",
    [
      { title: "What it is", claims: [{ text: "A virtual table module.", citations: [1, 2] }] },
      { title: "How it ranks", claims: [{ text: "bm25, per row.", citations: [1] }] },
    ],
    {
      citations: [citation(1), citation(2)],
      unsupported: [],
      stats: statsOf(2, [], 1),
      metadata: { ...METADATA, gateVersion: 1 },
    },
  );
}

/** The same shape with one claim the gate refused, as a damaged store would produce. */
function partlyRefusedReport(): Report {
  const unsupported: readonly UnsupportedClaim[] = [
    {
      text: "WAL checkpoints happen automatically.",
      reason: "offset_mismatch",
      cites: [3],
      section: "How it works",
    },
  ];

  return reportOf(
    "How fts5 ranks",
    [{ title: "What it is", claims: [{ text: "A virtual table module.", citations: [1, 2] }] }],
    {
      citations: [citation(1), citation(2)],
      unsupported,
      stats: statsOf(1, unsupported, 2 / 3),
      metadata: { ...METADATA, gateVersion: 1 },
    },
  );
}

function sampleOf(overrides: Partial<Sample> & { readonly report: Report | null }): Sample {
  return {
    id: "q01",
    question: "how does fts5 rank a row",
    status: "succeeded",
    hasReport: overrides.report !== null,
    rounds: 1,
    degraded: [],
    microUsd: 873,
    spentBy: { plan: 300, retrieve: 0, synthesize: 573 },
    recordable: 2,
    citations: 2,
    modelCalls: 2,
    pages: 3,
    schemaFailures: 0,
    virtualMs: 6_400,
    wallMs: 31,
    ...overrides,
  };
}

describe("a sample, read for its support", () => {
  it("counts what the gate kept, what it refused, and the ratio it reported", () => {
    const sample = sampleOf({ report: wholeReport() });

    // `weight` is the citations the report records — three numbers over two claims —
    // and it is what the ratio below weighs in the set's pool.
    expect(verdictOf(sample)).toEqual({ claims: 2, refused: 0, ratio: 1, weight: 3 });

    const line = sampleLine(sample);
    expect(line).toContain("2 claim(s) · 0 refused · 100% resolved");
    // The clocks and the money stay on the one line: one sample, one line, everything
    // a reader needs to know which measure moved.
    expect(line).toContain("6.4s virtual");
    expect(line).toContain("873µ$");
  });

  it("reads a run that published nothing as nothing to count", () => {
    const sample = sampleOf({ report: null, status: "failed", hasReport: false });

    expect(verdictOf(sample)).toEqual({ claims: 0, refused: 0, ratio: 0, weight: 0 });
    expect(sampleLine(sample)).toContain("0 claim(s) · 0 refused · 0% resolved");
  });

  it("names the question, the words, the section and the reason of every refused claim", () => {
    const sample = sampleOf({ id: "q03", report: partlyRefusedReport() });

    // The one thing a red must allow: reading the log alone, knowing which question
    // and which sentence of it the gate refused, and why.
    expect(refusalLinesOf(sample)).toEqual([
      'q03 · "WAL checkpoints happen automatically." (under "How it works") · offset_mismatch · offered [3]',
    ]);
  });

  it("adds no line for a report that refused nothing", () => {
    expect(refusalLinesOf(sampleOf({ report: wholeReport() }))).toEqual([]);
  });

  it("pools the ratios by the citations each report records", () => {
    const whole = sampleOf({ report: wholeReport() });
    const half = sampleOf({ id: "q02", report: partlyRefusedReport() });

    // 1 over three recorded citations, and 2/3 over the same three: the pool is
    // 3 · 1 + 3 · (2/3), over 3 + 3 — the report that read more citations weighs more.
    expect(pooledRatioOf([whole, half])).toBeCloseTo(5 / 6);
    expect(pooledRatioOf([whole])).toBe(1);
    // Nothing recorded is nothing that failed, which is how the gate reads an empty
    // draft too: a set with nothing to check is not a set at zero.
    expect(pooledRatioOf([])).toBe(1);
    expect(pooledRatioOf([sampleOf({ report: null, status: "failed", hasReport: false })])).toBe(1);
  });

  it("reads the set as one line: reports, claims, refusals and the pooled ratio", () => {
    const set = [
      sampleOf({ id: "q01", report: wholeReport() }),
      sampleOf({ id: "q02", report: wholeReport() }),
      sampleOf({ id: "q03", report: partlyRefusedReport() }),
    ];

    // Three reports of three recorded citations each: 3 + 3 + 2 over 9, i.e. 88.9%.
    expect(setLine(set)).toBe("the set · 3 report(s) · 5 claim(s) · 1 refused · 88.9% resolved");
  });
});
