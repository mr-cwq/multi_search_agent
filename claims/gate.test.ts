import { describe, expect, it } from "vitest";

import type { UnsupportedReason } from "@msa/core";

import { claim, judge } from "./support/bench.js";
import type { Judgement } from "./support/bench.js";

/**
 * The four ways the gate refuses a claim, one fixture each.
 *
 * The reasons are not four degrees of one mistake (ADR-0020): `no_citation` and
 * `missing_evidence` are the model's, `offset_mismatch` and `source_gone` are the
 * store's. A suite that only counted refusals could not tell a model that cited
 * nothing from a database that lost a page, so every case here asserts *which* code
 * came back — and that the reasons it did not stage stayed at zero.
 *
 * Each draft is four claims: three the store can hold, one that fails exactly one
 * way. That is what makes "only the expected reason" a measurement rather than a
 * hope — the other three either survive intact or the case says so.
 */

/** Every reason, at zero, except the one this fixture staged. */
function only(reason: UnsupportedReason): Readonly<Record<UnsupportedReason, number>> {
  return {
    no_citation: reason === "no_citation" ? 1 : 0,
    missing_evidence: reason === "missing_evidence" ? 1 : 0,
    offset_mismatch: reason === "offset_mismatch" ? 1 : 0,
    source_gone: reason === "source_gone" ? 1 : 0,
  };
}

/** The three claims no fixture touches, in the reading order they keep. */
const HEALTHY = [
  { title: "Ranking", claims: [claim("bm25 ranks rows.", [1])] },
  { title: "Index", claims: [claim("An inverted index of tokens.", [3]), claim("Trigrams index substrings.", [4])] },
] as const;

function keptTexts(judged: Judgement): readonly string[] {
  return (judged.report?.sections ?? []).flatMap((section) => section.claims.map((entry) => entry.text));
}

/** What every case in this file asserts about the three claims nobody damaged. */
function expectHealthyKept(judged: Judgement): void {
  expect(judged.outcome).toBe("succeeded");
  expect(judged.report).not.toBeNull();
  expect(judged.kept).toBe(3);
  expect(keptTexts(judged)).toEqual(["bm25 ranks rows.", "An inverted index of tokens.", "Trigrams index substrings."]);
  // One number per evidence the kept claims reach for, in first-cited order: a refusal
  // must not renumber the report or drop a passage the surviving claims still use.
  expect(judged.report?.citations.map((entry) => entry.evidenceId)).toEqual(["ev_rank", "ev_index", "ev_trigram"]);
}

describe("the support gate's four reasons", () => {
  it("refuses a claim that cites nothing, and names it no_citation", () => {
    const judged = judge([
      ...HEALTHY,
      { title: "Weighting", claims: [claim("A column weight changes the winner.", [])] },
    ]);

    expectHealthyKept(judged);
    expect(judged.unsupported).toEqual([
      { text: "A column weight changes the winner.", reason: "no_citation", cites: [], section: "Weighting" },
    ]);
    expect(judged.byReason).toEqual(only("no_citation"));
  });

  it("refuses a line outside the block, and names it missing_evidence", () => {
    // Four lines were shown; the model copied a fifth.
    const judged = judge([
      ...HEALTHY,
      { title: "Weighting", claims: [claim("A column weight changes the winner.", [9])] },
    ]);

    expectHealthyKept(judged);
    expect(judged.unsupported).toEqual([
      { text: "A column weight changes the winner.", reason: "missing_evidence", cites: [9], section: "Weighting" },
    ]);
    expect(judged.byReason).toEqual(only("missing_evidence"));
  });

  it("refuses a passage whose offset moved, and names it offset_mismatch", () => {
    // The store still holds the row, the evidence name still resolves, and the text
    // is still there — one character off, the way a bad migration would leave it.
    const judged = judge(
      [...HEALTHY, { title: "Weighting", claims: [claim("A column weight changes the winner.", [2])] }],
      { damage: { shifted: ["ev_weight"] } },
    );

    expectHealthyKept(judged);
    expect(judged.unsupported).toEqual([
      { text: "A column weight changes the winner.", reason: "offset_mismatch", cites: [2], section: "Weighting" },
    ]);
    expect(judged.byReason).toEqual(only("offset_mismatch"));
  });

  it("refuses a row that outlived its page, and names it source_gone", () => {
    // The passage row survives; the page it quotes is no longer readable, so there is
    // nothing left to check the quote against. The other three claims are unaffected:
    // one page missing is not the batch failing.
    const judged = judge(
      [...HEALTHY, { title: "Weighting", claims: [claim("A column weight changes the winner.", [2])] }],
      { damage: { textGone: ["ev_weight"] } },
    );

    expectHealthyKept(judged);
    expect(judged.unsupported).toEqual([
      { text: "A column weight changes the winner.", reason: "source_gone", cites: [2], section: "Weighting" },
    ]);
    expect(judged.byReason).toEqual(only("source_gone"));
  });
});
