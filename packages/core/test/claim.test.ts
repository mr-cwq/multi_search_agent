import { describe, expect, it } from "vitest";

import { byReasonOf, numberCitations } from "../src/domain/claim.js";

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
