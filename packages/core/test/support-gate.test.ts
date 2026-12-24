import { describe, expect, it } from "vitest";

import type { ClaimDraft } from "../src/domain/claim.js";
import type { Document, Evidence } from "../src/domain/evidence.js";
import type { DraftSection } from "../src/domain/report.js";
import type { ResolveEvidence, ResolvedEvidence } from "../src/domain/support-gate.js";
import { judgeSupport } from "../src/domain/support-gate.js";

/**
 * The gate on its own: no store, no network, no model — a list of claims, a
 * manifest, and a lookup that answers what it is asked.
 *
 * The passage text is real prose whose offsets are computed from it, so a quote
 * either sits where its evidence says or does not; that is the only way a fixture
 * can tell `offset_mismatch` from a passage that happens to read oddly.
 */

const TEXT =
  "SQLite's FTS5 module ranks rows with bm25. A column weight changes which match dominates. " +
  "Trigram tokenisers index substrings instead of whole words.";

const FIRST = "SQLite's FTS5 module ranks rows with bm25.";
const SECOND = "A column weight changes which match dominates.";
const THIRD = "Trigram tokenisers index substrings instead of whole words.";

function documentOf(overrides: Partial<Document> = {}): Document {
  return {
    id: "doc_a",
    url: "https://a.test/fts5",
    urlHash: "hash_a",
    text: TEXT,
    htmlHash: "html_a",
    bytes: 100,
    fetchedAt: 1,
    ...overrides,
  };
}

function passageOf(id: string, offset: number, quote: string): Evidence {
  return {
    id,
    documentId: "doc_a",
    url: "https://a.test/fts5",
    quote,
    offset,
    contentHash: "hash_a",
    publishedAt: null,
    fetchedAt: 1,
  };
}

/** A lookup that answers only what it was told, which is all a pure gate needs. */
function lookupOf(entries: readonly (readonly [string, ResolvedEvidence | null])[]): ResolveEvidence {
  const held = new Map(entries);

  return (evidenceId: string): ResolvedEvidence | null => held.get(evidenceId) ?? null;
}

const A = passageOf("ev_a", 0, FIRST);
const B = passageOf("ev_b", TEXT.indexOf(SECOND), SECOND);
const C = passageOf("ev_c", TEXT.indexOf(THIRD), THIRD);

/** A line number no block of four has. */
const OUT_OF_BLOCK = 9;

function claim(text: string, cites: readonly number[]): ClaimDraft {
  return { text, cites };
}

describe("the support gate", () => {
  it("names each failure with its own reason, and keeps the rest", () => {
    // A shifted passage is written as "offset 40 holds what sits at 0": the store
    // contradicting itself, which is the only way offset_mismatch arises now.
    const shifted = passageOf("ev_shift", 40, FIRST);
    const resolve = lookupOf([
      ["ev_a", { evidence: A, document: documentOf() }],
      ["ev_b", { evidence: B, document: documentOf() }],
      ["ev_shift", { evidence: shifted, document: documentOf() }],
      // The page's text is gone: the evidence row outlived what it points at.
      ["ev_gone", { evidence: C, document: null }],
    ]);

    const sections: readonly DraftSection[] = [
      {
        title: "Ranking",
        claims: [
          claim("bm25 ranks rows.", [1]),
          claim("Nothing backs this.", []),
          claim("A weight changes the winner.", [2]),
          claim("Outside the block.", [OUT_OF_BLOCK]),
          claim("The shift is real.", [3]),
          claim("Trigram indexing is different.", [4]),
        ],
      },
    ];

    const result = judgeSupport({ sections, shown: ["ev_a", "ev_b", "ev_shift", "ev_gone"] }, resolve);

    expect(result.sections.map((section) => section.claims.map((entry) => entry.text))).toEqual([
      ["bm25 ranks rows.", "A weight changes the winner."],
    ]);
    // One failure per reason, in reading order, and no reason used twice.
    expect(result.unsupported.map((entry) => entry.reason)).toEqual([
      "no_citation",
      "missing_evidence",
      "offset_mismatch",
      "source_gone",
    ]);
  });

  it("calls a line whose evidence the store does not hold missing_evidence", () => {
    const resolve = lookupOf([["ev_a", { evidence: A, document: documentOf() }]]);

    const result = judgeSupport(
      { sections: [{ title: "One", claims: [claim("Unbacked.", [2])] }], shown: ["ev_a", "ev_never_stored"] },
      resolve,
    );

    expect(result.sections).toEqual([]);
    expect(result.unsupported).toEqual([
      { text: "Unbacked.", reason: "missing_evidence", cites: [2], section: "One" },
    ]);
  });

  it("calls a quote that is not at its own offset offset_mismatch", () => {
    const moved = passageOf("ev_moved", 0, SECOND);
    const resolve = lookupOf([["ev_moved", { evidence: moved, document: documentOf() }]]);

    const result = judgeSupport(
      { sections: [{ title: "One", claims: [claim("Moved.", [1])] }], shown: ["ev_moved"] },
      resolve,
    );

    expect(result.unsupported[0]?.reason).toBe("offset_mismatch");
  });

  it("calls evidence answered for a different document offset_mismatch", () => {
    // `evidence.documentId` and the document handed back disagree: again the store
    // contradicting itself, never the model.
    const resolve = lookupOf([["ev_a", { evidence: A, document: documentOf({ id: "doc_other" }) }]]);

    const result = judgeSupport(
      { sections: [{ title: "One", claims: [claim("Off-doc.", [1])] }], shown: ["ev_a"] },
      resolve,
    );

    expect(result.unsupported[0]?.reason).toBe("offset_mismatch");
  });

  it("keeps a refused claim's offered lines verbatim, with the heading it was written under", () => {
    const resolve = lookupOf([["ev_a", { evidence: A, document: documentOf() }]]);

    const result = judgeSupport(
      {
        sections: [{ title: "Weights", claims: [claim("Two lines, one of them outside.", [1, 7])] }],
        shown: ["ev_a"],
      },
      resolve,
    );

    expect(result.unsupported).toEqual([
      { text: "Two lines, one of them outside.", reason: "missing_evidence", cites: [1, 7], section: "Weights" },
    ]);
  });

  it("numbers one number per evidence, and never numbers what only a refused claim cited", () => {
    const resolve = lookupOf([
      ["ev_a", { evidence: A, document: documentOf() }],
      ["ev_b", { evidence: B, document: documentOf() }],
    ]);

    const result = judgeSupport(
      {
        sections: [
          // Refused, and the only claim that reaches for line 3.
          { title: "Lonely", claims: [claim("C only here.", [3, 3])] },
          { title: "First", claims: [claim("B first.", [2]), claim("A after B.", [1])] },
          { title: "Second", claims: [claim("B again.", [2])] },
        ],
        shown: ["ev_a", "ev_b", "ev_c"],
      },
      resolve,
    );

    expect(
      result.citations.map((entry) => [entry.n, entry.evidenceId, entry.documentId, entry.offset, entry.quote]),
    ).toEqual([
      [1, "ev_b", "doc_a", B.offset, SECOND],
      [2, "ev_a", "doc_a", 0, FIRST],
    ]);
    // Nothing probes a URL in S3, so every citation says it was not asked.
    expect(result.citations.map((entry) => entry.reachable)).toEqual([null, null]);
    expect(result.sections.map((section) => section.claims.map((entry) => entry.citations))).toEqual([
      [[1], [2]],
      [[1]],
    ]);
    // A section whose every claim was refused is gone; its heading survives on the
    // refusal, which is where a reader looks for it.
    expect(result.sections.map((section) => section.title)).toEqual(["First", "Second"]);
    expect(result.unsupported).toEqual([
      { text: "C only here.", reason: "missing_evidence", cites: [3, 3], section: "Lonely" },
    ]);
  });

  it("counts the resolve ratio over every offered citation, not only the kept ones", () => {
    const resolve = lookupOf([["ev_a", { evidence: A, document: documentOf() }]]);

    const result = judgeSupport(
      {
        sections: [
          { title: "Kept", claims: [claim("Good.", [1])] },
          // Its first line resolves and its second does not: the claim falls, but the
          // citation that did resolve still resolved.
          { title: "Fallen", claims: [claim("Half good.", [1, 2])] },
        ],
        shown: ["ev_a"],
      },
      resolve,
    );

    expect(result.stats.citationResolveRatio).toBeCloseTo(2 / 3, 10);
    expect(result.stats.claimsTotal).toBe(1);
    expect(result.stats.unsupportedTotal).toBe(1);
  });

  it("counts offered and resolved citations as whole numbers, not only as a ratio", () => {
    const resolve = lookupOf([["ev_a", { evidence: A, document: documentOf() }]]);

    const result = judgeSupport(
      {
        sections: [
          // The same evidence named twice is two offers: the ratio is over offers,
          // so the integers behind it have to be over offers too.
          { title: "Kept", claims: [claim("Good.", [1, 1])] },
          { title: "Fallen", claims: [claim("Half good.", [1, 2])] },
        ],
        shown: ["ev_a"],
      },
      resolve,
    );

    expect(result.stats.citationOffered).toBe(4);
    expect(result.stats.citationResolved).toBe(3);
    expect(result.stats.citationResolveRatio).toBeCloseTo(3 / 4, 10);
  });

  it("calls a report that cited nothing fully resolved, because nothing could fail", () => {
    const result = judgeSupport({ sections: [{ title: "Empty", claims: [claim("Bare.", [])] }], shown: [] }, () => null);

    expect(result.stats.citationResolveRatio).toBe(1);
    expect(result.stats.byReason).toEqual({ no_citation: 1, missing_evidence: 0, offset_mismatch: 0, source_gone: 0 });
  });

  it("shows the two storage faults apart from the two the model caused", () => {
    const shifted = passageOf("ev_shift", 40, FIRST);
    const resolve = lookupOf([
      ["ev_shift", { evidence: shifted, document: documentOf() }],
      ["ev_gone", { evidence: C, document: null }],
    ]);

    const result = judgeSupport(
      {
        sections: [
          {
            title: "All four",
            claims: [claim("Bare.", []), claim("Off block.", [8]), claim("Shifted.", [2]), claim("Gone.", [3])],
          },
        ],
        shown: ["ev_a", "ev_shift", "ev_gone"],
      },
      resolve,
    );

    expect(result.stats.byReason).toEqual({
      no_citation: 1,
      missing_evidence: 1,
      offset_mismatch: 1,
      source_gone: 1,
    });
  });

  it("answers the same question the same way twice", () => {
    const resolve = lookupOf([
      ["ev_a", { evidence: A, document: documentOf() }],
      ["ev_gone", { evidence: C, document: null }],
    ]);
    const input = {
      sections: [
        { title: "One", claims: [claim("Kept.", [1]), claim("Gone.", [2])] },
        { title: "Two", claims: [claim("Bare.", [])] },
      ],
      shown: ["ev_a", "ev_gone"],
    };
    const before = structuredClone(input);

    const first = judgeSupport(input, resolve);
    const second = judgeSupport(input, resolve);

    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    // A judgement that edited its own input would make the second answer differ.
    expect(input).toEqual(before);
  });
});
