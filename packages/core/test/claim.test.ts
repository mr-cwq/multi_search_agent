import { describe, expect, it } from "vitest";

import { byReasonOf, numberCitations, overRefused } from "../src/domain/claim.js";
import type { ReportStats } from "../src/domain/claim.js";

/**
 * Two report rules decided without a model: how a citation earns a number, and
 * how the claims the gate rejected are counted by reason.
 */

describe("citation numbering", () => {
  it("gives one piece of evidence one number, in the order the report first cites it", () => {
    const numbered = numberCitations([
      ["ev_b", "ev_a", "ev_b"],
      ["ev_a", "ev_c"],
    ]);

    expect(numbered.ids).toEqual(["ev_b", "ev_a", "ev_c"]);
    expect(numbered.numbers).toEqual([
      [1, 2, 1],
      [2, 3],
    ]);
  });

  it("never numbers evidence that no claim offered", () => {
    // `ev_unused` is in the store but in no claim, so it cannot reach the list a
    // reference section is written from.
    const numbered = numberCitations([["ev_a"]]);

    expect(numbered.ids).toEqual(["ev_a"]);
    expect(numbered.numbers).toEqual([[1]]);
  });
});

describe("counting what the gate rejected", () => {
  it("names all four reasons, and counts only the ones that happened", () => {
    const counts = byReasonOf([
      { text: "a", reason: "no_citation", cites: [], section: "S" },
      { text: "b", reason: "missing_evidence", cites: [9], section: "S" },
      { text: "c", reason: "no_citation", cites: [], section: "T" },
    ]);

    expect(counts).toEqual({ no_citation: 2, missing_evidence: 1, offset_mismatch: 0, source_gone: 0 });
  });
});

describe("deciding that a report refused too much", () => {
  const stats = (kept: number, refused: number): ReportStats => ({
    claimsTotal: kept,
    unsupportedTotal: refused,
    citationOffered: kept,
    citationResolved: kept,
    citationResolveRatio: 1,
    byReason: { no_citation: refused, missing_evidence: 0, offset_mismatch: 0, source_gone: 0 },
  });

  it("counts the refused claims against everything the draft asserted", () => {
    // One of three is a third, and a third is over the 30% a report may refuse.
    expect(overRefused(stats(2, 1))).toBe(true);
    // Two of seven is 28.6%: thinner than it should be, but inside the line.
    expect(overRefused(stats(5, 2))).toBe(false);
    // Three of ten is exactly the line, and "more than" is strict.
    expect(overRefused(stats(7, 3))).toBe(false);
    // Nothing kept is the worst case, not an empty one.
    expect(overRefused(stats(0, 4))).toBe(true);
    // A draft that asserted nothing asked the gate nothing: no ratio to be over.
    expect(overRefused(stats(0, 0))).toBe(false);
  });
});
