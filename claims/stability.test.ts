import { describe, expect, it } from "vitest";

import { claim, judge } from "./support/bench.js";
import type { Judgement } from "./support/bench.js";

/**
 * Two answers to the same question, worded differently, filtered the same way.
 *
 * The risk this case names is that the gate's output length is a property of the
 * model's phrasing rather than of what the evidence holds: one answer that splits a
 * sentence in two, another that merges a pair, and a filter that keeps 9 of one and 4
 * of the other has a length nobody can plan around. S3's stability rule is the
 * floor — `|a − b| / max(a, b) ≤ 30%` — applied to what survived, not to what was
 * written.
 *
 * Both answers are filtered, and both lose a claim for a *different* reason: the
 * point is that different prose meets different failures and still lands in the same
 * neighbourhood.
 */

const SWING = 0.3;

/** One scripted answer: ten claims, one of which cites nothing. */
const ANSWER_A = [
  {
    title: "Ranking",
    claims: [
      claim("bm25 ranks rows.", [1]),
      claim("Ranking is a weighted sum of matches.", [1]),
      claim("A column weight changes which match dominates.", [2]),
      claim("Weighting shifts the winner between columns.", [2]),
    ],
  },
  {
    title: "Index",
    claims: [
      claim("The module keeps an inverted index of tokens.", [3]),
      claim("An index maps tokens to rows.", [3]),
      claim("The index is stored beside the table.", [3]),
      claim("Trigrams index substrings.", [4]),
    ],
  },
  {
    title: "Caveats",
    claims: [claim("Trigrams match inside words.", [4]), claim("Ranking ignores document length.", [])],
  },
];

/** The same facts, said another way: eight claims, one of which names a line nobody showed. */
const ANSWER_B = [
  {
    title: "Ranking",
    claims: [
      claim("FTS5 orders rows by bm25.", [1]),
      claim("Per-column weights decide which match wins.", [2]),
      claim("Weights are configured per column.", [2]),
    ],
  },
  {
    title: "Index",
    claims: [
      claim("Tokens are indexed in inverted form.", [3]),
      claim("The index survives restarts.", [3]),
      claim("A trigram tokeniser matches inside words.", [4]),
      claim("Substring search costs more space.", [4]),
    ],
  },
  { title: "Caveats", claims: [claim("bm25 was measured against a corpus.", [9])] },
];

function apart(left: Judgement, right: Judgement): number {
  return Math.abs(left.kept - right.kept) / Math.max(left.kept, right.kept);
}

describe("two scripts, one gate", () => {
  it("keeps a stable number of claims when the answer is only reworded", () => {
    const a = judge(ANSWER_A);
    const b = judge(ANSWER_B);

    expect(a.outcome).toBe("succeeded");
    expect(b.outcome).toBe("succeeded");
    // Both were filtered, and neither for the same reason: ten written / nine kept
    // with a model that cited nothing, against eight written / seven kept with one
    // that copied a line outside the block.
    expect([a.kept, a.unsupported.map((refused) => refused.reason)]).toEqual([9, ["no_citation"]]);
    expect([b.kept, b.unsupported.map((refused) => refused.reason)]).toEqual([7, ["missing_evidence"]]);

    process.stdout.write(
      `two answers · ${String(a.kept)} kept / ${String(b.kept)} kept · ${String(Math.round(apart(a, b) * 1000) / 10)}% apart\n`,
    );
    expect(apart(a, b)).toBeLessThanOrEqual(SWING);
  });
});
